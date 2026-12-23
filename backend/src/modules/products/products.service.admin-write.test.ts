import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { resetProductMediaStorageCache } from '@modules/media/product-media-provider';
import { ProductsService } from './products.service';

function makeBaseFastify(overrides: Record<string, unknown> = {}): FastifyInstance {
  const prisma: Record<string, unknown> = {
      product: {
        findUnique: vi.fn().mockResolvedValue(null),
        findUniqueOrThrow: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue(null),
        update: vi.fn().mockResolvedValue(null)
      },
      productVariant: {
        updateMany: vi.fn(),
        findMany: vi.fn().mockResolvedValue([])
      },
      cartItem: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 })
      },
      cartReservation: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        count: vi.fn().mockResolvedValue(0)
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
      category: {
        findUnique: vi.fn().mockResolvedValue({ id: 'cat_1' }),
        count: vi.fn().mockResolvedValue(0)
      },
      productImage: {
        count: vi.fn().mockResolvedValue(0)
      },
      storeSettings: {
        findUnique: vi.fn().mockResolvedValue({ defaultLowStockThreshold: 5 })
      },
      inventory: {
        upsert: vi.fn(),
        create: vi.fn(),
        findUnique: vi.fn().mockResolvedValue(null),
        updateMany: vi.fn().mockResolvedValue({ count: 1 })
      },
      inventoryAdjustment: { findUnique: async () => null, create: vi.fn() },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      // Callback form (stock writes run inside a transaction) and array form.
      $transaction: vi.fn(async (arg: unknown) =>
        typeof arg === 'function' ? (arg as (tx: unknown) => Promise<unknown>)(prisma) : [[], 0]
      )
  };

  return {
    prisma,
    redis: {
      del: vi.fn(),
      keys: vi.fn().mockResolvedValue([])
    },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    ...overrides
  } as unknown as FastifyInstance;
}

// ── adminCreateProduct ────────────────────────────────────────────────────────

