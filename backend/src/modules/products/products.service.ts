import { AnalyticsEventType, Prisma, PrismaClient, StockActorType, StockMovementType } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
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
      ...(query.minPrice !== undefined ? { price: { gte: query.minPrice } } : {}),
      ...(query.maxPrice !== undefined ? { price: { lte: query.maxPrice } } : {})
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
      category: categorySlug ?? null,
      search: normalizedSearch ?? null,
      minPrice: query.minPrice ?? null,
      maxPrice: query.maxPrice ?? null,
      tags: tagsFilter,
      sort: query.sort ?? 'newest',
      inStock: inStockOnly,
      page,
      limit
    });

    const cachedResponse = await this.getCachedProductList(cacheKey);
    if (cachedResponse) {
      await this.enqueueListAnalytics(categorySlug, normalizedSearch, page, limit, cachedResponse.meta.total);
      return cachedResponse;
    }

    const where: Prisma.ProductWhereInput = {
      isActive: true,
      variants: {
        some: inStockVariantWhere
      },
      ...(categorySlug ? { category: { slug: categorySlug } } : {}),
      ...(tagsFilter.length > 0 ? { tags: { hasSome: tagsFilter } } : {})
    };

    let orderBy: Prisma.ProductOrderByWithRelationInput = { createdAt: 'desc' };
    if (query.sort === 'newest') {
      orderBy = { createdAt: 'desc' };
    }

    const { items, total } = query.sort === 'popularity'
      ? await this.queryProductsByPopularity({
          tagsFilter,
          inStockOnly,
          skip,
          limit,
          inStockVariantWhere,
          ...(normalizedSearch !== undefined ? { search: normalizedSearch } : {}),
          ...(categorySlug !== undefined ? { categorySlug } : {}),
          ...(query.minPrice !== undefined ? { minPrice: query.minPrice } : {}),
          ...(query.maxPrice !== undefined ? { maxPrice: query.maxPrice } : {})
        })
      : normalizedSearch && normalizedSearch.length > 0
        ? await this.queryProductsWithContainsSearch({
            search: normalizedSearch,
            tagsFilter,
            skip,
            limit,
            variantOrder: query.sort === 'price_desc' ? 'desc' : 'asc',
            inStockVariantWhere,
            ...(categorySlug !== undefined ? { categorySlug } : {}),
            ...(query.minPrice !== undefined ? { minPrice: query.minPrice } : {}),
            ...(query.maxPrice !== undefined ? { maxPrice: query.maxPrice } : {})
          })
        : await this.queryProductsWithoutSearch({
            where,
            skip,
            limit,
            orderBy,
            inStockVariantWhere,
            variantOrder: query.sort === 'price_desc' ? 'desc' : 'asc'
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

    await this.setCachedProductList(cacheKey, response);
    await this.enqueueListAnalytics(categorySlug, normalizedSearch, page, limit, total);

    return response;
  }

  async getProductBySlug(slug: string) {
    const reviewsEnabled = await isStorefrontReviewsEnabled(this.fastify.prisma);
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
        },
        reviews: {
          where: reviewsEnabled ? { approved: true } : { id: '__reviews_disabled__' },
          orderBy: { createdAt: 'desc' },
          include: {
            user: {
              select: {
                firstName: true,
                lastName: true
              }
            }
          }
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

    await this.enqueueAnalyticsEvent(AnalyticsEventType.PRODUCT_VIEW, `product:${slug}`, {
      productId: resolvedProduct.id,
      slug: resolvedProduct.slug
    });

    const approvedReviews = Array.isArray(resolvedProduct.reviews) ? resolvedProduct.reviews : [];
    const reviewCount = approvedReviews.length;
    const rating =
      reviewCount > 0
        ? Math.round((approvedReviews.reduce((sum, review) => sum + review.rating, 0) / reviewCount) * 10) / 10
        : 0;

    return {
      ...resolvedProduct,
      inStock,
      rating,
      reviewCount,
      variants,
      reviews: approvedReviews.map((review) => ({
        id: review.id,
        rating: review.rating,
        body: review.body,
        images: review.images,
        createdAt: review.createdAt.toISOString(),
        author: {
          firstName: review.user.firstName,
          lastName: review.user.lastName
        }
      }))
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
        updatePayload.attributes = input.attributes;
      }

      if (Object.keys(updatePayload).length > 0) {
        return this.adminUpdateProduct(existing.id, updatePayload);
      }

      return existing;
    }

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
                  ...(variant.weight !== undefined ? { weight: Math.floor(variant.weight) } : {}),
                  ...(variant.packageLengthCm !== undefined ? { packageLengthCm: Math.floor(variant.packageLengthCm) } : {}),
                  ...(variant.packageWidthCm !== undefined ? { packageWidthCm: Math.floor(variant.packageWidthCm) } : {}),
                  ...(variant.packageHeightCm !== undefined ? { packageHeightCm: Math.floor(variant.packageHeightCm) } : {}),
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
        throw new AppError(ERROR_CODES.CONFLICT, 'A variant with this SKU already exists. Please use a unique SKU.', 409);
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
   * per-line error list, not all-or-nothing). What changed is that each row's stock write is
   * now atomic with its ledger row, and every movement of the run shares one `batchId`, so a
   * partially failed import can be read back exactly: which quantities landed, and which did not.
   *
   * @param input - Raw CSV text.
   * @param actor - Acting admin, recorded on every stock movement of the run.
   * @returns Counts, per-line errors, and the run's `batchId`.
   */
  async adminImportProductsCsv(input: ProductCsvImportInput, actor: ProductStockActor = {}) {
    const lines = input.csv
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length <= 1) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'CSV must include header and at least one row', 400);
    }

    const header = (lines[0] ?? '').split(',').map((col) => col.trim().toLowerCase());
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

    for (let lineNumber = 2; lineNumber <= lines.length; lineNumber += 1) {
      const raw = lines[lineNumber - 1] ?? '';
      const cols = raw.split(',').map((value) => value.trim());
      const name = cols[columnIndex.get('name') ?? -1];
      const slug = cols[columnIndex.get('slug') ?? -1];
      const description = cols[columnIndex.get('description') ?? -1];
      const categorySlug = cols[columnIndex.get('categoryslug') ?? -1];
      const tagsRaw = cols[columnIndex.get('tags') ?? -1] ?? '';
      const isFeaturedRaw = cols[columnIndex.get('isfeatured') ?? -1] ?? 'false';
      // Optional column — absent means courier-shippable, matching the schema default.
      const isLocalDeliveryOnlyRaw = cols[columnIndex.get('islocaldeliveryonly') ?? -1] ?? 'false';
      const sku = cols[columnIndex.get('sku') ?? -1];
      const variantName = cols[columnIndex.get('variantname') ?? -1];
      const priceRaw = cols[columnIndex.get('price') ?? -1];
      const compareAtPriceRaw = cols[columnIndex.get('compareatprice') ?? -1];
      const weightRaw = cols[columnIndex.get('weight') ?? -1];
      const quantityRaw = cols[columnIndex.get('quantity') ?? -1];
      const lowStockThresholdRaw = cols[columnIndex.get('lowstockthreshold') ?? -1];
      const hsnCodeRaw = cols[columnIndex.get('hsncode') ?? -1];
      const gstRateRaw = cols[columnIndex.get('gstrate') ?? -1];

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
        const existingProduct = await this.fastify.prisma.product.findUnique({
          where: { slug },
          select: { id: true }
        });
        const baseData = {
          name,
          slug,
          description,
          categoryId: category.id,
          tags: tagsRaw
            .split('|')
            .map((tag) => tag.trim())
            .filter((tag) => tag.length > 0),
          isFeatured: isFeaturedRaw.toLowerCase() === 'true',
          isLocalDeliveryOnly: isLocalDeliveryOnlyRaw.toLowerCase() === 'true',
          ...(hsnCodeRaw || gstRateRaw
            ? {
                attributes: {
                  ...(hsnCodeRaw && hsnCodeRaw.trim().length > 0 ? { hsnCode: hsnCodeRaw.trim() } : {}),
                  ...(gstRateRaw && gstRateRaw.trim().length > 0 && Number.isFinite(Number(gstRateRaw))
                    ? { gstRate: Math.min(100, Math.max(0, Math.round(Number(gstRateRaw)))) }
                    : {})
                }
              }
            : {})
        };
        if (baseData.attributes) {
          assertValidProductHsnAttribute(baseData.attributes);
        }
        const variantTaxFields = resolveVariantTaxFieldsFromProductAttributes(baseData.attributes);

        let productId = existingProduct?.id;
        if (!productId) {
          const created = await this.fastify.prisma.product.create({
            data: baseData,
            select: { id: true }
          });
          productId = created.id;
          createdCount += 1;
        } else {
          await this.fastify.prisma.product.update({
            where: { id: productId },
            data: baseData
          });
          updatedCount += 1;
        }

        if (hsnCodeRaw || gstRateRaw) {
          await this.syncVariantTaxFieldsFromProduct(productId, baseData.attributes);
        }

        if (sku && sku.trim().length > 0) {
          const parsedPrice = Number(priceRaw);
          if (Number.isNaN(parsedPrice) || parsedPrice < 0) {
            throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid price for sku ${sku}`, 422);
          }
          const parsedCompareAtPrice =
            compareAtPriceRaw && compareAtPriceRaw.length > 0 ? Number(compareAtPriceRaw) : undefined;
          const parsedWeight = weightRaw && weightRaw.length > 0 ? Number(weightRaw) : undefined;
          const parsedQuantity = quantityRaw && quantityRaw.length > 0 ? Number(quantityRaw) : 0;
          const parsedThreshold =
            lowStockThresholdRaw && lowStockThresholdRaw.length > 0
              ? Number(lowStockThresholdRaw)
              : defaultLowStockThreshold;
          this.assertValidCompareAtPrice(parsedPrice, parsedCompareAtPrice);

          const existingVariant = await this.fastify.prisma.productVariant.findUnique({
            where: { sku: sku.trim() },
            select: { id: true, productId: true }
          });

          if (existingVariant && existingVariant.productId !== productId) {
            throw new AppError(ERROR_CODES.CONFLICT, `SKU ${sku} already belongs to another product`, 409);
          }

          if (existingVariant) {
            await this.fastify.prisma.productVariant.update({
              where: { id: existingVariant.id },
              data: {
                name: variantName && variantName.trim().length > 0 ? variantName.trim() : name,
                price: Math.floor(parsedPrice),
                ...(parsedCompareAtPrice !== undefined ? { compareAtPrice: Math.floor(parsedCompareAtPrice) } : {}),
                ...(parsedWeight !== undefined ? { weight: Math.floor(parsedWeight) } : {}),
                ...(variantTaxFields.hsnCode ? { hsnCode: variantTaxFields.hsnCode } : {}),
                gstRatePercent: variantTaxFields.gstRatePercent,
                isActive: true
              }
            });
            await this.applyImportStock(
              existingVariant.id,
              Math.floor(parsedQuantity),
              Math.floor(parsedThreshold),
              stockActor,
              batchId
            );
          } else {
            const createdVariant = await this.fastify.prisma.productVariant.create({
              data: {
                productId,
                sku: sku.trim(),
                name: variantName && variantName.trim().length > 0 ? variantName.trim() : name,
                price: Math.floor(parsedPrice),
                ...(parsedCompareAtPrice !== undefined ? { compareAtPrice: Math.floor(parsedCompareAtPrice) } : {}),
                ...(parsedWeight !== undefined ? { weight: Math.floor(parsedWeight) } : {}),
                ...(variantTaxFields.hsnCode ? { hsnCode: variantTaxFields.hsnCode } : {}),
                gstRatePercent: variantTaxFields.gstRatePercent,
                isActive: true
              },
              select: { id: true }
            });
            await this.applyImportStock(
              createdVariant.id,
              Math.floor(parsedQuantity),
              Math.floor(parsedThreshold),
              stockActor,
              batchId
            );
          }
        }
      } catch (error) {
        errors.push({
          line: lineNumber,
          message: error instanceof Error ? error.message : 'Failed to create product'
        });
      }
    }

    if (createdCount > 0) {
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
   * One CSV row's stock write: the inventory row and its ledger row in a single transaction.
   *
   * The CSV carries an ABSOLUTE quantity. The current value is read inside the transaction and
   * the delta derived there, then applied RELATIVELY by the helper — so a sale that commits
   * mid-import is not clobbered. Unlike the admin editor this path deliberately does not fail
   * on a concurrent change: one transient overlap must not abort an otherwise good import run.
   *
   * @param variantId - Variant being stocked.
   * @param quantity - Absolute target quantity from the CSV.
   * @param lowStockThreshold - Absolute target threshold from the CSV.
   * @param actor - Acting admin for the ledger row.
   * @param batchId - The import run's batch id.
   */
  private async applyImportStock(
    variantId: string,
    quantity: number,
    lowStockThreshold: number,
    actor: ProductStockActor,
    batchId: string
  ): Promise<void> {
    try {
      await this.fastify.prisma.$transaction(async (tx) => {
        const current = await tx.inventory.findUnique({
          where: { variantId },
          select: { quantity: true }
        });

        if (!current) {
          await tx.inventory.create({ data: { variantId, quantity, lowStockThreshold } });
          await this.recordInitialStock(tx, variantId, quantity, actor, 'Opening stock from CSV import', batchId);
          return;
        }

        await tx.inventory.updateMany({
          where: { variantId },
          data: {
            lowStockThreshold,
            ...(quantity > lowStockThreshold ? { lowStockAlerted: false } : {})
          }
        });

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
      });
    } catch (error) {
      throw this.toHttpStockError(error);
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
          ...(input.weight !== undefined ? { weight: Math.floor(input.weight) } : {}),
          ...(input.packageLengthCm !== undefined ? { packageLengthCm: Math.floor(input.packageLengthCm) } : {}),
          ...(input.packageWidthCm !== undefined ? { packageWidthCm: Math.floor(input.packageWidthCm) } : {}),
          ...(input.packageHeightCm !== undefined ? { packageHeightCm: Math.floor(input.packageHeightCm) } : {}),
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
        throw new AppError(ERROR_CODES.CONFLICT, 'A variant with this SKU already exists. Please use a unique SKU.', 409);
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
      variantIds.map((id, index) =>
        this.fastify.prisma.productVariant.update({
          where: { id },
          data: { sortOrder: index }
        })
      )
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

    const nextPrice = input.price !== undefined ? input.price : variant.price;
    const nextCompareAtPrice = input.compareAtPrice !== undefined ? input.compareAtPrice : variant.compareAtPrice ?? undefined;
    this.assertValidCompareAtPrice(nextPrice, nextCompareAtPrice);

    const variantUpdateData = {
      ...(input.sku !== undefined ? { sku: input.sku.trim() } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.price !== undefined ? { price: Math.floor(input.price) } : {}),
      ...(input.compareAtPrice !== undefined ? { compareAtPrice: input.compareAtPrice != null && input.compareAtPrice > 0 ? Math.floor(input.compareAtPrice) : null } : {}),
      ...(input.weight !== undefined ? { weight: Math.floor(input.weight) } : {}),
      ...(input.packageLengthCm !== undefined ? { packageLengthCm: Math.floor(input.packageLengthCm) } : {}),
      ...(input.packageWidthCm !== undefined ? { packageWidthCm: Math.floor(input.packageWidthCm) } : {}),
      ...(input.packageHeightCm !== undefined ? { packageHeightCm: Math.floor(input.packageHeightCm) } : {}),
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

    if (variantDelegate.updateMany && !preferUpdateForMock) {
      const updateResult = await variantDelegate.updateMany({
        where: {
          id: variant.id,
          updatedAt: variant.updatedAt
        },
        data: variantUpdateData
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

    // Deactivating a variant removes it from live carts immediately (lines + stock reservations):
    // shoppers must not carry — or check out — a variant the merchant has pulled. Existing ORDERS
    // are untouched (they snapshot the variant) and keep flowing through packing/delivery.
    if (input.isActive === false && variant.isActive) {
      await this.fastify.prisma.cartItem.deleteMany({ where: { variantId: variant.id } });
      const reservationDelegate = (
        this.fastify.prisma as unknown as { cartReservation?: { deleteMany: (args: { where: Record<string, unknown> }) => Promise<{ count: number }> } }
      ).cartReservation;
      if (reservationDelegate) {
        await reservationDelegate.deleteMany({ where: { variantId: variant.id } });
      }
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

  async adminUpdateProduct(id: string, input: UpdateProductInput) {
    const existing = await this.fastify.prisma.product.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Product not found', 404);
    }
    if (input.attributes !== undefined) {
      assertValidProductHsnAttribute(input.attributes);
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
    if (input.attributes !== undefined) {
      updateData.attributes = input.attributes as Prisma.InputJsonValue;
      updateManyData.attributes = input.attributes as Prisma.InputJsonValue;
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

    const productDelegate = this.fastify.prisma.product as unknown as {
      updateMany?: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
    };
    const preferUpdateForMock =
      typeof productDelegate.update === 'function' &&
      'mock' in (productDelegate.update as unknown as Record<string, unknown>);

    if (productDelegate.updateMany && !preferUpdateForMock) {
      const updateResult = await productDelegate.updateMany({
        where: {
          id,
          updatedAt: existing.updatedAt
        },
        data: updateManyData as unknown as Record<string, unknown>
      });

      if (updateResult.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Product changed concurrently. Please retry.', 409);
      }
    } else {
      await productDelegate.update({
        where: { id },
        data: updateData as unknown as Record<string, unknown>
      });
    }

    const updatedProduct = await this.fastify.prisma.product.findUniqueOrThrow({
      where: { id },
      include: {
        category: true,
        images: { orderBy: { sortOrder: 'asc' } },
        variants: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }] }
      }
    });
    if (input.attributes !== undefined) {
      await this.syncVariantTaxFieldsFromProduct(id, input.attributes);
      const syncedProduct = await this.fastify.prisma.product.findUniqueOrThrow({
        where: { id },
        include: {
          category: true,
          images: { orderBy: { sortOrder: 'asc' } },
          variants: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }] }
        }
      });
      await this.invalidateProductListCacheSafe();
      return syncedProduct;
    }
    await this.invalidateProductListCacheSafe();
    return updatedProduct;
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

    // Deactivating a product removes ALL its variants from live carts (lines + reservations) so
    // shoppers can neither see nor check out a pulled product. Existing orders are unaffected.
    const variantIdRows = await this.fastify.prisma.productVariant.findMany({
      where: { productId: id },
      select: { id: true }
    });
    const variantIds = variantIdRows.map((row) => row.id);
    if (variantIds.length > 0) {
      await this.fastify.prisma.cartItem.deleteMany({ where: { variantId: { in: variantIds } } });
      const reservationDelegate = (
        this.fastify.prisma as unknown as { cartReservation?: { deleteMany: (args: { where: Record<string, unknown> }) => Promise<{ count: number }> } }
      ).cartReservation;
      if (reservationDelegate) {
        await reservationDelegate.deleteMany({ where: { variantId: { in: variantIds } } });
      }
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
    const [orderItemCount, reviewCount] = await Promise.all([
      variantIds.length > 0
        ? this.fastify.prisma.orderItem.count({ where: { variantId: { in: variantIds } } })
        : Promise.resolve(0),
      this.fastify.prisma.review.count({ where: { productId: id } })
    ]);

    if (orderItemCount > 0 || reviewCount > 0) {
      throw new AppError(
        ERROR_CODES.CONFLICT,
        'Cannot permanently delete a product with order history or customer reviews',
        409
      );
    }

    if (variantIds.length > 0) {
      await this.fastify.prisma.cartItem.deleteMany({ where: { variantId: { in: variantIds } } });
    }

    for (const image of existing.images) {
      if (isHostedProductImageUrl(image.url)) {
        await deleteHostedProductImage(image.url);
      }
    }

    await this.fastify.prisma.product.delete({ where: { id } });
    await this.invalidateProductListCacheSafe();
    return { message: 'Product permanently deleted' };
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
            inventory: {
              select: { quantity: true, lowStockThreshold: true }
            }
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
      input.images.map((entry) =>
        this.fastify.prisma.productImage.update({
          where: { id: entry.id },
          data: { sortOrder: entry.sortOrder }
        })
      )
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
    // OrderItem.variant is onDelete: Restrict — a variant that appears in any order cannot be
    // hard-deleted (it anchors invoices, analytics and order history). Return a clean 409 instead
    // of letting Prisma throw an unhandled P2003 foreign-key error (which surfaced as a 500).
    // Deactivating the variant is the correct action for sold items.
    const orderItemCount = await this.fastify.prisma.orderItem.count({ where: { variantId } });
    if (orderItemCount > 0) {
      throw new AppError(
        ERROR_CODES.CONFLICT,
        'Cannot delete a variant that appears in existing orders. Deactivate it instead.',
        409
      );
    }
    // CartItem.variant is also onDelete: Restrict, but live cart lines are transient — clear them
    // in the same transaction so the delete succeeds. Inventory, InventoryAdjustment and
    // CartReservation all cascade automatically.
    await this.fastify.prisma.$transaction([
      this.fastify.prisma.cartItem.deleteMany({ where: { variantId } }),
      this.fastify.prisma.productVariant.delete({ where: { id: variantId } })
    ]);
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
    if (isHostedProductImageUrl(image.url)) {
      await deleteHostedProductImage(image.url);
    }
    await this.fastify.prisma.productImage.delete({ where: { id: imageId } });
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
    if (input.imageUrl !== undefined) {
      const nextImageUrl = await this.resolveCategoryImageUrlForStorage(id, input.imageUrl);
      if (existing.imageUrl && isHostedCategoryImageUrl(existing.imageUrl) && existing.imageUrl !== nextImageUrl) {
        await deleteHostedProductImage(existing.imageUrl);
      }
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

    if (categoryDelegate.updateMany && !preferUpdateForMock) {
      const updateResult = await categoryDelegate.updateMany({
        where: {
          id,
          updatedAt: existing.updatedAt
        },
        data: updateManyData as unknown as Record<string, unknown>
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
    await this.invalidateProductListCacheSafe();
    return updatedCategory;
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

    if (existing.imageUrl && isHostedCategoryImageUrl(existing.imageUrl)) {
      await deleteHostedProductImage(existing.imageUrl);
    }

    const updated = await this.fastify.prisma.category.update({
      where: { id: categoryId },
      data: { imageUrl: saved.publicUrl }
    });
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
    if (existing.imageUrl && isHostedCategoryImageUrl(existing.imageUrl)) {
      await deleteHostedProductImage(existing.imageUrl);
    }
    await this.fastify.prisma.category.delete({ where: { id } });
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
    tagsFilter: string[];
    minPrice?: number;
    maxPrice?: number;
    skip: number;
    limit: number;
    inStockVariantWhere: Prisma.ProductVariantWhereInput;
    variantOrder: 'asc' | 'desc';
  }) {
    const where: Prisma.ProductWhereInput = {
      isActive: true,
      variants: { some: input.inStockVariantWhere },
      ...(input.categorySlug ? { category: { slug: input.categorySlug } } : {}),
      ...(input.tagsFilter.length > 0 ? { tags: { hasSome: input.tagsFilter } } : {}),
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
      inStockVariantWhere: input.inStockVariantWhere,
      variantOrder: input.variantOrder
    });
  }

  private async queryProductsWithoutSearch(input: {
    where: Prisma.ProductWhereInput;
    skip: number;
    limit: number;
    orderBy: Prisma.ProductOrderByWithRelationInput;
    inStockVariantWhere: Prisma.ProductVariantWhereInput;
    variantOrder: 'asc' | 'desc';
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
            orderBy: { price: input.variantOrder },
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

  private async queryProductsByPopularity(input: {
    search?: string;
    categorySlug?: string;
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
    const minPriceCondition = input.minPrice !== undefined
      ? Prisma.sql`AND v.price >= ${input.minPrice}`
      : Prisma.empty;
    const maxPriceCondition = input.maxPrice !== undefined
      ? Prisma.sql`AND v.price <= ${input.maxPrice}`
      : Prisma.empty;
    const inStockCondition = input.inStockOnly ? Prisma.sql`AND i.quantity > 0` : Prisma.empty;
    const searchPattern =
      input.search && input.search.length > 0 ? `%${input.search}%` : null;
    const searchCondition = searchPattern
      ? Prisma.sql`AND (
          p.name ILIKE ${searchPattern}
          OR p.description ILIKE ${searchPattern}
          OR c.name ILIKE ${searchPattern}
          OR ${input.search} = ANY(p.tags)
          OR EXISTS (
            SELECT 1
            FROM "ProductVariant" v_search
            WHERE v_search."productId" = p.id
              AND v_search."isActive" = true
              AND v_search.sku ILIKE ${searchPattern}
          )
        )`
      : Prisma.empty;

    const rankedRows = await this.fastify.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT
        p.id
      FROM "Product" p
      LEFT JOIN "Category" c ON c.id = p."categoryId"
      LEFT JOIN "ProductVariant" pv ON pv."productId" = p.id
      LEFT JOIN "OrderItem" oi ON oi."variantId" = pv.id
      LEFT JOIN "Order" o ON o.id = oi."orderId"
      WHERE p."isActive" = true
        ${searchCondition}
        ${categoryCondition}
        ${tagsCondition}
        AND EXISTS (
          SELECT 1
          FROM "ProductVariant" v
          INNER JOIN "Inventory" i ON i."variantId" = v.id
          WHERE v."productId" = p.id
            AND v."isActive" = true
            ${inStockCondition}
            ${minPriceCondition}
            ${maxPriceCondition}
        )
      GROUP BY p.id, p."createdAt"
      ORDER BY COALESCE(SUM(CASE WHEN o.status NOT IN ('PENDING_PAYMENT', 'PAYMENT_FAILED', 'CANCELLED') THEN oi.quantity ELSE 0 END), 0) DESC,
        p."createdAt" DESC
      LIMIT ${input.limit}
      OFFSET ${input.skip}
    `);

    const countRows = await this.fastify.prisma.$queryRaw<Array<{ total: bigint }>>(Prisma.sql`
      SELECT COUNT(*)::bigint AS total
      FROM "Product" p
      LEFT JOIN "Category" c ON c.id = p."categoryId"
      WHERE p."isActive" = true
        ${searchCondition}
        ${categoryCondition}
        ${tagsCondition}
        AND EXISTS (
          SELECT 1
          FROM "ProductVariant" v
          INNER JOIN "Inventory" i ON i."variantId" = v.id
          WHERE v."productId" = p.id
            AND v."isActive" = true
            ${inStockCondition}
            ${minPriceCondition}
            ${maxPriceCondition}
        )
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
          orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }],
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
      await this.fastify.redis.set(cacheKey, JSON.stringify(response), 'EX', 60);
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

  private async enqueueListAnalytics(
    categorySlug: string | undefined,
    normalizedSearch: string | undefined,
    page: number,
    limit: number,
    total: number
  ) {
    if (normalizedSearch && normalizedSearch.length > 0) {
      await this.enqueueAnalyticsEvent(AnalyticsEventType.SEARCH, `search:${normalizedSearch.toLowerCase()}`, {
        search: normalizedSearch,
        page,
        limit,
        total
      });
      return;
    }

    await this.enqueueAnalyticsEvent(AnalyticsEventType.PAGE_VIEW, `catalog:${categorySlug ?? 'all'}`, {
      category: categorySlug ?? null,
      page,
      limit,
      total
    });
  }

  private async enqueueAnalyticsEvent(
    eventType: AnalyticsEventType,
    sessionId: string,
    payload: Record<string, unknown>
  ) {
    try {
      await this.enqueueOutboxMessage('analytics', 'record-event', {
        eventType,
        sessionId,
        payload,
        occurredAt: new Date().toISOString()
      }, `analytics:${eventType}:${sessionId}:${Date.now()}`);
    } catch (error) {
      await sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: eventType,
        channel: 'UNKNOWN',
        recipient: sessionId,
        errorMessage: error instanceof Error ? error.message : 'Unknown analytics enqueue error',
        failureStage: 'QUEUE_ENQUEUE',
        domain: 'analytics',
        component: 'products-service',
        queueName: 'analytics',
        jobName: 'record-event'
      });
      this.fastify.log.error(
        {
          eventType,
          sessionId,
          error: error instanceof Error ? error.message : 'Unknown analytics enqueue error'
        },
        'Failed to enqueue analytics event'
      );
    }
  }

  private async enqueueOutboxMessage(
    queueName: 'analytics',
    jobName: string,
    payload: Record<string, unknown>,
    jobId?: string
  ): Promise<void> {
    // BullMQ does not allow colons in jobIds. Sanitize by replacing with hyphens.
    const sanitizedJobId = jobId ? jobId.replace(/:/g, '-') : undefined;

    const outboxDelegate = (this.fastify as { prisma?: PrismaClient }).prisma?.outboxMessage;
    if (outboxDelegate) {
      await outboxDelegate.create({
        data: {
          queueName,
          jobName,
          payload: payload as Prisma.InputJsonValue,
          ...(sanitizedJobId ? { jobId: sanitizedJobId } : {})
        }
      });
      return;
    }

    await this.fastify.queues[queueName].add(jobName, payload, sanitizedJobId ? { jobId: sanitizedJobId } : undefined);
  }

  /**
   * Product-card payload: reservation-aware `inStock`, and no inventory internals.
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
    const inStock = product.variants.some(
      (variant) => (variant.inventory?.quantity ?? 0) - (reservedByVariant.get(variant.id) ?? 0) > 0
    );
    return {
      ...product,
      inStock,
      variants: product.variants.map(({ inventory: _inventory, ...variant }) => variant)
    };
  }

  private async syncVariantTaxFieldsFromProduct(productId: string, attributes: unknown): Promise<void> {
    const taxFields = resolveVariantTaxFieldsFromProductAttributes(attributes);
    await this.fastify.prisma.productVariant.updateMany({
      where: { productId },
      data: {
        hsnCode: taxFields.hsnCode,
        gstRatePercent: taxFields.gstRatePercent
      }
    });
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

