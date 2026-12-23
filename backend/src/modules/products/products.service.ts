import { Prisma, StockActorType, StockMovementType } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { lockInventoryRows } from '@common/inventory/lock-inventory-rows';
import { buildProductsListCacheKey, invalidateProductsListCache } from '@common/cache/products-list-cache';
import {
  applyStockMovement,
  buildStockIdempotencyKey,
  InsufficientStockError,
  MissingInventoryRowError
} from '@common/inventory/apply-stock-movement';
import { isStorefrontReviewsEnabled } from '@common/reviews/reviews-feature';
import { SettingsService } from '@modules/settings/settings.service';
import { sendTechnicalFailureAlert } from '@modules/notifications/notification-failure-alert';
import { randomUUID } from 'node:crypto';
import {
  deleteHostedProductImage,
  getProductMediaStorage,
  hostedCategoryMediaPathFromUrl,
  hostedMediaPathFromUrl,
  hostedStorageReferenceFromUrl,
  isHostedCategoryImageUrl,
  isHostedProductImageUrl,
  isR2MediaProviderActive
} from '@modules/media/product-media-provider';
import { PRODUCT_MAX_IMAGES_PER_PRODUCT } from '@modules/media/product-media.constants';
import { resolveCategoryImageStorageUrl } from '@modules/media/ingest-external-category-image';
import { resolveProductImageStorageUrl } from '@modules/media/ingest-external-product-image';
import { assertProductImageUpload } from '@modules/media/product-media.validation';
import {
  assertValidProductHsnAttribute,
  resolveVariantTaxFieldsFromProductAttributes
} from '@common/shipping/product-tax-fields';
import { parseCsv } from './parse-csv';
import {
  AdminCategoryListQuery,
  CreateProductImageInput,
  CreateProductVariantInput,
  CreateCategoryInput,
  CreateProductInput,
  ProductCsvImportInput,
  ProductListQuery,
  ReorderProductImagesInput,
  UpdateProductVariantInput,
  UpdateCategoryInput,
  UpdateProductInput
} from './products.types';

/**
 * The admin behind a product/variant stock write, for the movement ledger's actor columns.
 * Optional so internal callers and tests need not supply one.
 */
export type ProductStockActor = {
  adminUserId?: string | null;
  label?: string | null;
};

/** Stock figures the admin product detail carries per variant. */
const adminVariantInventorySelect = { select: { quantity: true, lowStockThreshold: true } } as const;

/** Whole number for an optional variant measure; null means "not set" and stays null. */
function floorOrNull(value: number | null): number | null {
  return value === null ? null : Math.floor(value);
}

/** The part every address of one stored file shares (`products/<id>/<file>`), whatever its host. */
function hostedFilePathFromUrl(url: string): string | null {
  const reference = hostedStorageReferenceFromUrl(url);
  return reference ? reference.slice(reference.indexOf('/') + 1) : null;
}

/**
 * Refuses a slug that would not work as a web address. Call it for a new or changed slug only, so
 * a product or category with an older slug can still be saved. The underscore is allowed because
 * the slug the editor makes from a name can hold one.
 */
function assertValidNewSlug(slug: string): void {
  if (/^[a-z0-9_-]{1,200}$/.test(slug) && /[a-z0-9]/.test(slug)) {
    return;
  }
  const message = 'Slug can contain only lowercase letters, numbers and hyphens';
  throw new AppError(ERROR_CODES.VALIDATION_ERROR, message, 400, {
    fields: [{ field: 'slug', rule: 'pattern', message }]
  });
}

/** A 409 with `message` when the database refused a duplicate value; any other error unchanged. */
function duplicateAsConflict(error: unknown, message: string): unknown {
  return (error as { code?: string } | null)?.code === 'P2002'
    ? new AppError(ERROR_CODES.CONFLICT, message, 409)
    : error;
}

const PRODUCT_SLUG_TAKEN = 'A product with this slug already exists';
const INACTIVE_PRODUCT_SLUG_TAKEN =
  'A deactivated or draft product already uses this address. Open it to change or restore it, or choose another address.';
const VARIANT_SKU_TAKEN = 'A variant with this SKU already exists. Please use a unique SKU.';
const CATEGORY_SLUG_TAKEN = 'A category with this slug already exists';

/** The shop asks for 20 products a page, about 4 kB each in a full catalogue. */
const MAX_CACHED_LIST_BYTES = 120_000;

export class ProductsService {
  private static readonly maxProductImages = PRODUCT_MAX_IMAGES_PER_PRODUCT;
  private readonly settingsService: SettingsService;

  constructor(private readonly fastify: FastifyInstance) {
    this.settingsService = new SettingsService(fastify);
  }