describe('ProductsService adminCreateProduct', () => {
  it('throws 400 for duplicate image sort orders', async () => {
    const fastify = makeBaseFastify();
    const service = new ProductsService(fastify);

    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(null);

    await expect(
      service.adminCreateProduct({
        name: 'T-Shirt',
        slug: 'tshirt',
        description: 'desc',
        categoryId: 'cat_1',
        images: [
          { url: 'https://img.test/1.jpg', altText: 'alt', sortOrder: 1 },
          { url: 'https://img.test/2.jpg', altText: 'alt', sortOrder: 1 }
        ]
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('throws 404 when category does not exist', async () => {
    const fastify = makeBaseFastify();
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(null);

    const service = new ProductsService(fastify);

    await expect(
      service.adminCreateProduct({
        name: 'T-Shirt',
        slug: 'tshirt',
        description: 'desc',
        categoryId: 'nonexistent'
      })
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('answers 409 and changes nothing when an active product has the slug (ORD-3)', async () => {
    const existingProduct = {
      id: 'prod_1',
      slug: 'tshirt',
      name: 'T-Shirt',
      description: 'desc',
      categoryId: 'cat_1',
      tags: [],
      isFeatured: false,
      isActive: true,
      metaTitle: null,
      metaDescription: null,
      category: { id: 'cat_1' },
      images: [],
      variants: []
    };
    const fastify = makeBaseFastify();
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi
      .fn()
      .mockImplementation(({ where }: { where: { id?: string; slug?: string } }) => {
        if ('slug' in where) return Promise.resolve(existingProduct);
        return Promise.resolve(null);
      });
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue({ id: 'cat_1' });

    const service = new ProductsService(fastify);
    await expect(
      service.adminCreateProduct({
        name: 'Another shirt',
        slug: 'tshirt',
        description: 'other',
        categoryId: 'cat_1',
        variants: [{ sku: 'NEW', name: 'Default', price: 100 }]
      })
    ).rejects.toMatchObject({ statusCode: 409, message: 'A product with this slug already exists' });

    expect((fastify.prisma.product as unknown as { create: ReturnType<typeof vi.fn> }).create).not.toHaveBeenCalled();
    expect((fastify.prisma.product as unknown as { update: ReturnType<typeof vi.fn> }).update).not.toHaveBeenCalled();
  });

  it('reactivates an existing inactive product when slug matches instead of creating duplicate', async () => {
    const existingProduct = {
      id: 'prod_1',
      slug: 'tshirt',
      name: 'T-Shirt',
      description: 'desc',
      categoryId: 'cat_1',
      tags: [],
      isFeatured: false,
      isActive: false,
      metaTitle: null,
      metaDescription: null,
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      category: { id: 'cat_1' },
      images: [],
      variants: []
    };
    const updated = {
      ...existingProduct,
      isActive: true,
      category: { id: 'cat_1', name: 'Apparel', slug: 'apparel' },
      images: [],
      variants: []
    };
    const fastify = makeBaseFastify();
    const updateFn = vi.fn().mockResolvedValue(updated);
    const findUnique = vi.fn().mockImplementation(({ where }: { where: { id?: string; slug?: string } }) => {
      if ('slug' in where) return Promise.resolve(existingProduct);
      if (where.id === 'prod_1') return Promise.resolve(existingProduct);
      return Promise.resolve(null);
    });
    const findUniqueOrThrow = vi.fn().mockResolvedValue(updated);
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = findUnique;
    (fastify.prisma.product as unknown as { update: ReturnType<typeof vi.fn> }).update = updateFn;
    (fastify.prisma.product as unknown as { findUniqueOrThrow: ReturnType<typeof vi.fn> }).findUniqueOrThrow = findUniqueOrThrow;
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue({ id: 'cat_1' });

    const service = new ProductsService(fastify);
    const result = await service.adminCreateProduct({
      name: 'T-Shirt',
      slug: 'tshirt',
      description: 'desc',
      categoryId: 'cat_1',
      isActive: true
    });

    expect(result).toMatchObject({ id: 'prod_1', isActive: true });
    expect(updateFn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'prod_1' },
        data: expect.objectContaining({ isActive: true })
      })
    );
    expect((fastify.prisma.product as unknown as { create: ReturnType<typeof vi.fn> }).create).not.toHaveBeenCalled();
  });

  it.each([
    ['a size', { variants: [{ sku: 'TSHIRT-NEW', name: '1kg', price: 55000, quantity: 20 }] }],
    ['a photo', { images: [{ url: 'https://img.test/1.jpg', altText: 'alt', sortOrder: 0 }] }]
  ])('refuses to restore an inactive product when %s is sent with it, and changes nothing (PX-1)', async (_what, extra) => {
    const fastify = makeBaseFastify();
    const product = fastify.prisma.product as unknown as Record<string, ReturnType<typeof vi.fn>>;
    product.findUnique = vi.fn().mockResolvedValue({
      id: 'prod_1',
      slug: 'tshirt',
      name: 'T-Shirt',
      description: 'desc',
      categoryId: 'cat_1',
      tags: [],
      isActive: false,
      images: [],
      variants: []
    });

    await expect(
      new ProductsService(fastify).adminCreateProduct({
        name: 'Another shirt',
        slug: 'tshirt',
        description: 'other',
        categoryId: 'cat_1',
        isActive: true,
        ...extra
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      message:
        'A deactivated or draft product already uses this address. Open it to change or restore it, or choose another address.'
    });
    expect(product.update).not.toHaveBeenCalled();
    expect(product.create).not.toHaveBeenCalled();
  });

  it('updates the attributes of a deactivated product when it is created again by slug', async () => {
    const existingProduct = {
      id: 'prod_1',
      slug: 'tshirt',
      name: 'T-Shirt',
      description: 'desc',
      categoryId: 'cat_1',
      tags: [],
      attributes: {},
      isFeatured: false,
      isActive: false,
      metaTitle: null,
      metaDescription: null,
      category: { id: 'cat_1' },
      images: [],
      variants: []
    };
    const updated = {
      ...existingProduct,
      attributes: { hsnCode: '0910', gstRate: 5 },
      category: { id: 'cat_1', name: 'Apparel', slug: 'apparel' },
      images: [],
      variants: []
    };
    const fastify = makeBaseFastify();
    const updateFn = vi.fn().mockResolvedValue(updated);
    const variantUpdateManyFn = vi.fn().mockResolvedValue({ count: 1 });
    const findUnique = vi.fn().mockImplementation(({ where }: { where: { id?: string; slug?: string } }) => {
      if ('slug' in where) return Promise.resolve(existingProduct);
      if (where.id === 'prod_1') return Promise.resolve(existingProduct);
      return Promise.resolve(null);
    });
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = findUnique;
    (fastify.prisma.product as unknown as { update: ReturnType<typeof vi.fn> }).update = updateFn;
    (fastify.prisma.product as unknown as { findUniqueOrThrow: ReturnType<typeof vi.fn> }).findUniqueOrThrow = vi
      .fn()
      .mockResolvedValue(updated);
    (fastify.prisma.productVariant as unknown as { updateMany: ReturnType<typeof vi.fn> }).updateMany = variantUpdateManyFn;
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue({ id: 'cat_1' });

    const service = new ProductsService(fastify);
    await service.adminCreateProduct({
      name: 'T-Shirt',
      slug: 'tshirt',
      description: 'desc',
      categoryId: 'cat_1',
      attributes: { hsnCode: '0910', gstRate: 5 }
    });

    expect(updateFn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'prod_1' },
        data: expect.objectContaining({
          attributes: { hsnCode: '0910', gstRate: 5 }
        })
      })
    );
    expect(variantUpdateManyFn).toHaveBeenCalledWith({
      where: { productId: 'prod_1' },
      data: { hsnCode: '0910', gstRatePercent: 5 }
    });
  });

  it('creates a new product and invalidates cache', async () => {
    const created = { id: 'prod_new', slug: 'new-product', name: 'New', category: {}, images: [], variants: [] };
    const fastify = makeBaseFastify();
    const findUnique = vi.fn().mockResolvedValue(null);
    const createFn = vi.fn().mockResolvedValue(created);
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> }).findUnique = findUnique;
    (fastify.prisma.product as unknown as { create: ReturnType<typeof vi.fn> }).create = createFn;
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue({ id: 'cat_1' });

    const service = new ProductsService(fastify);
    const result = await service.adminCreateProduct({
      name: 'New',
      slug: 'new-product',
      description: 'desc',
      categoryId: 'cat_1'
    });

    expect(result).toMatchObject({ id: 'prod_new' });
    expect(createFn).toHaveBeenCalledOnce();
  });
});

// ── adminUpdateProduct ────────────────────────────────────────────────────────

describe('ProductsService adminUpdateProduct', () => {
  it('throws 404 when product does not exist', async () => {
    const fastify = makeBaseFastify();
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(null);

    const service = new ProductsService(fastify);
    await expect(service.adminUpdateProduct('nonexistent', { name: 'Updated' })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('throws 404 when new categoryId does not exist', async () => {
    const existing = { id: 'prod_1', updatedAt: new Date() };
    const fastify = makeBaseFastify();
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(existing);
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(null);

    const service = new ProductsService(fastify);
    await expect(service.adminUpdateProduct('prod_1', { categoryId: 'nonexistent' })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('updates name and returns refreshed product', async () => {
    const existing = { id: 'prod_1', updatedAt: new Date() };
    const updated = { id: 'prod_1', name: 'Updated', category: {}, images: [], variants: [] };
    const fastify = makeBaseFastify();
    const updateFn = vi.fn().mockResolvedValue(updated);
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(existing);
    (fastify.prisma.product as unknown as { update: ReturnType<typeof vi.fn> }).update = updateFn;
    (fastify.prisma.product as unknown as { findUniqueOrThrow: ReturnType<typeof vi.fn> }).findUniqueOrThrow = vi.fn().mockResolvedValue(updated);

    const service = new ProductsService(fastify);
    const result = await service.adminUpdateProduct('prod_1', { name: 'Updated' });

    expect(result).toMatchObject({ id: 'prod_1', name: 'Updated' });
    expect(updateFn).toHaveBeenCalledOnce();
  });

  it('uses scalar categoryId with updateMany for optimistic concurrency', async () => {
    const existing = { id: 'prod_1', updatedAt: new Date('2026-01-01T00:00:00.000Z') };
    const updated = {
      id: 'prod_1',
      name: 'Updated',
      category: { id: 'cat_2' },
      images: [],
      variants: []
    };
    const fastify = makeBaseFastify();
    const updateManyFn = vi.fn().mockResolvedValue({ count: 1 });
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi
      .fn()
      .mockResolvedValue(existing);
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi
      .fn()
      .mockResolvedValue({ id: 'cat_2' });
    (fastify.prisma.product as unknown as { updateMany: ReturnType<typeof vi.fn> }).updateMany = updateManyFn;
    (fastify.prisma.product as unknown as { update: unknown }).update = async () => updated;
    (fastify.prisma.product as unknown as { findUniqueOrThrow: ReturnType<typeof vi.fn> }).findUniqueOrThrow = vi
      .fn()
      .mockResolvedValue(updated);

    const service = new ProductsService(fastify);
    const result = await service.adminUpdateProduct('prod_1', {
      name: 'Updated',
      categoryId: 'cat_2'
    });

    expect(result).toMatchObject({ id: 'prod_1', name: 'Updated' });
    expect(updateManyFn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'prod_1', updatedAt: existing.updatedAt },
        data: expect.objectContaining({ name: 'Updated', categoryId: 'cat_2' })
      })
    );
    expect(updateManyFn.mock.calls[0]?.[0]?.data).not.toHaveProperty('category');
  });

  it('syncs variant hsnCode and gstRatePercent when product attributes change', async () => {
    const existing = { id: 'prod_1', updatedAt: new Date('2026-01-01T00:00:00.000Z') };
    const updated = { id: 'prod_1', category: {}, images: [], variants: [] };
    const fastify = makeBaseFastify();
    const updateManyFn = vi.fn().mockResolvedValue({ count: 1 });
    const variantUpdateManyFn = vi.fn().mockResolvedValue({ count: 1 });
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi
      .fn()
      .mockResolvedValue(existing);
    (fastify.prisma.product as unknown as { updateMany: ReturnType<typeof vi.fn> }).updateMany = updateManyFn;
    (fastify.prisma.product as unknown as { findUniqueOrThrow: ReturnType<typeof vi.fn> }).findUniqueOrThrow = vi
      .fn()
      .mockResolvedValue(updated);
    (fastify.prisma.productVariant as unknown as { updateMany: ReturnType<typeof vi.fn> }).updateMany = variantUpdateManyFn;

    const service = new ProductsService(fastify);
    await service.adminUpdateProduct('prod_1', {
      attributes: { hsnCode: '0910', gstRate: 5 }
    });

    expect(variantUpdateManyFn).toHaveBeenCalledWith({
      where: { productId: 'prod_1' },
      data: { hsnCode: '0910', gstRatePercent: 5 }
    });
  });

  it('returns inactive variants and their stock figures after an update (ADM-12)', async () => {
    const updated = {
      id: 'prod_1',
      category: {},
      images: [],
      variants: [{ id: 'v2', isActive: false, inventory: { quantity: 3, lowStockThreshold: 5 } }]
    };
    const fastify = makeBaseFastify();
    const readBack = vi.fn().mockResolvedValue(updated);
    Object.assign(fastify.prisma.product, {
      findUnique: vi.fn().mockResolvedValue({ id: 'prod_1', updatedAt: new Date() }),
      findUniqueOrThrow: readBack
    });

    const service = new ProductsService(fastify);
    expect(await service.adminUpdateProduct('prod_1', { name: 'Updated' })).toEqual(updated);

    const variants = (readBack.mock.calls[0]?.[0] as { include: { variants: Record<string, unknown> } }).include.variants;
    expect(variants).not.toHaveProperty('where');
    expect(variants.include).toEqual({ inventory: { select: { quantity: true, lowStockThreshold: true } } });
  });

  it('throws 400 when product attributes contain invalid HSN', async () => {
    const existing = { id: 'prod_1', updatedAt: new Date() };
    const fastify = makeBaseFastify();
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(existing);

    const service = new ProductsService(fastify);
    await expect(
      service.adminUpdateProduct('prod_1', {
        attributes: { hsnCode: 'NA' }
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

// ── adminDeleteProduct ────────────────────────────────────────────────────────

describe('ProductsService adminDeleteProduct', () => {
  it('throws 404 when product does not exist', async () => {
    const fastify = makeBaseFastify();
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(null);

    const service = new ProductsService(fastify);
    await expect(service.adminDeleteProduct('nonexistent')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('deactivates product and returns success message', async () => {
    const existing = { id: 'prod_1', isActive: true };
    const fastify = makeBaseFastify();
    const updateFn = vi.fn().mockResolvedValue({ id: 'prod_1', isActive: false });
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(existing);
    (fastify.prisma.product as unknown as { update: ReturnType<typeof vi.fn> }).update = updateFn;

    const service = new ProductsService(fastify);
    const result = await service.adminDeleteProduct('prod_1');

    expect(result).toMatchObject({ message: 'Product deactivated' });
    expect(updateFn).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'prod_1' }, data: { isActive: false } }));
  });

  it('returns success when product is already inactive (idempotent delete)', async () => {
    const existing = { id: 'prod_1', isActive: false };
    const fastify = makeBaseFastify();
    const updateFn = vi.fn().mockResolvedValue({ id: 'prod_1', isActive: false });
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(existing);
    (fastify.prisma.product as unknown as { update: ReturnType<typeof vi.fn> }).update = updateFn;

    const service = new ProductsService(fastify);
    const result = await service.adminDeleteProduct('prod_1');

    expect(result).toMatchObject({ message: 'Product deactivated' });
  });

  it('purges the cart lines of all variants on deactivation and leaves their stock holds to lapse', async () => {
    const existing = { id: 'prod_1', isActive: true };
    const fastify = makeBaseFastify();
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(existing);
    (fastify.prisma.product as unknown as { update: ReturnType<typeof vi.fn> }).update = vi.fn().mockResolvedValue({ id: 'prod_1', isActive: false });
    (fastify.prisma.productVariant as unknown as { findMany: ReturnType<typeof vi.fn> }).findMany =
      vi.fn().mockResolvedValue([{ id: 'v1' }, { id: 'v2' }]);

    const service = new ProductsService(fastify);
    await service.adminDeleteProduct('prod_1');

    // The product must disappear from live carts. A hold may belong to a payment that is open now,
    // and is what stops the product from being deleted meanwhile (STK2-3).
    expect((fastify.prisma as unknown as { cartItem: { deleteMany: ReturnType<typeof vi.fn> } }).cartItem.deleteMany)
      .toHaveBeenCalledWith({ where: { variantId: { in: ['v1', 'v2'] } } });
    expect((fastify.prisma as unknown as { cartReservation: { deleteMany: ReturnType<typeof vi.fn> } }).cartReservation.deleteMany)
      .not.toHaveBeenCalled();
  });
});

// ── adminUpdateProductVariant deactivation ───────────────────────────────────

describe('ProductsService adminUpdateProductVariant deactivation', () => {
  it('purges the cart lines of a deactivated variant and leaves its stock holds to lapse', async () => {
    const fastify = makeBaseFastify();
    const variant = { id: 'v1', productId: 'prod_1', isActive: true, price: 1000, compareAtPrice: null, updatedAt: new Date(), inventory: null };
    (fastify.prisma.productVariant as unknown as { findFirst: ReturnType<typeof vi.fn> }).findFirst = vi.fn().mockResolvedValue(variant);
    (fastify.prisma.productVariant as unknown as { update: ReturnType<typeof vi.fn> }).update = vi.fn().mockResolvedValue({ ...variant, isActive: false });
    (fastify.prisma.productVariant as unknown as { findUniqueOrThrow: ReturnType<typeof vi.fn> }).findUniqueOrThrow = vi.fn().mockResolvedValue({ ...variant, isActive: false });

    const service = new ProductsService(fastify);
    await service.adminUpdateProductVariant('prod_1', 'v1', { isActive: false });

    expect((fastify.prisma as unknown as { cartItem: { deleteMany: ReturnType<typeof vi.fn> } }).cartItem.deleteMany)
      .toHaveBeenCalledWith({ where: { variantId: 'v1' } });
    expect((fastify.prisma as unknown as { cartReservation: { deleteMany: ReturnType<typeof vi.fn> } }).cartReservation.deleteMany)
      .not.toHaveBeenCalled();
  });

  it('stores null when weight and box sizes are cleared (ADM-1, ADM-2)', async () => {
    const fastify = makeBaseFastify();
    const variant = { id: 'v1', productId: 'prod_1', isActive: true, price: 1000, compareAtPrice: null, updatedAt: new Date(), inventory: null };
    const updateFn = vi.fn().mockResolvedValue(variant);
    Object.assign(fastify.prisma.productVariant, {
      findFirst: vi.fn().mockResolvedValue(variant),
      update: updateFn,
      findUniqueOrThrow: vi.fn().mockResolvedValue(variant)
    });

    const cleared = { weight: null, packageLengthCm: null, packageWidthCm: null, packageHeightCm: null };
    await new ProductsService(fastify).adminUpdateProductVariant('prod_1', 'v1', cleared);

    expect(updateFn).toHaveBeenCalledWith({ where: { id: 'v1' }, data: cleared });
  });

  it('does NOT purge cart lines on a regular (non-deactivating) update', async () => {
    const fastify = makeBaseFastify();
    const variant = { id: 'v1', productId: 'prod_1', isActive: true, price: 1000, compareAtPrice: null, updatedAt: new Date(), inventory: null };
    (fastify.prisma.productVariant as unknown as { findFirst: ReturnType<typeof vi.fn> }).findFirst = vi.fn().mockResolvedValue(variant);
    (fastify.prisma.productVariant as unknown as { update: ReturnType<typeof vi.fn> }).update = vi.fn().mockResolvedValue(variant);
    (fastify.prisma.productVariant as unknown as { findUniqueOrThrow: ReturnType<typeof vi.fn> }).findUniqueOrThrow = vi.fn().mockResolvedValue(variant);

    const service = new ProductsService(fastify);
    await service.adminUpdateProductVariant('prod_1', 'v1', { price: 1500 });

    expect((fastify.prisma as unknown as { cartItem: { deleteMany: ReturnType<typeof vi.fn> } }).cartItem.deleteMany)
      .not.toHaveBeenCalled();
  });
});

describe('ProductsService adminUpdateCategory image', () => {
  it('keeps the old image file when the edit is refused, and removes it once the edit is stored (JADM-9)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'category-image-'));
    vi.stubEnv('MEDIA_STORAGE_ROOT', root);
    vi.stubEnv('CLIENT_ID', 'client');
    vi.stubEnv('MEDIA_STORAGE_PROVIDER', 'local');
    resetProductMediaStorageCache();
    try {
      const file = path.join(root, 'client', 'categories', 'cat_1', 'a.webp');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, 'image');

      const fastify = makeBaseFastify();
      const imageUrl = '/api/v1/media/categories/cat_1/a.webp';
      const updateMany = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }))
        .mockResolvedValue({ count: 1 });
      Object.assign(fastify.prisma.category, {
        findUnique: vi.fn().mockResolvedValue({ id: 'cat_1', slug: 'old', imageUrl, updatedAt: new Date() }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({ id: 'cat_1', slug: 'taken', imageUrl: null }),
        update: undefined,
        updateMany
      });
      const service = new ProductsService(fastify);

      const edit = () => service.adminUpdateCategory('cat_1', { slug: 'taken', imageUrl: null });
      await expect(edit()).rejects.toMatchObject({ statusCode: 409 });
      expect(existsSync(file)).toBe(true);
      await edit();
      expect(existsSync(file)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      resetProductMediaStorageCache();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ProductsService category image storage', () => {
  const oldImage = '/api/v1/media/categories/cat_1/old.webp';
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );

  /** One category row that writes change, and a real local storage folder holding its image. */
  async function withCategory(
    run: (ctx: {
      service: ProductsService;
      row: { current: Record<string, unknown> | null };
      category: Record<string, ReturnType<typeof vi.fn>>;
      file: string;
      fastify: FastifyInstance;
    }) => Promise<void>
  ): Promise<void> {
    const root = mkdtempSync(path.join(tmpdir(), 'category-image-'));
    vi.stubEnv('MEDIA_STORAGE_ROOT', root);
    vi.stubEnv('CLIENT_ID', 'client');
    vi.stubEnv('MEDIA_STORAGE_PROVIDER', 'local');
    resetProductMediaStorageCache();
    try {
      const file = path.join(root, 'client', 'categories', 'cat_1', 'old.webp');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, 'image');
      const row: { current: Record<string, unknown> | null } = {
        current: { id: 'cat_1', slug: 'pantry', name: 'Pantry', imageUrl: oldImage, updatedAt: new Date() }
      };
      const write = async ({ data }: { data: Record<string, unknown> }) => {
        row.current = { ...row.current, ...data };
        return { ...row.current, count: 1 };
      };
      const fastify = makeBaseFastify();
      const category = fastify.prisma.category as unknown as Record<string, ReturnType<typeof vi.fn>>;
      Object.assign(category, {
        findUnique: vi.fn(async () => row.current && { ...row.current }),
        findUniqueOrThrow: vi.fn(async () => ({ ...row.current })),
        update: vi.fn(write),
        delete: vi.fn(async () => {
          row.current = null;
        })
      });
      (fastify.prisma.product as unknown as Record<string, unknown>).count = vi.fn().mockResolvedValue(0);
      (fastify.redis as unknown as Record<string, unknown>).scan = vi.fn().mockResolvedValue(['0', ['products:list:x']]);
      await run({ service: new ProductsService(fastify), row, category, file, fastify });
    } finally {
      vi.unstubAllEnvs();
      resetProductMediaStorageCache();
      rmSync(root, { recursive: true, force: true });
    }
  }

  const changes: Array<[string, 'update' | 'delete', (service: ProductsService) => Promise<unknown>]> = [
    ['upload', 'update', (service) => service.adminUploadCategoryImage('cat_1', { buffer: png, mimeType: 'image/png' })],
    ['permanent delete', 'delete', (service) => service.adminHardDeleteCategory('cat_1')],
    ['edit', 'update', (service) => service.adminUpdateCategory('cat_1', { imageUrl: null })]
  ];

  it.each(changes)('%s keeps the old file while the row still points to it (PX-7)', async (_name, method, change) => {
    await withCategory(async ({ service, category, file }) => {
      category[method]!.mockRejectedValueOnce(new Error('write failed'));
      await expect(change(service)).rejects.toThrow('write failed');
      expect(existsSync(file)).toBe(true);
      await change(service);
      expect(existsSync(file)).toBe(false);
    });
  });

  it.each(changes)('%s succeeds and refreshes the lists when the old file cannot be removed (PX-7)', async (_name, _method, change) => {
    await withCategory(async ({ service, row, file, fastify }) => {
      // A folder in its place makes the real storage refuse the removal.
      rmSync(file);
      mkdirSync(path.join(file, 'x'), { recursive: true });
      await change(service);
      expect(row.current?.imageUrl).not.toBe(oldImage);
      expect(fastify.log.error).toHaveBeenCalledWith(
        expect.objectContaining({ categoryId: 'cat_1', url: oldImage }),
        expect.any(String)
      );
      expect(fastify.redis.del).toHaveBeenCalledWith('products:list:x');
    });
  });

  it('saves other fields of a category whose stored image is a local path on an R2 store (PX-2)', async () => {
    await withCategory(async ({ service, row, file }) => {
      vi.stubEnv('MEDIA_STORAGE_PROVIDER', 'r2');
      await service.adminUpdateCategory('cat_1', { name: 'New name', slug: 'pantry', imageUrl: oldImage });
      expect(row.current).toMatchObject({ name: 'New name', imageUrl: oldImage });
      expect(existsSync(file)).toBe(true);
      await expect(
        service.adminUpdateCategory('cat_1', { imageUrl: '/api/v1/media/categories/cat_1/other.webp' })
      ).rejects.toMatchObject({ statusCode: 400 });
    });
  });
});

// ── adminCreateCategory ───────────────────────────────────────────────────────

describe('ProductsService adminCreateCategory', () => {
  it('creates a new category when slug does not exist', async () => {
    const created = { id: 'cat_new', name: 'Shoes', slug: 'shoes', isActive: true, parentId: null, imageUrl: null, createdAt: new Date(), updatedAt: new Date() };
    const fastify = makeBaseFastify();
    const createFn = vi.fn().mockResolvedValue(created);
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(null);
    (fastify.prisma.category as unknown as { create: ReturnType<typeof vi.fn> }).create = createFn;

    const service = new ProductsService(fastify);
    const result = await service.adminCreateCategory({ name: 'Shoes', slug: 'shoes' });

    expect(result).toMatchObject({ id: 'cat_new', name: 'Shoes' });
    expect(createFn).toHaveBeenCalledOnce();
  });

  it('reactivates an existing category when slug already exists', async () => {
    const existing = { id: 'cat_1', name: 'Shoes', slug: 'shoes', isActive: false, parentId: null, imageUrl: null, updatedAt: new Date() };
    const updated = { id: 'cat_1', name: 'Shoes', slug: 'shoes', isActive: true };
    const fastify = makeBaseFastify();
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(existing);
    const updateFn = vi.fn().mockResolvedValue(updated);
    const findUniqueOrThrowFn = vi.fn().mockResolvedValue(updated);
    (fastify.prisma.category as unknown as { update: ReturnType<typeof vi.fn> }).update = updateFn;
    (fastify.prisma.category as unknown as { findUniqueOrThrow: ReturnType<typeof vi.fn> }).findUniqueOrThrow = findUniqueOrThrowFn;

    const service = new ProductsService(fastify);
    const result = await service.adminCreateCategory({ name: 'Shoes', slug: 'shoes', isActive: true });

    expect(result).toMatchObject({ id: 'cat_1', isActive: true });
  });

  it('answers 409 and changes nothing when an active category has the slug (ADM-19)', async () => {
    const existing = { id: 'cat_1', name: 'Sarees', slug: 'sarees', isActive: true, parentId: 'women', imageUrl: null, updatedAt: new Date() };
    const fastify = makeBaseFastify();
    const createFn = vi.fn();
    const updateFn = vi.fn();
    Object.assign(fastify.prisma.category, { findUnique: vi.fn().mockResolvedValue(existing), create: createFn, update: updateFn });

    const service = new ProductsService(fastify);
    await expect(
      service.adminCreateCategory({ name: 'sarees', slug: 'sarees', isActive: false })
    ).rejects.toMatchObject({ statusCode: 409, message: 'A category with this slug already exists' });

    expect(createFn).not.toHaveBeenCalled();
    expect(updateFn).not.toHaveBeenCalled();
  });
});

// ── adminUpdateCategory ───────────────────────────────────────────────────────

describe('ProductsService adminUpdateCategory', () => {
  it('throws 404 when category does not exist', async () => {
    const fastify = makeBaseFastify();
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(null);

    const service = new ProductsService(fastify);
    await expect(service.adminUpdateCategory('nonexistent', { name: 'Updated' })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('updates category name and returns refreshed category', async () => {
    const existing = { id: 'cat_1', updatedAt: new Date() };
    const updated = { id: 'cat_1', name: 'Updated' };
    const fastify = makeBaseFastify();
    const updateFn = vi.fn().mockResolvedValue(updated);
    const findUniqueOrThrowFn = vi.fn().mockResolvedValue(updated);
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(existing);
    (fastify.prisma.category as unknown as { update: ReturnType<typeof vi.fn> }).update = updateFn;
    (fastify.prisma.category as unknown as { findUniqueOrThrow: ReturnType<typeof vi.fn> }).findUniqueOrThrow = findUniqueOrThrowFn;

    const service = new ProductsService(fastify);
    const result = await service.adminUpdateCategory('cat_1', { name: 'Updated' });

    expect(result).toMatchObject({ id: 'cat_1', name: 'Updated' });
    expect(updateFn).toHaveBeenCalledOnce();
  });

  it('rejects setting category as its own parent', async () => {
    const existing = { id: 'cat_1', updatedAt: new Date() };
    const fastify = makeBaseFastify();
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi
      .fn()
      .mockResolvedValue(existing);

    const service = new ProductsService(fastify);
    await expect(service.adminUpdateCategory('cat_1', { parentId: 'cat_1' })).rejects.toMatchObject({
      statusCode: 400
    });
  });

  it('rejects invalid parent category id', async () => {
    const existing = { id: 'cat_1', updatedAt: new Date() };
    const fastify = makeBaseFastify();
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi
      .fn()
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(null);

    const service = new ProductsService(fastify);
    await expect(service.adminUpdateCategory('cat_1', { parentId: 'missing' })).rejects.toMatchObject({
      statusCode: 404
    });
  });
});

// ── adminDeleteCategory ───────────────────────────────────────────────────────

describe('ProductsService adminDeleteCategory', () => {
  it('throws 404 when category does not exist', async () => {
    const fastify = makeBaseFastify();
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(null);

    const service = new ProductsService(fastify);
    await expect(service.adminDeleteCategory('nonexistent')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('deactivates category and returns message', async () => {
    const existing = { id: 'cat_1', isActive: true };
    const fastify = makeBaseFastify();
    const updateFn = vi.fn().mockResolvedValue({ id: 'cat_1', isActive: false });
    (fastify.prisma.category as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue(existing);
    (fastify.prisma.category as unknown as { update: ReturnType<typeof vi.fn> }).update = updateFn;

    const service = new ProductsService(fastify);
    const result = await service.adminDeleteCategory('cat_1');

    expect(result).toMatchObject({ message: 'Category deactivated' });
    expect(updateFn).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'cat_1' }, data: { isActive: false } }));
  });
});

// ── adminImportProductsCsv ────────────────────────────────────────────────────

describe('ProductsService adminImportProductsCsv', () => {
  it('throws 400 when CSV has only header and no data rows', async () => {
    const fastify = makeBaseFastify();
    const service = new ProductsService(fastify);

    await expect(
      service.adminImportProductsCsv({ csv: 'name,slug,description,categoryslug' })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('throws 400 when CSV is missing required columns', async () => {
    const fastify = makeBaseFastify();
    const service = new ProductsService(fastify);

    await expect(
      service.adminImportProductsCsv({ csv: 'name,slug\nShoes,shoes' })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('adminHardDeleteProduct permanently deletes a product', async () => {
    const fastify = makeBaseFastify();
    const findUnique = vi.fn().mockResolvedValue({
      id: 'prod_1',
      images: [{ url: 'https://img.test/1.jpg' }],
      variants: [{ id: 'var_1' }]
    });
    const deleteFn = vi.fn().mockResolvedValue({ id: 'prod_1' });
    const deleteMany = vi.fn().mockResolvedValue({ count: 0 });
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = findUnique;
    (fastify.prisma.product as unknown as { delete: ReturnType<typeof vi.fn> }).delete = deleteFn;
    (fastify.prisma as unknown as {
      orderItem: { count: ReturnType<typeof vi.fn> };
      review: { count: ReturnType<typeof vi.fn> };
      cartItem: { deleteMany: ReturnType<typeof vi.fn> };
    }).orderItem = { count: vi.fn().mockResolvedValue(0) };
    (fastify.prisma as unknown as {
      orderItem: { count: ReturnType<typeof vi.fn> };
      review: { count: ReturnType<typeof vi.fn> };
      cartItem: { deleteMany: ReturnType<typeof vi.fn> };
    }).review = { count: vi.fn().mockResolvedValue(0) };
    (fastify.prisma as unknown as {
      orderItem: { count: ReturnType<typeof vi.fn> };
      review: { count: ReturnType<typeof vi.fn> };
      cartItem: { deleteMany: ReturnType<typeof vi.fn> };
    }).cartItem = { deleteMany };

    const service = new ProductsService(fastify);
    const result = await service.adminHardDeleteProduct('prod_1');

    expect(deleteMany).toHaveBeenCalledWith({ where: { variantId: { in: ['var_1'] } } });
    expect(deleteFn).toHaveBeenCalledWith({ where: { id: 'prod_1' } });
    expect(result.message).toBe('Product permanently deleted');
  });

  it('adminHardDeleteProduct removes the image files only once the row is gone (STK2-3)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'product-delete-'));
    vi.stubEnv('MEDIA_STORAGE_ROOT', root);
    vi.stubEnv('CLIENT_ID', 'client');
    vi.stubEnv('MEDIA_STORAGE_PROVIDER', 'local');
    resetProductMediaStorageCache();
    try {
      const file = path.join(root, 'client', 'products', 'prod_1', 'a.webp');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, 'image');

      const fastify = makeBaseFastify();
      const deleteRow = vi.fn().mockRejectedValueOnce(new Error('foreign key')).mockResolvedValue({ id: 'prod_1' });
      Object.assign(fastify.prisma.product, {
        findUnique: vi.fn().mockResolvedValue({
          id: 'prod_1',
          images: [{ url: '/api/v1/media/products/prod_1/a.webp' }],
          variants: []
        }),
        delete: deleteRow
      });
      Object.assign(fastify.prisma, {
        orderItem: { count: vi.fn().mockResolvedValue(0) },
        review: { count: vi.fn().mockResolvedValue(0) }
      });
      const service = new ProductsService(fastify);

      await expect(service.adminHardDeleteProduct('prod_1')).rejects.toThrow('foreign key');
      expect(existsSync(file)).toBe(true);
      await service.adminHardDeleteProduct('prod_1');
      expect(existsSync(file)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      resetProductMediaStorageCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('adminHardDeleteProduct throws 409 when product has order history', async () => {
    const fastify = makeBaseFastify();
    const findUnique = vi.fn().mockResolvedValue({
      id: 'prod_1',
      images: [],
      variants: [{ id: 'var_1' }]
    });
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = findUnique;
    (fastify.prisma as unknown as {
      orderItem: { count: ReturnType<typeof vi.fn> };
      review: { count: ReturnType<typeof vi.fn> };
    }).orderItem = { count: vi.fn().mockResolvedValue(2) };
    (fastify.prisma as unknown as {
      orderItem: { count: ReturnType<typeof vi.fn> };
      review: { count: ReturnType<typeof vi.fn> };
    }).review = { count: vi.fn().mockResolvedValue(0) };

    const service = new ProductsService(fastify);
    await expect(service.adminHardDeleteProduct('prod_1')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('adminHardDeleteProduct throws 404 when product not found', async () => {
    const fastify = makeBaseFastify();
    const findUnique = vi.fn().mockResolvedValue(null);
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = findUnique;

    const service = new ProductsService(fastify);
    await expect(service.adminHardDeleteProduct('nonexistent')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('processes a valid CSV row and returns created count', async () => {
    const fastify = makeBaseFastify();
    const findFirstCategory = vi.fn().mockResolvedValue({ id: 'cat_1' });
    const findUniqueProduct = vi.fn().mockResolvedValue(null);
    const createProduct = vi.fn().mockResolvedValue({ id: 'prod_1' });
    (fastify.prisma.category as unknown as { findFirst: ReturnType<typeof vi.fn> }).findFirst = findFirstCategory;
    (fastify.prisma.product as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = findUniqueProduct;
    (fastify.prisma.product as unknown as { create: ReturnType<typeof vi.fn> }).create = createProduct;

    const service = new ProductsService(fastify);
    const csv = 'name,slug,description,categoryslug\nShoes,shoes,Great shoes,footwear';
    const result = await service.adminImportProductsCsv({ csv });

    expect(result.createdCount).toBe(1);
    expect(result.updatedCount).toBe(0);
  });
});