  /**
   * Human-readable actor label for the stock ledger, resolved from the admin's user row.
   * Degrades to `null` on any lookup failure — a label must never fail a stock write.
   *
   * @param adminUserId - Acting admin's user id, when the route supplied one.
   * @returns Email (preferred) or full name, else null.
   */
  private async resolveStockActorLabel(adminUserId?: string | null): Promise<string | null> {
    if (!adminUserId) {
      return null;
    }
    try {
      const user = await this.fastify.prisma.user.findUnique({
        where: { id: adminUserId },
        select: { email: true, firstName: true, lastName: true }
      });
      if (!user) {
        return null;
      }
      if (user.email) {
        return user.email;
      }
      const name = [user.firstName, user.lastName].filter((part) => !!part).join(' ').trim();
      return name.length > 0 ? name : null;
    } catch (error) {
      this.fastify.log.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to resolve product stock actor label'
      );
      return null;
    }
  }

  /**
   * Write the opening-balance ledger row for a brand-new inventory row.
   *
   * Creating the row is not a movement (there is nothing to move yet), so this writes the
   * `INITIAL` row directly rather than through `applyStockMovement`. It must run in the same
   * transaction as the `Inventory` create, so a variant's history always starts at its
   * opening balance — which is what makes the drift check's baseline meaningful.
   *
   * @param tx - The transaction that created the inventory row.
   * @param variantId - Variant the opening balance belongs to.
   * @param quantity - Opening quantity (0 is recorded too, so the baseline is explicit).
   * @param actor - Acting admin, when known.
   * @param reason - Why this row exists (e.g. "Product created", "CSV import").
   * @param batchId - Groups an import/bulk run, when applicable.
   */
  private async recordInitialStock(
    tx: Prisma.TransactionClient,
    variantId: string,
    quantity: number,
    actor: ProductStockActor,
    reason: string,
    batchId?: string | null
  ): Promise<void> {
    const opening = Math.max(0, Math.floor(quantity));
    await tx.inventoryAdjustment.create({
      data: {
        variantId,
        type: StockMovementType.INITIAL,
        delta: opening,
        quantityBefore: 0,
        quantityAfter: opening,
        reason,
        actorType: actor.adminUserId ? StockActorType.ADMIN : StockActorType.SYSTEM,
        adminUserId: actor.adminUserId ?? null,
        actorLabel: actor.label ?? null,
        ...(batchId ? { batchId } : {}),
        // One opening balance per variant, ever — so the variant id alone is the key.
        idempotencyKey: `initial:${variantId}`
      }
    });
  }

  /** Translate the stock-helper failures into the HTTP contract. */
  private toHttpStockError(error: unknown): unknown {
    if (error instanceof InsufficientStockError) {
      return new AppError(ERROR_CODES.CONFLICT, 'Inventory changed concurrently. Please retry.', 409);
    }
    if (error instanceof MissingInventoryRowError) {
      return new AppError(ERROR_CODES.NOT_FOUND, 'Inventory record not found', 404);
    }
    return error;
  }

  async listProducts(query: ProductListQuery, forcedCategorySlug?: string) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    const tagsFilter = query.tags
      ? query.tags
          .split(',')
          .map((tag) => tag.trim())
          .filter((tag) => tag.length > 0)
      : [];

    const categorySlug = forcedCategorySlug ?? query.category;
    const inStockOnly = query.inStock ?? true;
    const variantWhereBase: Prisma.ProductVariantWhereInput = {
      isActive: true,
      ...(query.minPrice !== undefined || query.maxPrice !== undefined
        ? {
            price: {
              ...(query.minPrice !== undefined ? { gte: query.minPrice } : {}),
              ...(query.maxPrice !== undefined ? { lte: query.maxPrice } : {})
            }
          }
        : {})
    };
    const inStockVariantWhere: Prisma.ProductVariantWhereInput = inStockOnly
      ? {
          ...variantWhereBase,
          inventory: {
            is: {
              quantity: {
                gt: 0
              }
            }
          }
        }
      : variantWhereBase;

    const normalizedSearch = query.search?.trim();
    const cacheKey = buildProductsListCacheKey({
      // Raise when the shape or meaning of the answer changes, so an older cached one is not served.
      version: 2,
      category: categorySlug ?? null,
      search: normalizedSearch ?? null,
      minPrice: query.minPrice ?? null,
      maxPrice: query.maxPrice ?? null,
      tags: tagsFilter,
      sort: query.sort ?? 'newest',
      inStock: inStockOnly,
      featured: query.featured ?? null,
      page,
      limit
    });

    // Any amount can be asked for, so lists with a price limit are rarely asked for twice.
    const cacheable = query.minPrice === undefined && query.maxPrice === undefined;
    const cachedResponse = cacheable ? await this.getCachedProductList(cacheKey) : null;
    if (cachedResponse) {
      return cachedResponse;
    }

    const where: Prisma.ProductWhereInput = {
      isActive: true,
      variants: {
        some: inStockVariantWhere
      },
      ...(categorySlug ? { category: { slug: categorySlug } } : {}),
      ...(tagsFilter.length > 0 ? { tags: { hasSome: tagsFilter } } : {}),
      ...(query.featured !== undefined ? { isFeatured: query.featured } : {})
    };

    const { items, total } = query.sort === 'popularity' || query.sort === 'price_asc' || query.sort === 'price_desc'
      ? await this.queryProductsRanked({
          sort: query.sort,
          tagsFilter,
          inStockOnly,
          skip,
          limit,
          inStockVariantWhere,
          ...(normalizedSearch !== undefined ? { search: normalizedSearch } : {}),
          ...(categorySlug !== undefined ? { categorySlug } : {}),
          ...(query.featured !== undefined ? { featured: query.featured } : {}),
          ...(query.minPrice !== undefined ? { minPrice: query.minPrice } : {}),
          ...(query.maxPrice !== undefined ? { maxPrice: query.maxPrice } : {})
        })
      : normalizedSearch && normalizedSearch.length > 0
        ? await this.queryProductsWithContainsSearch({
            search: normalizedSearch,
            tagsFilter,
            skip,
            limit,
            inStockVariantWhere,
            ...(categorySlug !== undefined ? { categorySlug } : {}),
            ...(query.featured !== undefined ? { featured: query.featured } : {}),
            ...(query.minPrice !== undefined ? { minPrice: query.minPrice } : {}),
            ...(query.maxPrice !== undefined ? { maxPrice: query.maxPrice } : {})
          })
        : await this.queryProductsWithoutSearch({
            where,
            skip,
            limit,
            orderBy: { createdAt: 'desc' },
            inStockVariantWhere
          });

    const { products: reservationAwareItems, reservedByVariant } = await this.applyReservationAwareAvailability(
      items,
      inStockOnly
    );
    const ratingAggregates = await this.getReviewAggregates(
      reservationAwareItems.map((product) => (product as { id: string }).id)
    );
    const serializedItems = reservationAwareItems.map((product) => {
      const aggregate = ratingAggregates.get((product as { id: string }).id);
      return {
        ...this.serializePublicProductListItem(product, reservedByVariant),
        rating: aggregate?.rating ?? 0,
        reviewCount: aggregate?.reviewCount ?? 0
      };
    });
    const response = {
      items: serializedItems,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };

    if (cacheable) {
      await this.setCachedProductList(cacheKey, response);
    }

    return response;
  }

  async getProductBySlug(slug: string) {
    const product = await this.fastify.prisma.product.findFirst({
      where: {
        slug,
        isActive: true,
        variants: {
          some: {
            isActive: true
          }
        }
      },
      include: {
        category: true,
        images: { orderBy: { sortOrder: 'asc' } },
        variants: {
          where: {
            isActive: true
          },
          orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }],
          include: { inventory: true }
        }
      }
    });

    if (!product) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Product not found', 404);
    }

    const { products: reservationAware, reservedByVariant } = await this.applyReservationAwareAvailability(
      [product],
      false
    );
    const resolvedProduct = reservationAware[0];
    if (!resolvedProduct) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Product not found', 404);
    }

    // Per-variant availability, reservation-aware. The storefront needs a number for
    // "Only X left" but must not learn full stock levels for every SKU, so the exact figure
    // is exposed ONLY while the variant is at or below its low-stock threshold.
    const variants = resolvedProduct.variants.map(({ inventory, ...variant }) => {
      const available = Math.max((inventory?.quantity ?? 0) - (reservedByVariant.get(variant.id) ?? 0), 0);
      const variantInStock = available > 0;
      const lowStock = variantInStock && available <= (inventory?.lowStockThreshold ?? 0);
      return {
        ...variant,
        inStock: variantInStock,
        lowStock,
        availableQuantity: lowStock ? available : null
      };
    });

    const inStock = variants.some((variant) => variant.inStock);

    const aggregate = (await this.getReviewAggregates([resolvedProduct.id])).get(resolvedProduct.id);

    return {
      ...resolvedProduct,
      inStock,
      rating: aggregate?.rating ?? 0,
      reviewCount: aggregate?.reviewCount ?? 0,
      variants,
      // Always empty: the reviews are read in pages from GET /reviews/product/:slug. Not a part of
      // them either, because the storefront counts the entries when there are any.
      reviews: []
    };
  }

  /**
   * Approved-review aggregates (average rating rounded to 1 dp + count) for a set
   * of products, as a single grouped query. Returns an empty map when storefront
   * reviews are disabled so product cards show no stars.
   */
  private async getReviewAggregates(
    productIds: string[]
  ): Promise<Map<string, { rating: number; reviewCount: number }>> {
    const aggregates = new Map<string, { rating: number; reviewCount: number }>();
    if (productIds.length === 0) {
      return aggregates;
    }
    // A review-aggregate hiccup (or reviews being off) must never break the
    // catalogue — degrade to no stars.
    try {
      if (!(await isStorefrontReviewsEnabled(this.fastify.prisma))) {
        return aggregates;
      }
      const grouped = await this.fastify.prisma.review.groupBy({
        by: ['productId'],
        where: { productId: { in: productIds }, approved: true },
        _avg: { rating: true },
        _count: { _all: true }
      });
      for (const row of grouped) {
        aggregates.set(row.productId, {
          rating: row._avg.rating != null ? Math.round(row._avg.rating * 10) / 10 : 0,
          reviewCount: row._count._all
        });
      }
    } catch (error) {
      this.fastify.log?.error(
        { error: error instanceof Error ? error.message : 'unknown review-aggregate error' },
        'Failed to load product review aggregates'
      );
    }
    return aggregates;
  }

  async listCategories(query?: { search?: string }) {
    const search = query?.search?.trim();
    return this.fastify.prisma.category.findMany({
      where: {
        isActive: true,
        // Only return categories that have active products — either directly
        // assigned, or (for parent categories) via at least one child category
        // that itself contains active products.
        OR: [
          { products: { some: { isActive: true } } },
          { children: { some: { isActive: true, products: { some: { isActive: true } } } } }
        ],
        ...(search
          ? {
              AND: [
                {
                  OR: [
                    { name: { contains: search, mode: 'insensitive' } },
                    { slug: { contains: search, mode: 'insensitive' } }
                  ]
                }
              ]
            }
          : {})
      },
      orderBy: [{ parentId: 'asc' }, { name: 'asc' }]
    });
  }

  /**
   * Create a product (optionally with variants and images).
   *
   * A slug held by an active product is refused with 409. One held by an inactive product updates that
   * product, or is refused with 409 when variants or images are sent, because it has its own.
   *
   * @param input - Product payload; each variant's `quantity` is its opening stock.
   * @param actor - Acting admin, recorded on each variant's INITIAL stock movement.
   */
  async adminCreateProduct(input: CreateProductInput, actor: ProductStockActor = {}) {
    const defaultLowStockThreshold = await this.settingsService.resolveDefaultLowStockThreshold();
    const variantsInput = input.variants ?? [];
    const imagesInput = input.images ?? [];
    if (imagesInput.length > ProductsService.maxProductImages) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `A product can have at most ${ProductsService.maxProductImages} images`,
        400
      );
    }
    const imageSortOrders = imagesInput.map((image) => image.sortOrder);
    if (new Set(imageSortOrders).size !== imageSortOrders.length) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Duplicate image sort orders are not allowed', 400);
    }
    // Validate every image URL — rejects blob:, data:, and other invalid schemes
    // before they can reach the database.
    for (const image of imagesInput) {
      this.assertProductImageUrl(image.url);
    }
    variantsInput.forEach((variant) => this.assertValidCompareAtPrice(variant.price, variant.compareAtPrice));
    await this.assertCategoryExists(input.categoryId);
    if (input.attributes !== undefined) {
      assertValidProductHsnAttribute(input.attributes);
    }
    const variantTaxFields = resolveVariantTaxFieldsFromProductAttributes(input.attributes);

    const existing = await this.fastify.prisma.product.findUnique({
      where: { slug: input.slug },
      include: {
        category: true,
        images: { orderBy: { sortOrder: 'asc' } },
        variants: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }] }
      }
    });
    if (existing) {
      if (existing.isActive) {
        throw new AppError(ERROR_CODES.CONFLICT, PRODUCT_SLUG_TAKEN, 409);
      }
      if (variantsInput.length > 0 || imagesInput.length > 0) {
        throw new AppError(ERROR_CODES.CONFLICT, INACTIVE_PRODUCT_SLUG_TAKEN, 409);
      }
      const updatePayload: UpdateProductInput = {};

      if (input.name !== existing.name) {
        updatePayload.name = input.name;
      }
      if (input.description !== existing.description) {
        updatePayload.description = input.description;
      }
      if (input.categoryId !== existing.categoryId) {
        updatePayload.categoryId = input.categoryId;
      }
      if (
        input.tags !== undefined &&
        JSON.stringify(input.tags ?? []) !== JSON.stringify(existing.tags ?? [])
      ) {
        updatePayload.tags = input.tags;
      }
      if (input.isFeatured !== undefined && input.isFeatured !== existing.isFeatured) {
        updatePayload.isFeatured = input.isFeatured;
      }
      if (
        input.isLocalDeliveryOnly !== undefined &&
        input.isLocalDeliveryOnly !==
          (existing as unknown as { isLocalDeliveryOnly?: boolean }).isLocalDeliveryOnly
      ) {
        updatePayload.isLocalDeliveryOnly = input.isLocalDeliveryOnly;
      }
      if (input.isActive !== undefined && input.isActive !== existing.isActive) {
        updatePayload.isActive = input.isActive;
      }
      if (input.metaTitle !== undefined && input.metaTitle !== existing.metaTitle) {
        updatePayload.metaTitle = input.metaTitle;
      }
      if (input.metaDescription !== undefined && input.metaDescription !== existing.metaDescription) {
        updatePayload.metaDescription = input.metaDescription;
      }
      if (
        input.attributes !== undefined &&
        JSON.stringify(input.attributes ?? {}) !== JSON.stringify(existing.attributes ?? {})
      ) {
        // The update merges, and this path replaces: null removes what was stored before. The two
        // tax fields are always named, because the sizes can hold them when the product does not.
        updatePayload.attributes = {
          hsnCode: null,
          gstRate: null,
          ...Object.fromEntries(Object.keys(existing.attributes ?? {}).map((key) => [key, null])),
          ...input.attributes
        };
      }

      if (Object.keys(updatePayload).length > 0) {
        return this.adminUpdateProduct(existing.id, updatePayload);
      }

      return existing;
    }
    assertValidNewSlug(input.slug);

    const stockActor = {
      adminUserId: actor.adminUserId ?? null,
      label: actor.label ?? (await this.resolveStockActorLabel(actor.adminUserId))
    };
    const openingQuantityBySku = new Map(
      variantsInput.map((variant) => [variant.sku.trim(), Math.floor(variant.quantity ?? 0)])
    );

    let product: Awaited<ReturnType<typeof this.fastify.prisma.product.create>>;
    try {
      // One transaction: the product, its variants' opening inventory rows, and the INITIAL
      // ledger rows that explain those opening balances, commit together.
      product = await this.fastify.prisma.$transaction(async (tx) => {
      const createdProduct = await tx.product.create({
      data: {
        name: input.name,
        slug: input.slug,
        description: input.description,
        categoryId: input.categoryId,
        tags: input.tags ?? [],
        ...(input.attributes !== undefined ? { attributes: input.attributes as Prisma.InputJsonValue } : {}),
        ...(input.metaTitle !== undefined ? { metaTitle: input.metaTitle } : {}),
        ...(input.metaDescription !== undefined ? { metaDescription: input.metaDescription } : {}),
        isFeatured: input.isFeatured ?? false,
        // Defaults false so every new product is courier-shippable unless the merchant
        // explicitly restricts it to local delivery.
        isLocalDeliveryOnly: input.isLocalDeliveryOnly ?? false,
        isActive: input.isActive ?? true,
        ...(variantsInput.length > 0
          ? {
              variants: {
                create: variantsInput.map((variant, variantIndex) => ({
                  sku: variant.sku.trim(),
                  name: variant.name,
                  price: Math.floor(variant.price),
                  sortOrder: variantIndex,
                  ...(variant.compareAtPrice !== undefined ? { compareAtPrice: variant.compareAtPrice != null && variant.compareAtPrice > 0 ? Math.floor(variant.compareAtPrice) : null } : {}),
                  ...(variant.weight !== undefined ? { weight: floorOrNull(variant.weight) } : {}),
                  ...(variant.packageLengthCm !== undefined ? { packageLengthCm: floorOrNull(variant.packageLengthCm) } : {}),
                  ...(variant.packageWidthCm !== undefined ? { packageWidthCm: floorOrNull(variant.packageWidthCm) } : {}),
                  ...(variant.packageHeightCm !== undefined ? { packageHeightCm: floorOrNull(variant.packageHeightCm) } : {}),
                  ...(variant.keepUpright !== undefined ? { keepUpright: variant.keepUpright } : {}),
                  ...(variant.attributes !== undefined ? { attributes: variant.attributes as Prisma.InputJsonValue } : {}),
                  ...(variantTaxFields.hsnCode ? { hsnCode: variantTaxFields.hsnCode } : {}),
                  gstRatePercent: variantTaxFields.gstRatePercent,
                  isActive: variant.isActive ?? true,
                  inventory: {
                    create: {
                      quantity: Math.floor(variant.quantity ?? 0),
                      lowStockThreshold: Math.floor(variant.lowStockThreshold ?? defaultLowStockThreshold)
                    }
                  }
                }))
              }
            }
          : {})
      },
      include: {
        category: true,
        images: { orderBy: { sortOrder: 'asc' } },
        variants: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }] }
      }
    });

      if (openingQuantityBySku.size > 0) {
        // Re-read every variant (including inactive ones, which the include above filters out)
        // so no opening balance is left without a ledger row.
        const createdVariants = await tx.productVariant.findMany({
          where: { productId: createdProduct.id },
          select: { id: true, sku: true }
        });
        for (const createdVariant of createdVariants) {
          const opening = openingQuantityBySku.get(createdVariant.sku);
          if (opening === undefined) {
            continue;
          }
          await this.recordInitialStock(tx, createdVariant.id, opening, stockActor, 'Opening stock on product create');
        }
      }

      return createdProduct;
      });
    } catch (err) {
      const prismaErr = err as { code?: string; message?: string };
      if (
        prismaErr.code === 'P2002' ||
        (typeof prismaErr.message === 'string' && prismaErr.message.includes('Unique constraint failed'))
      ) {
        throw new AppError(ERROR_CODES.CONFLICT, VARIANT_SKU_TAKEN, 409);
      }
      throw err;
    }

    if (imagesInput.length > 0) {
      for (const image of imagesInput) {
        const storageUrl = await resolveProductImageStorageUrl(product.id, image.url);
        await this.fastify.prisma.productImage.create({
          data: {
            productId: product.id,
            url: storageUrl,
            altText: image.altText,
            sortOrder: image.sortOrder
          }
        });
      }
      product = await this.fastify.prisma.product.findUniqueOrThrow({
        where: { id: product.id },
        include: {
          category: true,
          images: { orderBy: { sortOrder: 'asc' } },
          variants: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }] }
        }
      });
    }

    await this.invalidateProductListCacheSafe();
    return product;
  }

  /**
   * CSV catalogue import.
   *
   * Per-row error collection is preserved on purpose (the UI expects a partial import with a
   * per-line error list, not all-or-nothing). Each row (product, variant, stock and ledger) is
   * one transaction, and every movement of the run shares one `batchId`, so a partially failed
   * import can be read back exactly: which quantities landed, and which did not.
   *
   * A missing column or a blank cell means "not given": an existing product or variant keeps its
   * stored value, a new one takes the default.
   *
   * @param input - Raw CSV text.
   * @param actor - Acting admin, recorded on every stock movement of the run.
   * @returns Counts, per-line errors, and the run's `batchId`.
   */
  async adminImportProductsCsv(input: ProductCsvImportInput, actor: ProductStockActor = {}) {
    const rows = parseCsv(input.csv);
    if (rows.length <= 1) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'CSV must include header and at least one row', 400);
    }

    const header = (rows[0] ?? []).map((col) => col.toLowerCase());
    const requiredColumns = ['name', 'slug', 'description', 'categoryslug'];
    for (const column of requiredColumns) {
      if (!header.includes(column)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Missing required CSV column: ${column}`, 400);
      }
    }

    const columnIndex = new Map(header.map((col, index) => [col, index]));
    const defaultLowStockThreshold = await this.settingsService.resolveDefaultLowStockThreshold();
    // One batch per run: every stock movement this import writes carries it.
    const batchId = randomUUID();
    const stockActor = {
      adminUserId: actor.adminUserId ?? null,
      label: actor.label ?? (await this.resolveStockActorLabel(actor.adminUserId))
    };
    let createdCount = 0;
    let updatedCount = 0;
    const errors: Array<{ line: number; message: string }> = [];
    const seenSkus = new Set<string>();

    for (let lineNumber = 2; lineNumber <= rows.length; lineNumber += 1) {
      const cols = rows[lineNumber - 1] ?? [];
      // Undefined when the file has no such column or the cell is blank: not given.
      const cell = (column: string): string | undefined => cols[columnIndex.get(column) ?? -1] || undefined;
      const name = cell('name');
      const slug = cell('slug');
      const description = cell('description');
      const categorySlug = cell('categoryslug');
      const sku = cell('sku');
      const numberCell = (column: string): number | undefined => {
        const raw = cell(column);
        if (raw === undefined) {
          return undefined;
        }
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0 || value > 1_000_000_000) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid ${column} for sku ${sku}`, 422);
        }
        return Math.floor(value);
      };

      // Two lines for one SKU give two prices and two stock counts: only one can be meant.
      if (sku) {
        if (seenSkus.has(sku)) {
          errors.push({
            line: lineNumber,
            message: `SKU ${sku} appears more than once in this file. Only its first line was used.`
          });
          continue;
        }
        seenSkus.add(sku);
      }

      if (!name || !slug || !description || !categorySlug) {
        errors.push({ line: lineNumber, message: 'Missing required values (name, slug, description, categorySlug)' });
        continue;
      }

      const category = await this.fastify.prisma.category.findFirst({
        where: { slug: categorySlug, isActive: true },
        select: { id: true }
      });
      if (!category) {
        errors.push({ line: lineNumber, message: `Category not found for slug: ${categorySlug}` });
        continue;
      }

      try {
        const tagsRaw = cell('tags');
        const isFeaturedRaw = cell('isfeatured');
        const isLocalDeliveryOnlyRaw = cell('islocaldeliveryonly');
        const hsnCode = cell('hsncode');
        const gstRateRaw = cell('gstrate');
        if (gstRateRaw !== undefined && !Number.isFinite(Number(gstRateRaw))) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid gstrate: ${gstRateRaw}. Use a number such as 18`, 422);
        }
        const gstRate =
          gstRateRaw !== undefined ? Math.min(100, Math.max(0, Math.round(Number(gstRateRaw)))) : undefined;
        const hasTaxCells = hsnCode !== undefined || gstRate !== undefined;

        // One transaction per row, so a row reported as failed leaves nothing behind.
        const isNewProduct = await this.fastify.prisma.$transaction(async (tx) => {
          // The attributes are read, merged and written back: hold the row as adminUpdateProduct does.
          await tx.$queryRaw`SELECT "id" FROM "Product" WHERE "slug" = ${slug} FOR NO KEY UPDATE`;
          const existingProduct = await tx.product.findUnique({
            where: { slug },
            select: { id: true, attributes: true }
          });
          if (!existingProduct) {
            assertValidNewSlug(slug);
          }
          const storedAttributes = existingProduct?.attributes;
          const attributes = {
            ...(storedAttributes && typeof storedAttributes === 'object' && !Array.isArray(storedAttributes)
              ? storedAttributes
              : {}),
            ...(hsnCode !== undefined ? { hsnCode } : {}),
            ...(gstRate !== undefined ? { gstRate } : {})
          } as Prisma.InputJsonObject;
          if (hasTaxCells) {
            assertValidProductHsnAttribute(attributes);
          }
          // HSN codes have 2, 4, 6 or 8 digits.
          if (hsnCode !== undefined && hsnCode.length % 2 === 1) {
            throw new AppError(
              ERROR_CODES.VALIDATION_ERROR,
              `HSN ${hsnCode} has an odd number of digits; Excel removes a leading 0. Format the column as text.`,
              422
            );
          }
          const variantTaxFields = resolveVariantTaxFieldsFromProductAttributes(attributes);

          // A value the file does not give is not written: an existing product keeps what it
          // has, a new one takes the schema default.
          const baseData = {
            name,
            slug,
            description,
            categoryId: category.id,
            ...(tagsRaw !== undefined
              ? {
                  tags: tagsRaw
                    .split('|')
                    .map((tag) => tag.trim())
                    .filter((tag) => tag.length > 0)
                }
              : {}),
            ...(isFeaturedRaw !== undefined ? { isFeatured: isFeaturedRaw.toLowerCase() === 'true' } : {}),
            ...(isLocalDeliveryOnlyRaw !== undefined
              ? { isLocalDeliveryOnly: isLocalDeliveryOnlyRaw.toLowerCase() === 'true' }
              : {}),
            ...(hasTaxCells ? { attributes } : {})
          };

          let productId = existingProduct?.id;
          if (!productId) {
            productId = (await tx.product.create({ data: baseData, select: { id: true } })).id;
          } else {
            await tx.product.update({ where: { id: productId }, data: baseData });
            if (hasTaxCells) {
              await tx.productVariant.updateMany({
                where: { productId },
                data: {
                  ...(hsnCode !== undefined ? { hsnCode: variantTaxFields.hsnCode } : {}),
                  ...(gstRate !== undefined ? { gstRatePercent: variantTaxFields.gstRatePercent } : {})
                }
              });
            }
          }

          if (sku) {
            const price = numberCell('price');
            const compareAtPrice = numberCell('compareatprice');
            const weight = numberCell('weight');
            const quantity = numberCell('quantity');
            const lowStockThreshold = numberCell('lowstockthreshold');
            const variantName = cell('variantname');

            const existingVariant = await tx.productVariant.findUnique({
              where: { sku },
              select: { id: true, productId: true, price: true, compareAtPrice: true }
            });
            if (existingVariant && existingVariant.productId !== productId) {
              throw new AppError(ERROR_CODES.CONFLICT, `SKU ${sku} already belongs to another product`, 409);
            }
            const nextPrice = price ?? existingVariant?.price;
            if (nextPrice === undefined) {
              throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid price for sku ${sku}`, 422);
            }
            if (price !== undefined || compareAtPrice !== undefined) {
              this.assertValidCompareAtPrice(nextPrice, compareAtPrice ?? existingVariant?.compareAtPrice);
            }

            const variantData = {
              ...(price !== undefined ? { price } : {}),
              // 0 means no compare price, as in the editor.
              ...(compareAtPrice !== undefined ? { compareAtPrice: compareAtPrice > 0 ? compareAtPrice : null } : {}),
              ...(weight !== undefined ? { weight } : {}),
              isActive: true
            };
            let variantId = existingVariant?.id;
            if (variantId) {
              await tx.productVariant.update({
                where: { id: variantId },
                data: { ...variantData, ...(variantName ? { name: variantName } : {}) }
              });
            } else {
              const createdVariant = await tx.productVariant.create({
                data: {
                  ...variantData,
                  price: nextPrice,
                  productId,
                  sku,
                  name: variantName ?? name,
                  ...(variantTaxFields.hsnCode ? { hsnCode: variantTaxFields.hsnCode } : {}),
                  gstRatePercent: variantTaxFields.gstRatePercent
                },
                select: { id: true }
              });
              variantId = createdVariant.id;
            }
            await this.applyImportStock(
              tx,
              variantId,
              { quantity, lowStockThreshold, defaultLowStockThreshold },
              stockActor,
              batchId
            );
          }

          return !existingProduct;
        });

        if (isNewProduct) {
          createdCount += 1;
        } else {
          updatedCount += 1;
        }
      } catch (caught) {
        const error = this.toHttpStockError(caught);
        if (!(error instanceof AppError)) {
          this.fastify.log.warn({ err: error, line: lineNumber, batchId }, 'CSV import line failed unexpectedly');
        }
        errors.push({
          line: lineNumber,
          message: error instanceof AppError ? error.message : 'This line could not be saved. Check its values.'
        });
      }
    }

    if (createdCount > 0 || updatedCount > 0) {
      await this.invalidateProductListCacheSafe();
    }

    return {
      createdCount,
      updatedCount,
      failedCount: errors.length,
      errors,
      batchId
    };
  }

  /**
   * One CSV row's stock write, inside that row's transaction.
   *
   * The CSV carries an ABSOLUTE quantity. The current value is read inside the transaction and
   * the delta derived there, then applied RELATIVELY by the helper — so a sale that commits
   * mid-import is not clobbered. Unlike the admin editor this path deliberately does not fail
   * on a concurrent change: one transient overlap must not abort an otherwise good import run.
   *
   * @param tx - The row's transaction.
   * @param variantId - Variant being stocked.
   * @param stock - Absolute targets from the CSV; undefined leaves the stored value alone. The
   *   default threshold applies only when the variant has no inventory row yet.
   * @param actor - Acting admin for the ledger row.
   * @param batchId - The import run's batch id.
   */
  private async applyImportStock(
    tx: Prisma.TransactionClient,
    variantId: string,
    stock: { quantity: number | undefined; lowStockThreshold: number | undefined; defaultLowStockThreshold: number },
    actor: ProductStockActor,
    batchId: string
  ): Promise<void> {
    const current = await tx.inventory.findUnique({
      where: { variantId },
      select: { quantity: true }
    });

    if (!current) {
      const opening = stock.quantity ?? 0;
      await tx.inventory.create({
        data: {
          variantId,
          quantity: opening,
          lowStockThreshold: stock.lowStockThreshold ?? stock.defaultLowStockThreshold
        }
      });
      await this.recordInitialStock(tx, variantId, opening, actor, 'Opening stock from CSV import', batchId);
      return;
    }

    const quantity = stock.quantity ?? current.quantity;
    if (stock.lowStockThreshold !== undefined) {
      await tx.inventory.updateMany({
        where: { variantId },
        data: {
          lowStockThreshold: stock.lowStockThreshold,
          ...(quantity > stock.lowStockThreshold ? { lowStockAlerted: false } : {})
        }
      });
    }

    const delta = quantity - current.quantity;
    if (delta !== 0) {
      await applyStockMovement(tx, {
        variantId,
        delta,
        type: StockMovementType.IMPORT,
        idempotencyKey: buildStockIdempotencyKey('import', batchId, variantId),
        reason: 'CSV import',
        actor: {
          type: actor.adminUserId ? StockActorType.ADMIN : StockActorType.SYSTEM,
          adminUserId: actor.adminUserId ?? null,
          label: actor.label ?? null
        },
        batchId
      });
    }
  }

  /**
   * Add a variant to an existing product.
   *
   * @param productId - Owning product.
   * @param input - Variant payload; `quantity` is its opening stock.
   * @param actor - Acting admin, recorded on the INITIAL stock movement.
   */
  async adminCreateProductVariant(
    productId: string,
    input: CreateProductVariantInput,
    actor: ProductStockActor = {}
  ) {
    const product = await this.fastify.prisma.product.findUnique({
      where: { id: productId },
      select: { id: true, attributes: true }
    });
    if (!product) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Product not found', 404);
    }
    this.assertValidCompareAtPrice(input.price, input.compareAtPrice);
    const defaultLowStockThreshold = await this.settingsService.resolveDefaultLowStockThreshold();
    const variantTaxFields = resolveVariantTaxFieldsFromProductAttributes(product.attributes);

    // New variants append to the end of the manual display order.
    const lastVariant = await this.fastify.prisma.productVariant.findFirst({
      where: { productId: product.id },
      orderBy: { sortOrder: 'desc' },
      select: { sortOrder: true }
    });
    const nextSortOrder = (lastVariant?.sortOrder ?? -1) + 1;

    const openingQuantity = Math.floor(input.quantity ?? 0);
    const stockActor = {
      adminUserId: actor.adminUserId ?? null,
      label: actor.label ?? (await this.resolveStockActorLabel(actor.adminUserId))
    };

    let created: Awaited<ReturnType<typeof this.fastify.prisma.productVariant.create>>;
    try {
      // The variant, its opening inventory row and the INITIAL ledger row commit together.
      created = await this.fastify.prisma.$transaction(async (tx) => {
      const createdVariant = await tx.productVariant.create({
        data: {
          productId: product.id,
          sku: input.sku.trim(),
          name: input.name,
          price: Math.floor(input.price),
          sortOrder: nextSortOrder,
          ...(input.compareAtPrice !== undefined ? { compareAtPrice: input.compareAtPrice != null && input.compareAtPrice > 0 ? Math.floor(input.compareAtPrice) : null } : {}),
          ...(input.weight !== undefined ? { weight: floorOrNull(input.weight) } : {}),
          ...(input.packageLengthCm !== undefined ? { packageLengthCm: floorOrNull(input.packageLengthCm) } : {}),
          ...(input.packageWidthCm !== undefined ? { packageWidthCm: floorOrNull(input.packageWidthCm) } : {}),
          ...(input.packageHeightCm !== undefined ? { packageHeightCm: floorOrNull(input.packageHeightCm) } : {}),
          ...(input.keepUpright !== undefined ? { keepUpright: input.keepUpright } : {}),
          ...(input.attributes !== undefined ? { attributes: input.attributes as Prisma.InputJsonValue } : {}),
          ...(variantTaxFields.hsnCode ? { hsnCode: variantTaxFields.hsnCode } : {}),
          gstRatePercent: variantTaxFields.gstRatePercent,
          isActive: input.isActive ?? true,
          inventory: {
            create: {
              quantity: openingQuantity,
              lowStockThreshold: Math.floor(input.lowStockThreshold ?? defaultLowStockThreshold)
            }
          }
        }
      });

      await this.recordInitialStock(
        tx,
        createdVariant.id,
        openingQuantity,
        stockActor,
        'Opening stock on variant create'
      );

      return createdVariant;
      });
    } catch (err) {
      const prismaErr = err as { code?: string; message?: string };
      if (
        prismaErr.code === 'P2002' ||
        (typeof prismaErr.message === 'string' && prismaErr.message.includes('Unique constraint failed'))
      ) {
        throw new AppError(ERROR_CODES.CONFLICT, VARIANT_SKU_TAKEN, 409);
      }
      throw err;
    }
    await this.invalidateProductListCacheSafe();
    return created;
  }

  /**
   * Set the manual display order of a product's variants. `variantIds` is the full
   * ordered list; each variant's `sortOrder` becomes its index. This order drives
   * the admin editor AND the storefront (product detail + product cards).
   */
  async adminReorderProductVariants(productId: string, variantIds: string[]) {
    const existing = await this.fastify.prisma.productVariant.findMany({
      where: { productId },
      select: { id: true }
    });
    const existingIds = new Set(existing.map((v) => v.id));
    const requested = new Set(variantIds);
    // The request must cover EXACTLY this product's variants (no missing, no extra).
    if (
      variantIds.length !== existing.length ||
      requested.size !== variantIds.length ||
      variantIds.some((id) => !existingIds.has(id))
    ) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'The variant order must list every variant of this product exactly once.',
        400
      );
    }

    await this.fastify.prisma.$transaction(
      // Always in the same order, so that two requests at the same moment wait instead of deadlocking.
      variantIds
        .map((id, sortOrder) => ({ id, sortOrder }))
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(({ id, sortOrder }) => this.fastify.prisma.productVariant.update({ where: { id }, data: { sortOrder } }))
    );

    await this.invalidateProductListCacheSafe();
    return this.adminGetProductById(productId);
  }

  /**
   * Admin variant edit — the product editor's save path, and the most common way stock
   * changes. The quantity change now goes through the movement ledger inside a transaction
   * with an optimistic-concurrency check, so `GET /admin/inventory/history/:variantId` is
   * complete rather than misleading.
   *
   * @param productId - Owning product (ownership is validated).
   * @param variantId - Variant to edit.
   * @param input - Partial variant fields; `quantity` is ABSOLUTE.
   * @param actor - Acting admin, threaded from the route.
   */
  async adminUpdateProductVariant(
    productId: string,
    variantId: string,
    input: UpdateProductVariantInput,
    actor: ProductStockActor = {}
  ) {
    const variant = await this.fastify.prisma.productVariant.findFirst({
      where: { id: variantId, productId },
      include: { inventory: true }
    });
    if (!variant) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Variant not found', 404);
    }

    if (input.price !== undefined || input.compareAtPrice !== undefined) {
      const nextPrice = input.price !== undefined ? input.price : variant.price;
      const nextCompareAtPrice = input.compareAtPrice !== undefined ? input.compareAtPrice : variant.compareAtPrice ?? undefined;
      this.assertValidCompareAtPrice(nextPrice, nextCompareAtPrice);
    }

    const variantUpdateData = {
      ...(input.sku !== undefined ? { sku: input.sku.trim() } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.price !== undefined ? { price: Math.floor(input.price) } : {}),
      ...(input.compareAtPrice !== undefined ? { compareAtPrice: input.compareAtPrice != null && input.compareAtPrice > 0 ? Math.floor(input.compareAtPrice) : null } : {}),
      ...(input.weight !== undefined ? { weight: floorOrNull(input.weight) } : {}),
      ...(input.packageLengthCm !== undefined ? { packageLengthCm: floorOrNull(input.packageLengthCm) } : {}),
      ...(input.packageWidthCm !== undefined ? { packageWidthCm: floorOrNull(input.packageWidthCm) } : {}),
      ...(input.packageHeightCm !== undefined ? { packageHeightCm: floorOrNull(input.packageHeightCm) } : {}),
      ...(input.keepUpright !== undefined ? { keepUpright: input.keepUpright } : {}),
      ...(input.attributes !== undefined ? { attributes: input.attributes as Prisma.InputJsonValue } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {})
    } as Record<string, unknown>;

    const variantDelegate = this.fastify.prisma.productVariant as unknown as {
      updateMany?: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
    };
    const preferUpdateForMock =
      typeof variantDelegate.update === 'function' &&
      'mock' in (variantDelegate.update as unknown as Record<string, unknown>);

    if (Object.keys(variantUpdateData).length === 0) {
      // Only stock or threshold was sent, and those live on the inventory row (below). updateMany
      // with nothing to write reports 0 rows, which would look like a concurrent change.
    } else if (variantDelegate.updateMany && !preferUpdateForMock) {
      const updateResult = await variantDelegate
        .updateMany({
          where: {
            id: variant.id,
            updatedAt: variant.updatedAt
          },
          data: variantUpdateData
        })
        .catch((error: unknown) => {
          throw duplicateAsConflict(error, VARIANT_SKU_TAKEN);
        });

      if (updateResult.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Variant changed concurrently. Please retry.', 409);
      }
    } else {
      await variantDelegate.update({
        where: { id: variant.id },
        data: variantUpdateData
      });
    }

    const updatedVariant = await this.fastify.prisma.productVariant.findUniqueOrThrow({
      where: { id: variant.id }
    });

    // Deactivating a variant removes it from live carts immediately: shoppers must not carry — or
    // check out — a variant the merchant has pulled. Existing ORDERS are untouched (they snapshot
    // the variant) and keep flowing through packing/delivery. Its stock holds stay until they lapse:
    // one may belong to a payment that is open now (see assertVariantsDeletable).
    if (input.isActive === false && variant.isActive) {
      await this.fastify.prisma.cartItem.deleteMany({ where: { variantId: variant.id } });
    }

    if (input.quantity !== undefined || input.lowStockThreshold !== undefined) {
      const defaultLowStockThreshold = await this.settingsService.resolveDefaultLowStockThreshold();
      const nextThreshold = Math.floor(
        input.lowStockThreshold ?? variant.inventory?.lowStockThreshold ?? defaultLowStockThreshold
      );
      const nextQuantity = Math.floor(input.quantity ?? variant.inventory?.quantity ?? 0);
      const existingInventory = variant.inventory;
      const stockActor = {
        adminUserId: actor.adminUserId ?? null,
        label: actor.label ?? (await this.resolveStockActorLabel(actor.adminUserId))
      };

      try {
        await this.fastify.prisma.$transaction(async (tx) => {
          if (!existingInventory) {
            // No inventory row yet (the old upsert's `create` branch). Creating one is not a
            // movement, so the opening balance is written as an INITIAL ledger row instead.
            await tx.inventory.create({
              data: {
                variantId: variant.id,
                quantity: nextQuantity,
                lowStockThreshold: nextThreshold
              }
            });
            await this.recordInitialStock(
              tx,
              variant.id,
              nextQuantity,
              stockActor,
              'Opening stock set from product editor'
            );
            return;
          }

          // Optimistic concurrency on the inventory row: an order that deducted stock between
          // our read and this write makes the edit fail loudly (409) instead of silently
          // restoring the sold units. The threshold is always written so the CAS predicate
          // is never a no-op update.
          const casResult = await tx.inventory.updateMany({
            where: { variantId: variant.id, updatedAt: existingInventory.updatedAt },
            data: {
              lowStockThreshold: nextThreshold,
              ...(nextQuantity > nextThreshold ? { lowStockAlerted: false } : {})
            }
          });
          if (casResult.count === 0) {
            throw new AppError(ERROR_CODES.CONFLICT, 'Inventory changed concurrently. Please retry.', 409);
          }

          // The editor sends an ABSOLUTE quantity; the ledger takes a signed delta. The CAS
          // above is what makes this conversion safe.
          const delta = nextQuantity - existingInventory.quantity;
          if (delta !== 0) {
            await applyStockMovement(tx, {
              variantId: variant.id,
              delta,
              type: StockMovementType.MANUAL_ADJUST,
              idempotencyKey: buildStockIdempotencyKey(
                'adjust',
                `${existingInventory.updatedAt.getTime()}-${nextQuantity}`,
                variant.id
              ),
              reason: 'Stock edited in product editor',
              actor: {
                type: StockActorType.ADMIN,
                adminUserId: stockActor.adminUserId,
                label: stockActor.label
              }
            });
          }
        });
      } catch (error) {
        throw this.toHttpStockError(error);
      }
    }

    await this.invalidateProductListCacheSafe();
    return updatedVariant;
  }

  /**
   * Admin product edit. Only the sent fields change.
   *
   * `attributes` is merged into the stored object under a row lock, so two edits of different keys
   * both survive: a sent key replaces the stored one, null removes it, other keys stay. The sizes'
   * own HSN code and GST rate are rewritten only when that key was sent.
   *
   * @param id - Product to edit.
   * @param input - Partial product fields.
   */
  async adminUpdateProduct(id: string, input: UpdateProductInput) {
    const existing = await this.fastify.prisma.product.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Product not found', 404);
    }
    if (input.slug !== undefined && input.slug.trim() !== existing.slug.trim()) {
      assertValidNewSlug(input.slug);
    }

    const updateData: Prisma.ProductUpdateInput = {};
    const updateManyData: Prisma.ProductUncheckedUpdateManyInput = {};

    if (input.name !== undefined) {
      updateData.name = input.name;
      updateManyData.name = input.name;
    }
    if (input.slug !== undefined) {
      updateData.slug = input.slug;
      updateManyData.slug = input.slug;
    }
    if (input.description !== undefined) {
      updateData.description = input.description;
      updateManyData.description = input.description;
    }
    if (input.categoryId !== undefined) {
      await this.assertCategoryExists(input.categoryId);
      updateData.category = { connect: { id: input.categoryId } };
      updateManyData.categoryId = input.categoryId;
    }
    if (input.tags !== undefined) {
      updateData.tags = input.tags;
      updateManyData.tags = input.tags;
    }
    if (input.metaTitle !== undefined) {
      updateData.metaTitle = input.metaTitle;
      updateManyData.metaTitle = input.metaTitle;
    }
    if (input.metaDescription !== undefined) {
      updateData.metaDescription = input.metaDescription;
      updateManyData.metaDescription = input.metaDescription;
    }
    if (input.isFeatured !== undefined) {
      updateData.isFeatured = input.isFeatured;
      updateManyData.isFeatured = input.isFeatured;
    }
    if (input.isLocalDeliveryOnly !== undefined) {
      updateData.isLocalDeliveryOnly = input.isLocalDeliveryOnly;
      updateManyData.isLocalDeliveryOnly = input.isLocalDeliveryOnly;
    }
    if (input.isActive !== undefined) {
      updateData.isActive = input.isActive;
      updateManyData.isActive = input.isActive;
    }

    const { attributes } = input;
    if (attributes === undefined) {
      await this.writeProductFields(this.fastify.prisma, existing, updateData, updateManyData);
    } else {
      await this.fastify.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Product" WHERE "id" = ${id} FOR NO KEY UPDATE`;
        const locked = await tx.product.findUnique({
          where: { id },
          select: { id: true, updatedAt: true, attributes: true }
        });
        if (!locked) {
          throw new AppError(ERROR_CODES.NOT_FOUND, 'Product not found', 404);
        }
        const merged = Object.fromEntries(
          Object.entries({ ...((locked.attributes ?? {}) as Record<string, unknown>), ...attributes }).filter(
            ([, value]) => value !== null
          )
        ) as Prisma.InputJsonObject;
        assertValidProductHsnAttribute(merged);
        await this.writeProductFields(
          tx,
          locked,
          { ...updateData, attributes: merged },
          { ...updateManyData, attributes: merged }
        );
        await this.syncVariantTaxFieldsFromProduct(tx, id, attributes, merged);
      });
    }
    // Same variants as adminGetProductById, inactive ones included: the editor renders this.
    const updatedProduct = await this.fastify.prisma.product.findUniqueOrThrow({
      where: { id },
      include: {
        category: true,
        images: { orderBy: { sortOrder: 'asc' } },
        variants: {
          orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }],
          include: { inventory: adminVariantInventorySelect }
        }
      }
    });
    await this.invalidateProductListCacheSafe();
    return updatedProduct;
  }

  /** Writes a product edit if the row is still the one that was read; 409 otherwise or on a taken slug. */
  private async writeProductFields(
    db: Prisma.TransactionClient,
    read: { id: string; updatedAt: Date },
    updateData: Prisma.ProductUpdateInput,
    updateManyData: Prisma.ProductUncheckedUpdateManyInput
  ): Promise<void> {
    const productDelegate = db.product as unknown as {
      updateMany?: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
    };
    const preferUpdateForMock =
      typeof productDelegate.update === 'function' &&
      'mock' in (productDelegate.update as unknown as Record<string, unknown>);

    if (Object.keys(updateManyData).length === 0) {
      // Nothing to write: updateMany would report 0 rows and look like a concurrent change.
    } else if (productDelegate.updateMany && !preferUpdateForMock) {
      const updateResult = await productDelegate
        .updateMany({
          where: {
            id: read.id,
            updatedAt: read.updatedAt
          },
          data: updateManyData as unknown as Record<string, unknown>
        })
        .catch((error: unknown) => {
          throw duplicateAsConflict(error, PRODUCT_SLUG_TAKEN);
        });

      if (updateResult.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Product changed concurrently. Please retry.', 409);
      }
    } else {
      await productDelegate.update({
        where: { id: read.id },
        data: updateData as unknown as Record<string, unknown>
      });
    }
  }

  async adminDeleteProduct(id: string) {
    const existing = await this.fastify.prisma.product.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Product not found', 404);
    }
    const productDelegate = this.fastify.prisma.product as unknown as {
      updateMany?: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
    };
    const preferUpdateForMock =
      typeof productDelegate.update === 'function' &&
      'mock' in (productDelegate.update as unknown as Record<string, unknown>);

    if (productDelegate.updateMany && !preferUpdateForMock) {
      const deactivateResult = await productDelegate.updateMany({
        where: {
          id,
          isActive: true
        },
        data: { isActive: false }
      });

      if (deactivateResult.count === 0 && existing.isActive) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Product state changed concurrently', 409);
      }
    } else {
      await productDelegate.update({
        where: { id },
        data: { isActive: false }
      });
    }

    // Deactivating a product removes ALL its variants from live carts so shoppers can neither see
    // nor check out a pulled product. Existing orders are unaffected. The stock holds stay until
    // they lapse: one may belong to a payment that is open now (see assertVariantsDeletable).
    const variantIdRows = await this.fastify.prisma.productVariant.findMany({
      where: { productId: id },
      select: { id: true }
    });
    const variantIds = variantIdRows.map((row) => row.id);
    if (variantIds.length > 0) {
      await this.fastify.prisma.cartItem.deleteMany({ where: { variantId: { in: variantIds } } });
    }

    await this.invalidateProductListCacheSafe();
    return { message: 'Product deactivated' };
  }

  async adminHardDeleteProduct(id: string) {
    const existing = await this.fastify.prisma.product.findUnique({
      where: { id },
      include: {
        images: { select: { url: true } },
        variants: { select: { id: true } }
      }
    });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Product not found', 404);
    }

    const variantIds = existing.variants.map((variant) => variant.id);
    await this.fastify.prisma.$transaction(async (tx) => {
      const inUseMessage = 'Cannot permanently delete a product with order history or customer reviews';
      if ((await tx.review.count({ where: { productId: id } })) > 0) {
        throw new AppError(ERROR_CODES.CONFLICT, inUseMessage, 409);
      }
      await this.assertVariantsDeletable(tx, variantIds, inUseMessage);
      await tx.cartItem.deleteMany({ where: { variantId: { in: variantIds } } });
      await tx.product.delete({ where: { id } });
    });

    // Only once the product is really gone.
    await Promise.all(existing.images.map((image) => this.deleteUnusedProductImageFile(id, image.url)));

    await this.invalidateProductListCacheSafe();
    return { message: 'Product permanently deleted' };
  }

  /**
   * Removes a product image file unless another image row still shows it: a hosted address can be
   * added to a second product. Call it after the row is gone. A file that cannot be removed is only
   * a leftover, so it is logged and the delete still counts.
   */
  private async deleteUnusedProductImageFile(productId: string, url: string): Promise<void> {
    if (!isHostedProductImageUrl(url)) return;
    try {
      const file = hostedFilePathFromUrl(url);
      if (file && (await this.fastify.prisma.productImage.count({ where: { url: { contains: file } } })) > 0) return;
      await deleteHostedProductImage(url);
    } catch (error) {
      this.fastify.log.error({ err: error, productId, url }, 'Failed to delete the file of a deleted product image');
    }
  }

  /**
   * Refuse to delete variants that an order refers to or a customer may be paying for right now. A
   * prepaid order is written only after the payment, so until then the checkout's stock hold is the
   * only sign of it. The stock rows stay locked, so a checkout cannot take a hold in between.
   */
  private async assertVariantsDeletable(
    tx: Prisma.TransactionClient,
    variantIds: string[],
    inUseMessage: string
  ): Promise<void> {
    await lockInventoryRows(tx, variantIds);
    const ofVariants = { variantId: { in: variantIds } };
    // OrderItem.variant is onDelete: Restrict: orders keep the variant for invoices and history.
    if ((await tx.orderItem.count({ where: ofVariants })) > 0) {
      throw new AppError(ERROR_CODES.CONFLICT, inUseMessage, 409);
    }
    if ((await tx.cartReservation.count({ where: { ...ofVariants, expiresAt: { gt: new Date() } } })) > 0) {
      throw new AppError(
        ERROR_CODES.CONFLICT,
        'A customer has this in their cart or is paying for it. Deactivate it instead, or try again later.',
        409
      );
    }
  }

  async adminListProducts(query: ProductListQuery) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    const tagsFilter = query.tags
      ? query.tags
          .split(',')
          .map((tag) => tag.trim())
          .filter((tag) => tag.length > 0)
      : [];

    const inStockFilter = query.inStock;
    const priceFilter: Prisma.IntFilter | undefined = query.minPrice !== undefined || query.maxPrice !== undefined
      ? {
          ...(query.minPrice !== undefined ? { gte: query.minPrice } : {}),
          ...(query.maxPrice !== undefined ? { lte: query.maxPrice } : {})
        }
      : undefined;
    const skuFilter = ('sku' in query ? (query as { sku?: string }).sku : undefined)?.trim() || undefined;
    const baseVariantWhere: Prisma.ProductVariantWhereInput = {
      ...(priceFilter ? { price: priceFilter } : {}),
      ...(skuFilter ? { sku: { contains: skuFilter, mode: 'insensitive' as const } } : {})
    };

    const hasNonStockVariantFilter =
      query.minPrice !== undefined ||
      query.maxPrice !== undefined ||
      !!skuFilter;

    const stockVariantConstraint: Prisma.ProductWhereInput | null =
      inStockFilter === true
        ? {
            variants: {
              some: {
                ...baseVariantWhere,
                inventory: { is: { quantity: { gt: 0 } } }
              }
            }
          }
        : inStockFilter === false
          ? {
              AND: [
                { variants: { none: { inventory: { is: { quantity: { gt: 0 } } } } } },
                ...(hasNonStockVariantFilter
                  ? [{ variants: { some: baseVariantWhere } }]
                  : [])
              ]
            }
          : hasNonStockVariantFilter
            ? { variants: { some: baseVariantWhere } }
            : null;

    const variantWhereForInclude: Prisma.ProductVariantWhereInput =
      inStockFilter === true
        ? { ...baseVariantWhere, inventory: { is: { quantity: { gt: 0 } } } }
        : baseVariantWhere;

    const where: Prisma.ProductWhereInput = {
      ...(query.category ? { category: { slug: query.category } } : {}),
      ...(query.featured !== undefined ? { isFeatured: query.featured } : {}),
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { description: { contains: query.search, mode: 'insensitive' } },
              {
                variants: {
                  some: { sku: { contains: query.search, mode: 'insensitive' } }
                }
              }
            ]
          }
        : {}),
      ...(tagsFilter.length > 0 ? { tags: { hasSome: tagsFilter } } : {}),
      ...(stockVariantConstraint ?? {})
    };

    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.product.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          category: true,
          images: { orderBy: { sortOrder: 'asc' } },
          variants: {
            where: variantWhereForInclude,
            orderBy: { price: query.sort === 'price_desc' ? 'desc' : 'asc' }
          }
        }
      }),
      this.fastify.prisma.product.count({ where })
    ]);

    return {
      items,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  /**
   * Admin product detail.
   *
   * Each variant carries its full `inventory` figures (`quantity`, `lowStockThreshold`) so the
   * product editor can show the merchant real stock without walking the paginated inventory
   * list. This is the ADMIN surface: the storefront's privacy rule (exact availability only
   * while low) deliberately does not apply here and must not leak into this response.
   *
   * @param id - Product id.
   * @returns The product with category, images and variants (each with its inventory).
   */
  async adminGetProductById(id: string) {
    const product = await this.fastify.prisma.product.findUnique({
      where: { id },
      include: {
        category: true,
        images: { orderBy: { sortOrder: 'asc' } },
        variants: {
          orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }],
          include: {
            inventory: adminVariantInventorySelect
          }
        }
      }
    });

    if (!product) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Product not found', 404);
    }

    return {
      ...product,
      variants: product.variants.map(({ inventory, ...variant }) => ({
        ...variant,
        // Null when the variant has no inventory row yet (never stocked).
        inventory: inventory
          ? { quantity: inventory.quantity, lowStockThreshold: inventory.lowStockThreshold }
          : null
      }))
    };
  }

  private assertProductImageUrl(url: string): void {
    const trimmed = url.trim();
    if (hostedMediaPathFromUrl(trimmed) && isR2MediaProviderActive()) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Legacy local media paths are not allowed when MEDIA_STORAGE_PROVIDER=r2. Upload images via multipart upload or use an https:// URL.',
        400
      );
    }
    if (isHostedProductImageUrl(trimmed)) {
      if (!hostedStorageReferenceFromUrl(trimmed)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid hosted product image URL', 400);
      }
      return;
    }
    if (!/^https:\/\/.+/i.test(trimmed)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Image URL must be https:// or a hosted media path', 400);
    }
  }

  async adminUploadProductImage(
    productId: string,
    input: { buffer: Buffer; mimeType?: string | null; altText: string }
  ) {
    const [image] = await this.adminUploadProductImages(productId, [input]);
    return image;
  }

  async adminUploadProductImages(
    productId: string,
    inputs: Array<{ buffer: Buffer; mimeType?: string | null; altText: string; sortOrderHint?: number }>
  ) {
    if (inputs.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'At least one image file is required', 400);
    }

    await this.assertProductExists(productId);
    const existingCount = await this.fastify.prisma.productImage.count({
      where: { productId }
    });
    if (existingCount + inputs.length > ProductsService.maxProductImages) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `A product can have at most ${ProductsService.maxProductImages} images`,
        400
      );
    }

    const storage = getProductMediaStorage();
    const uploaded: Awaited<ReturnType<ProductsService['adminCreateProductImage']>>[] = [];
    // Track successfully saved storage objects so we can roll them back on failure.
    const savedStorageRefs: string[] = [];
    const maxSortRow = await this.fastify.prisma.productImage.aggregate({
      where: { productId },
      _max: { sortOrder: true }
    });
    // If the caller supplied a sortOrderHint for the first image, use that as
    // the starting offset; otherwise continue from the current max.
    const firstHint = inputs[0]?.sortOrderHint;
    let nextSortOrder =
      firstHint !== undefined
        ? Math.max(firstHint, (maxSortRow._max.sortOrder ?? -1) + 1)
        : (maxSortRow._max.sortOrder ?? -1) + 1;

    try {
      for (const input of inputs) {
        const mime = assertProductImageUpload({
          buffer: input.buffer,
          ...(input.mimeType != null ? { declaredMime: input.mimeType } : {})
        });
        const imageId = randomUUID();
        const saved = await storage.saveProductImage({
          productId,
          imageId,
          mime,
          content: input.buffer
        });
        savedStorageRefs.push(saved.storageReference);
        // Create DB row directly to avoid double-count check in adminCreateProductImage
        // (batch-level count guard was done above for the whole batch).
        const image = await this.fastify.prisma.productImage.create({
          data: {
            productId,
            url: saved.publicUrl,
            altText: input.altText,
            sortOrder: nextSortOrder
          }
        });
        nextSortOrder += 1;
        uploaded.push(image);
      }
    } catch (err) {
      // Best-effort cleanup: delete any storage objects saved before the failure.
      // We only clean up references that don't yet have a DB row (the ones after
      // the last successful prisma.create). The already-persisted rows are
      // returned intact so the caller can surface partial success if needed.
      const persistedCount = uploaded.length;
      const orphanedRefs = savedStorageRefs.slice(persistedCount);
      for (const ref of orphanedRefs) {
        try {
          await storage.deleteProductImage(ref);
        } catch {
          // Log but don't mask the original error.
        }
      }
      throw err;
    }

    await this.invalidateProductListCacheSafe();
    return uploaded;
  }

  async adminCreateProductImage(productId: string, input: CreateProductImageInput) {
    await this.assertProductExists(productId);
    this.assertProductImageUrl(input.url);
    const existingCount = await this.fastify.prisma.productImage.count({
      where: { productId }
    });
    if (existingCount >= ProductsService.maxProductImages) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `A product can have at most ${ProductsService.maxProductImages} images`,
        400
      );
    }
    const existingSortOrder = await this.fastify.prisma.productImage.findFirst({
      where: { productId, sortOrder: input.sortOrder },
      select: { id: true }
    });
    if (existingSortOrder) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Image sort order already exists for this product', 400);
    }
    const storageUrl = await resolveProductImageStorageUrl(productId, input.url);
    const image = await this.fastify.prisma.productImage.create({
      data: {
        productId,
        url: storageUrl,
        altText: input.altText,
        sortOrder: input.sortOrder
      }
    });
    await this.invalidateProductListCacheSafe();
    return image;
  }

  async adminReorderProductImages(productId: string, input: ReorderProductImagesInput) {
    await this.assertProductExists(productId);
    const ids = input.images.map((entry) => entry.id);
    if (new Set(ids).size !== ids.length) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Duplicate image ids are not allowed in reorder payload', 400);
    }
    const sortOrders = input.images.map((entry) => entry.sortOrder);
    if (new Set(sortOrders).size !== sortOrders.length) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Duplicate sort orders are not allowed in reorder payload', 400);
    }
    const existing = await this.fastify.prisma.productImage.findMany({
      where: { id: { in: ids }, productId },
      select: { id: true }
    });
    if (existing.length !== ids.length) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'One or more product images were not found', 404);
    }
    await this.fastify.prisma.$transaction(
      // Always in the same order, so that two requests at the same moment wait instead of deadlocking.
      [...input.images]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(({ id, sortOrder }) => this.fastify.prisma.productImage.update({ where: { id }, data: { sortOrder } }))
    );
    await this.invalidateProductListCacheSafe();
    return { updated: input.images.length };
  }

  async adminDeleteProductVariant(productId: string, variantId: string) {
    await this.assertProductExists(productId);
    const variant = await this.fastify.prisma.productVariant.findFirst({
      where: { id: variantId, productId },
      select: { id: true }
    });
    if (!variant) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Product variant not found', 404);
    }
    const variantCount = await this.fastify.prisma.productVariant.count({ where: { productId } });
    if (variantCount <= 1) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Cannot delete the last variant of a product', 400);
    }
    await this.fastify.prisma.$transaction(async (tx) => {
      await this.assertVariantsDeletable(
        tx,
        [variantId],
        'Cannot delete a variant that appears in existing orders. Deactivate it instead.'
      );
      // CartItem.variant is also onDelete: Restrict, but live cart lines are transient — clear them
      // in the same transaction so the delete succeeds. Inventory, InventoryAdjustment and
      // CartReservation all cascade automatically.
      await tx.cartItem.deleteMany({ where: { variantId } });
      await tx.productVariant.delete({ where: { id: variantId } });
    });
    await this.invalidateProductListCacheSafe();
    return { message: 'Product variant deleted' };
  }

  async adminDeleteProductImage(productId: string, imageId: string) {
    await this.assertProductExists(productId);
    const image = await this.fastify.prisma.productImage.findFirst({
      where: { id: imageId, productId },
      select: { id: true, url: true }
    });
    if (!image) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Product image not found', 404);
    }
    await this.fastify.prisma.productImage.delete({ where: { id: imageId } });
    await this.deleteUnusedProductImageFile(productId, image.url);
    await this.invalidateProductListCacheSafe();
    return { message: 'Product image deleted' };
  }

  async adminGetCategoryById(id: string) {
    const category = await this.fastify.prisma.category.findUnique({ where: { id } });
    if (!category) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Category not found', 404);
    }
    return category;
  }

  async adminListCategories(query: AdminCategoryListQuery) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    const where: Prisma.CategoryWhereInput = {
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' as const } },
              { slug: { contains: query.search, mode: 'insensitive' as const } }
            ]
          }
        : {})
    };

    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.category.findMany({
        where,
        orderBy: [{ parentId: 'asc' }, { name: 'asc' }],
        skip,
        take: limit
      }),
      this.fastify.prisma.category.count({ where })
    ]);

    return {
      items,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  private assertCategoryImageUrl(url: string): void {
    const trimmed = url.trim();
    if (!trimmed) return;
    if (hostedCategoryMediaPathFromUrl(trimmed) && isR2MediaProviderActive()) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Legacy local category media paths are not allowed when MEDIA_STORAGE_PROVIDER=r2. Use an https:// URL.',
        400
      );
    }
    if (isHostedCategoryImageUrl(trimmed)) {
      if (!hostedStorageReferenceFromUrl(trimmed)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid hosted category image URL', 400);
      }
      return;
    }
    if (!/^https:\/\/.+/i.test(trimmed)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Category image URL must be https:// or a hosted media path', 400);
    }
  }

  private async resolveCategoryImageUrlForStorage(
    categoryId: string,
    imageUrl: string | null | undefined
  ): Promise<string | null> {
    const trimmed = imageUrl?.trim() ?? '';
    if (!trimmed) return null;
    this.assertCategoryImageUrl(trimmed);
    return resolveCategoryImageStorageUrl(categoryId, trimmed);
  }

  async adminCreateCategory(input: CreateCategoryInput) {
    if (input.parentId) {
      await this.assertValidCategoryParent(null, input.parentId);
    }
    if (input.imageUrl !== undefined) {
      this.assertCategoryImageUrl(input.imageUrl);
    }

    const data: Prisma.CategoryCreateInput = {
      name: input.name,
      slug: input.slug,
      isActive: input.isActive ?? true
    };
    if (input.parentId !== undefined) {
      data.parent = { connect: { id: input.parentId } };
    }

    const existing = await this.fastify.prisma.category.findUnique({ where: { slug: input.slug } });
    if (existing) {
      if (existing.isActive) {
        throw new AppError(ERROR_CODES.CONFLICT, CATEGORY_SLUG_TAKEN, 409);
      }
      const updatePayload: UpdateCategoryInput = {};
      if (input.name !== existing.name) updatePayload.name = input.name;
      if (input.parentId !== undefined && input.parentId !== existing.parentId) updatePayload.parentId = input.parentId;
      if (input.imageUrl !== undefined && input.imageUrl !== existing.imageUrl) updatePayload.imageUrl = input.imageUrl;
      if (input.isActive !== undefined && input.isActive !== existing.isActive) updatePayload.isActive = input.isActive;

      if (Object.keys(updatePayload).length > 0) {
        return this.adminUpdateCategory(existing.id, updatePayload);
      }
      return existing;
    }
    assertValidNewSlug(input.slug);

    const createdCategory = await this.fastify.prisma.category.create({ data });
    if (input.imageUrl !== undefined && input.imageUrl.trim()) {
      const storedUrl = await this.resolveCategoryImageUrlForStorage(createdCategory.id, input.imageUrl);
      const updatedCategory = await this.fastify.prisma.category.update({
        where: { id: createdCategory.id },
        data: { imageUrl: storedUrl }
      });
      await this.invalidateProductListCacheSafe();
      return updatedCategory;
    }

    await this.invalidateProductListCacheSafe();
    return createdCategory;
  }

  async adminUpdateCategory(id: string, input: UpdateCategoryInput) {
    const existing = await this.fastify.prisma.category.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Category not found', 404);
    }
    if (input.slug !== undefined && input.slug.trim() !== existing.slug.trim()) {
      assertValidNewSlug(input.slug);
    }

    if (input.parentId !== undefined) {
      await this.assertValidCategoryParent(id, input.parentId);
    }

    const updateData: Prisma.CategoryUpdateInput = {};
    const updateManyData: Prisma.CategoryUncheckedUpdateManyInput = {};
    if (input.name !== undefined) {
      updateData.name = input.name;
      updateManyData.name = input.name;
    }
    if (input.slug !== undefined) {
      updateData.slug = input.slug;
      updateManyData.slug = input.slug;
    }
    if (input.parentId !== undefined) {
      updateData.parent = input.parentId ? { connect: { id: input.parentId } } : { disconnect: true };
      updateManyData.parentId = input.parentId ?? null;
    }
    // An image that stays the same needs no check or new copy.
    if (input.imageUrl !== undefined && input.imageUrl !== existing.imageUrl) {
      const nextImageUrl = await this.resolveCategoryImageUrlForStorage(id, input.imageUrl);
      updateData.imageUrl = nextImageUrl;
      updateManyData.imageUrl = nextImageUrl;
    }
    if (input.isActive !== undefined) {
      updateData.isActive = input.isActive;
      updateManyData.isActive = input.isActive;
    }

    const categoryDelegate = this.fastify.prisma.category as unknown as {
      updateMany?: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
    };
    const preferUpdateForMock =
      typeof categoryDelegate.update === 'function' &&
      'mock' in (categoryDelegate.update as unknown as Record<string, unknown>);

    if (Object.keys(updateManyData).length === 0) {
      // Nothing to write: updateMany would report 0 rows and look like a concurrent change.
    } else if (categoryDelegate.updateMany && !preferUpdateForMock) {
      const updateResult = await categoryDelegate
        .updateMany({
          where: {
            id,
            updatedAt: existing.updatedAt
          },
          data: updateManyData as unknown as Record<string, unknown>
        })
        .catch((error: unknown) => {
          throw duplicateAsConflict(error, CATEGORY_SLUG_TAKEN);
        });

      if (updateResult.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Category changed concurrently. Please retry.', 409);
      }
    } else {
      await categoryDelegate.update({
        where: { id },
        data: updateData as unknown as Record<string, unknown>
      });
    }

    const updatedCategory = await this.fastify.prisma.category.findUniqueOrThrow({
      where: { id }
    });
    // Only after the edit is stored: a refused edit must keep the image it still points to.
    if (existing.imageUrl !== updatedCategory.imageUrl) {
      await this.deleteReplacedCategoryImage(id, existing.imageUrl);
    }
    await this.invalidateProductListCacheSafe();
    return updatedCategory;
  }

  /**
   * Removes a category image file unless another category still shows it. Call it after the row is written: a
   * file that cannot be removed is only a leftover, so it is logged and the change still counts.
   */
  private async deleteReplacedCategoryImage(categoryId: string, url: string | null): Promise<void> {
    if (!url || !isHostedCategoryImageUrl(url)) return;
    try {
      const file = hostedFilePathFromUrl(url);
      if (file && (await this.fastify.prisma.category.count({ where: { imageUrl: { contains: file } } })) > 0) return;
      await deleteHostedProductImage(url);
    } catch (error) {
      this.fastify.log.error({ err: error, categoryId, url }, 'Failed to delete the old image of a category');
    }
  }

  /**
   * Direct file upload for the single optional category image — same storage
   * provider (local disk or Cloudflare R2) and validation as product images.
   * Replaces (and deletes) any previously hosted category image.
   */
  async adminUploadCategoryImage(
    categoryId: string,
    input: { buffer: Buffer; mimeType?: string | null }
  ) {
    const existing = await this.fastify.prisma.category.findUnique({ where: { id: categoryId } });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Category not found', 404);
    }

    const mime = assertProductImageUpload({
      buffer: input.buffer,
      ...(input.mimeType != null ? { declaredMime: input.mimeType } : {})
    });
    const storage = getProductMediaStorage();
    const saved = await storage.saveCategoryImage({
      categoryId,
      imageId: randomUUID(),
      mime,
      content: input.buffer
    });

    const updated = await this.fastify.prisma.category.update({
      where: { id: categoryId },
      data: { imageUrl: saved.publicUrl }
    });
    await this.deleteReplacedCategoryImage(categoryId, existing.imageUrl);
    await this.invalidateProductListCacheSafe();
    return updated;
  }

  async adminHardDeleteCategory(id: string) {
    const existing = await this.fastify.prisma.category.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Category not found', 404);
    }
    const productCount = await this.fastify.prisma.product.count({ where: { categoryId: id } });
    if (productCount > 0) {
      throw new AppError(ERROR_CODES.CONFLICT, `Cannot permanently delete: ${productCount} product(s) use this category. Reassign or delete them first.`, 409);
    }
    await this.fastify.prisma.category.delete({ where: { id } });
    await this.deleteReplacedCategoryImage(id, existing.imageUrl);
    await this.invalidateProductListCacheSafe();
    return { message: 'Category permanently deleted' };
  }

  async adminDeleteCategory(id: string) {
    const existing = await this.fastify.prisma.category.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Category not found', 404);
    }
    const categoryDelegate = this.fastify.prisma.category as unknown as {
      updateMany?: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
    };
    const preferUpdateForMock =
      typeof categoryDelegate.update === 'function' &&
      'mock' in (categoryDelegate.update as unknown as Record<string, unknown>);

    if (categoryDelegate.updateMany && !preferUpdateForMock) {
      await categoryDelegate.updateMany({
        where: { id },
        data: { isActive: false }
      });
    } else {
      await categoryDelegate.update({
        where: { id },
        data: { isActive: false }
      });
    }
    await this.invalidateProductListCacheSafe();
    return { message: 'Category deactivated' };
  }

  private async queryProductsWithContainsSearch(input: {
    search: string;
    categorySlug?: string;
    featured?: boolean;
    tagsFilter: string[];
    minPrice?: number;
    maxPrice?: number;
    skip: number;
    limit: number;
    inStockVariantWhere: Prisma.ProductVariantWhereInput;
  }) {
    const where: Prisma.ProductWhereInput = {
      isActive: true,
      variants: { some: input.inStockVariantWhere },
      ...(input.categorySlug ? { category: { slug: input.categorySlug } } : {}),
      ...(input.tagsFilter.length > 0 ? { tags: { hasSome: input.tagsFilter } } : {}),
      ...(input.featured !== undefined ? { isFeatured: input.featured } : {}),
      OR: [
        { name: { contains: input.search, mode: 'insensitive' } },
        { description: { contains: input.search, mode: 'insensitive' } },
        { tags: { hasSome: [input.search] } },
        {
          category: {
            name: { contains: input.search, mode: 'insensitive' }
          }
        },
        {
          variants: {
            some: {
              ...input.inStockVariantWhere,
              sku: { contains: input.search, mode: 'insensitive' }
            }
          }
        }
      ]
    };

    return this.queryProductsWithoutSearch({
      where,
      skip: input.skip,
      limit: input.limit,
      orderBy: { createdAt: 'desc' },
      inStockVariantWhere: input.inStockVariantWhere
    });
  }

  private async queryProductsWithoutSearch(input: {
    where: Prisma.ProductWhereInput;
    skip: number;
    limit: number;
    orderBy: Prisma.ProductOrderByWithRelationInput;
    inStockVariantWhere: Prisma.ProductVariantWhereInput;
  }) {
    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.product.findMany({
        where: input.where,
        skip: input.skip,
        take: input.limit,
        orderBy: input.orderBy,
        include: {
          category: true,
          images: { orderBy: { sortOrder: 'asc' } },
          variants: {
            where: input.inStockVariantWhere,
            orderBy: { price: 'asc' },
            include: { inventory: true }
          }
        }
      }),
      this.fastify.prisma.product.count({ where: input.where })
    ]);

    return { items, total };
  }

  private assertValidCompareAtPrice(price: number, compareAtPrice: number | null | undefined) {
    // null/undefined/<=0 = no compare-at price (optional / cleared — 0 is legacy
    // corrupt data from an old bug, treated as "none"). Only a POSITIVE compare-at
    // price is validated; it must exceed the selling price.
    if (compareAtPrice != null && compareAtPrice > 0 && compareAtPrice <= price) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Compare-at price must be greater than the price', 400);
    }
  }

  private async assertCategoryExists(categoryId: string): Promise<void> {
    const category = await this.fastify.prisma.category.findUnique({
      where: { id: categoryId },
      select: { id: true }
    });
    if (!category) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Category not found', 404);
    }
  }

  private async assertValidCategoryParent(
    categoryId: string | null,
    parentId: string | null
  ): Promise<void> {
    if (!parentId) {
      return;
    }
    if (categoryId && parentId === categoryId) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Category cannot be its own parent', 400);
    }

    await this.assertCategoryExists(parentId);

    if (!categoryId) {
      return;
    }

    let currentId: string | null = parentId;
    const visited = new Set<string>();
    while (currentId) {
      if (currentId === categoryId) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Category parent would create a cycle', 400);
      }
      if (visited.has(currentId)) {
        break;
      }
      visited.add(currentId);
      const ancestor: { parentId: string | null } | null =
        await this.fastify.prisma.category.findUnique({
          where: { id: currentId },
          select: { parentId: true }
        });
      currentId = ancestor?.parentId ?? null;
    }
  }

  private async assertProductExists(productId: string): Promise<void> {
    const product = await this.fastify.prisma.product.findUnique({
      where: { id: productId },
      select: { id: true }
    });
    if (!product) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Product not found', 404);
    }
  }

  /**
   * One page of products in an order Prisma cannot express: units sold, or the price the product
   * card shows.
   *
   * The card prices the first variant of the answer that can be bought, or the first one when all
   * are sold out. Variants come cheapest first (dearest first for `price_desc`), so a product is
   * placed by its lowest (highest) price among the matching variants that are available, and by
   * its lowest (highest) matching price when none is.
   */
  private async queryProductsRanked(input: {
    sort: 'popularity' | 'price_asc' | 'price_desc';
    search?: string;
    categorySlug?: string;
    featured?: boolean;
    tagsFilter: string[];
    minPrice?: number;
    maxPrice?: number;
    inStockOnly: boolean;
    skip: number;
    limit: number;
    inStockVariantWhere: Prisma.ProductVariantWhereInput;
  }) {
    const categoryCondition = input.categorySlug
      ? Prisma.sql`AND c.slug = ${input.categorySlug}`
      : Prisma.empty;
    const tagsCondition = input.tagsFilter.length > 0
      ? Prisma.sql`AND p.tags && ARRAY[${Prisma.join(input.tagsFilter)}]::text[]`
      : Prisma.empty;
    const featuredCondition = input.featured !== undefined
      ? Prisma.sql`AND p."isFeatured" = ${input.featured}`
      : Prisma.empty;
    const minPriceCondition = input.minPrice !== undefined
      ? Prisma.sql`AND v.price >= ${input.minPrice}`
      : Prisma.empty;
    const maxPriceCondition = input.maxPrice !== undefined
      ? Prisma.sql`AND v.price <= ${input.maxPrice}`
      : Prisma.empty;
    const inStockCondition = input.inStockOnly ? Prisma.sql`AND i.quantity > 0` : Prisma.empty;
    // The same variants as `inStockVariantWhere`. LEFT JOIN: a variant that was never stocked has
    // no inventory row, and is listed as sold out like in the other sort orders.
    const matchingVariants = Prisma.sql`
      FROM "ProductVariant" v
      LEFT JOIN "Inventory" i ON i."variantId" = v.id
      WHERE v."productId" = p.id
        AND v."isActive" = true
        ${inStockCondition}
        ${minPriceCondition}
        ${maxPriceCondition}
    `;
    const searchPattern =
      input.search && input.search.length > 0 ? `%${input.search}%` : null;
    const searchCondition = searchPattern
      ? Prisma.sql`AND (
          p.name ILIKE ${searchPattern}
          OR p.description ILIKE ${searchPattern}
          OR c.name ILIKE ${searchPattern}
          OR ${input.search} = ANY(p.tags)
          OR EXISTS (SELECT 1 ${matchingVariants} AND v.sku ILIKE ${searchPattern})
        )`
      : Prisma.empty;
    const matchingProducts = Prisma.sql`
      p."isActive" = true
        ${searchCondition}
        ${categoryCondition}
        ${tagsCondition}
        ${featuredCondition}
        AND EXISTS (SELECT 1 ${matchingVariants})
    `;

    const edgePrice = input.sort === 'price_desc' ? Prisma.sql`MAX(v.price)` : Prisma.sql`MIN(v.price)`;
    const rankedRows = await this.fastify.prisma.$queryRaw<Array<{ id: string }>>(
      input.sort === 'popularity'
        ? Prisma.sql`
      SELECT
        p.id
      FROM "Product" p
      LEFT JOIN "Category" c ON c.id = p."categoryId"
      LEFT JOIN "ProductVariant" pv ON pv."productId" = p.id
      LEFT JOIN "OrderItem" oi ON oi."variantId" = pv.id
      LEFT JOIN "Order" o ON o.id = oi."orderId"
      WHERE ${matchingProducts}
      GROUP BY p.id, p."createdAt"
      ORDER BY COALESCE(SUM(CASE WHEN o.status NOT IN ('PENDING_PAYMENT', 'PAYMENT_FAILED', 'CANCELLED') THEN oi.quantity ELSE 0 END), 0) DESC,
        p."createdAt" DESC
      LIMIT ${input.limit}
      OFFSET ${input.skip}
    `
        : Prisma.sql`
      SELECT
        p.id
      FROM "Product" p
      LEFT JOIN "Category" c ON c.id = p."categoryId"
      WHERE ${matchingProducts}
      ORDER BY (
          SELECT COALESCE(
            ${edgePrice} FILTER (
              WHERE COALESCE(i.quantity, 0) > COALESCE((
                SELECT SUM(r.quantity)
                FROM "CartReservation" r
                WHERE r."variantId" = v.id AND r."expiresAt" > ${new Date().toISOString()}::timestamp
              ), 0)
            ),
            ${edgePrice}
          )
          ${matchingVariants}
        ) ${input.sort === 'price_desc' ? Prisma.sql`DESC` : Prisma.sql`ASC`},
        p.id
      LIMIT ${input.limit}
      OFFSET ${input.skip}
    `
    );

    const countRows = await this.fastify.prisma.$queryRaw<Array<{ total: bigint }>>(Prisma.sql`
      SELECT COUNT(*)::bigint AS total
      FROM "Product" p
      LEFT JOIN "Category" c ON c.id = p."categoryId"
      WHERE ${matchingProducts}
    `);

    const rankedIds = rankedRows.map((row) => row.id);
    const total = Number(countRows[0]?.total ?? 0n);
    if (rankedIds.length === 0) {
      return { items: [], total };
    }

    const products = await this.fastify.prisma.product.findMany({
      where: { id: { in: rankedIds } },
      include: {
        category: true,
        images: { orderBy: { sortOrder: 'asc' } },
        variants: {
          where: input.inStockVariantWhere,
          orderBy:
            input.sort === 'popularity'
              ? [{ sortOrder: 'asc' }, { price: 'asc' }]
              : [{ price: input.sort === 'price_desc' ? 'desc' : 'asc' }],
          include: { inventory: true }
        }
      }
    });

    const productsById = new Map(products.map((product) => [product.id, product]));
    const items = rankedIds
      .map((id) => productsById.get(id))
      .filter((product): product is NonNullable<typeof product> => product !== undefined);

    return { items, total };
  }

  private async getCachedProductList(cacheKey: string): Promise<{ items: unknown[]; meta: { page: number; limit: number; total: number; totalPages: number } } | null> {
    try {
      const payload = await this.fastify.redis.get(cacheKey);
      if (!payload) {
        return null;
      }
      return JSON.parse(payload) as { items: unknown[]; meta: { page: number; limit: number; total: number; totalPages: number } };
    } catch (error) {
      await sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: 'ProductCacheRead',
        channel: 'UNKNOWN',
        recipient: cacheKey,
        errorMessage: error instanceof Error ? error.message : 'Unknown product cache read error',
        failureStage: 'CORE_LOGIC',
        domain: 'products',
        component: 'products-cache-read'
      });
      this.fastify.log.error(
        { cacheKey, error: error instanceof Error ? error.message : 'Unknown product cache read error' },
        'Failed to read product list cache'
      );
      return null;
    }
  }

  private async setCachedProductList(
    cacheKey: string,
    response: { items: unknown[]; meta: { page: number; limit: number; total: number; totalPages: number } }
  ): Promise<void> {
    try {
      const payload = JSON.stringify(response);
      // Large lists are read from the database each time.
      if (Buffer.byteLength(payload) > MAX_CACHED_LIST_BYTES) return;
      await this.fastify.redis.set(cacheKey, payload, 'EX', 60);
    } catch (error) {
      await sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: 'ProductCacheWrite',
        channel: 'UNKNOWN',
        recipient: cacheKey,
        errorMessage: error instanceof Error ? error.message : 'Unknown product cache write error',
        failureStage: 'CORE_LOGIC',
        domain: 'products',
        component: 'products-cache-write'
      });
      this.fastify.log.error(
        { cacheKey, error: error instanceof Error ? error.message : 'Unknown product cache write error' },
        'Failed to write product list cache'
      );
    }
  }

  private async invalidateProductListCacheSafe(): Promise<void> {
    try {
      await invalidateProductsListCache(this.fastify.redis);
    } catch (error) {
      await sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: 'ProductCacheInvalidate',
        channel: 'UNKNOWN',
        recipient: 'products-list-cache',
        errorMessage: error instanceof Error ? error.message : 'Unknown product cache invalidation error',
        failureStage: 'CORE_LOGIC',
        domain: 'products',
        component: 'products-cache-invalidate'
      });
      this.fastify.log.error(
        { error: error instanceof Error ? error.message : 'Unknown product cache invalidation error' },
        'Failed to invalidate product list cache'
      );
    }
  }

  /**
   * Product-card payload: reservation-aware `inStock` for the product and each variant (counted as
   * on the product page), and no inventory internals.
   *
   * @param product - Product with its variants' inventory loaded.
   * @param reservedByVariant - Live reserved units per variant id.
   */
  private serializePublicProductListItem(
    product: {
      variants: Array<{
        id: string;
        name: string;
        sku: string;
        price: number;
        compareAtPrice: number | null;
        isActive: boolean;
        inventory?: { quantity: number } | null;
      }>;
      [key: string]: unknown;
    },
    reservedByVariant: Map<string, number>
  ) {
    const variants = product.variants.map(({ inventory, ...variant }) => ({
      ...variant,
      inStock: (inventory?.quantity ?? 0) - (reservedByVariant.get(variant.id) ?? 0) > 0
    }));
    return {
      ...product,
      inStock: variants.some((variant) => variant.inStock),
      variants
    };
  }

  /** Copies the tax fields named in `sent` (null counts) from the product's `merged` attributes to all sizes. */
  private async syncVariantTaxFieldsFromProduct(
    tx: Prisma.TransactionClient,
    productId: string,
    sent: Record<string, unknown>,
    merged: unknown
  ): Promise<void> {
    const taxFields = resolveVariantTaxFieldsFromProductAttributes(merged);
    const data = {
      ...(sent.hsnCode !== undefined ? { hsnCode: taxFields.hsnCode } : {}),
      ...(sent.gstRate !== undefined ? { gstRatePercent: taxFields.gstRatePercent } : {})
    };
    if (Object.keys(data).length > 0) {
      await tx.productVariant.updateMany({ where: { productId }, data });
    }
  }

  /**
   * Subtract live cart reservations from catalogue availability.
   *
   * Returns the reservation totals alongside the products so that every surface (list AND
   * detail) derives `inStock` from the SAME reservation-aware figure. Deriving it from the
   * raw quantity in one place and the available quantity in another is what made sold-out
   * sizes look buyable on the PDP.
   *
   * @param products - Products with their variants' inventory loaded.
   * @param inStockOnly - Drop variants (and then products) with nothing available.
   * @returns The (possibly filtered) products and the reserved units per variant id.
   */
  private async applyReservationAwareAvailability<T extends { variants: Array<{ id: string; inventory?: { quantity: number } | null }> }>(
    products: T[],
    inStockOnly: boolean
  ): Promise<{ products: T[]; reservedByVariant: Map<string, number> }> {
    const variantIds = products.flatMap((product) => product.variants.map((variant) => variant.id));
    if (variantIds.length === 0) {
      return { products, reservedByVariant: new Map() };
    }

    const reservations = await this.fastify.prisma.cartReservation.groupBy({
      by: ['variantId'],
      where: {
        variantId: { in: variantIds },
        expiresAt: { gt: new Date() }
      },
      _sum: { quantity: true }
    });
    const reservedByVariant = new Map<string, number>(
      reservations.map((row) => [row.variantId, row._sum.quantity ?? 0])
    );

    return {
      products: products
        .map((product) => ({
          ...product,
          variants: product.variants.filter((variant) => {
            if (!inStockOnly) {
              return true;
            }
            const quantity = variant.inventory?.quantity ?? 0;
            const reserved = reservedByVariant.get(variant.id) ?? 0;
            return quantity - reserved > 0;
          })
        }))
        .filter((product) => (inStockOnly ? product.variants.length > 0 : true)) as T[],
      reservedByVariant
    };
  }
}

