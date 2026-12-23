import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ProductsService } from './products.service';

type VariantSeed = {
  id: string;
  quantity: number;
  lowStockThreshold: number;
  reserved?: number;
};

function seedProduct(variants: VariantSeed[]) {
  return {
    id: 'prod_1',
    name: 'Organic Honey',
    slug: 'organic-honey',
    description: 'desc',
    tags: [],
    isFeatured: false,
    isActive: true,
    category: { id: 'cat_1', name: 'Pantry', slug: 'pantry' },
    images: [],
    reviews: [],
    variants: variants.map((variant, index) => ({
      id: variant.id,
      name: `Variant ${index + 1}`,
      sku: `SKU-${variant.id}`,
      price: 5000,
      compareAtPrice: null,
      isActive: true,
      inventory: { quantity: variant.quantity, lowStockThreshold: variant.lowStockThreshold }
    }))
  };
}

function makeCatalogueFastify(variants: VariantSeed[]): FastifyInstance {
  const product = seedProduct(variants);
  return {
    prisma: {
      $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
      storeSettings: { findUnique: vi.fn().mockResolvedValue({ reviewsEnabled: false }) },
      product: {
        findFirst: vi.fn().mockResolvedValue(product),
        findMany: vi.fn().mockResolvedValue([product]),
        count: vi.fn().mockResolvedValue(1)
      },
      review: { groupBy: vi.fn().mockResolvedValue([]) },
      cartReservation: {
        groupBy: vi.fn().mockResolvedValue(
          variants
            .filter((variant) => (variant.reserved ?? 0) > 0)
            .map((variant) => ({ variantId: variant.id, _sum: { quantity: variant.reserved } }))
        )
      },
      outboxMessage: { create: vi.fn() }
    },
    redis: {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue('OK'),
      scan: vi.fn().mockResolvedValue(['0', []]),
      del: vi.fn().mockResolvedValue(0)
    },
    queues: { analytics: { add: vi.fn() } },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance;
}

describe('storefront stock visibility', () => {
  it('reports a fully reserved variant as out of stock on the product DETAIL page', async () => {
    const fastify = makeCatalogueFastify([{ id: 'var_1', quantity: 4, lowStockThreshold: 2, reserved: 4 }]);
    const service = new ProductsService(fastify);

    const detail = await service.getProductBySlug('organic-honey');

    expect(detail.inStock).toBe(false);
    expect(detail.variants[0]).toMatchObject({ inStock: false, lowStock: false, availableQuantity: null });
  });

  it('agrees with the LIST page on inStock for the same reservation state', async () => {
    const seed: VariantSeed[] = [{ id: 'var_1', quantity: 4, lowStockThreshold: 2, reserved: 4 }];
    const detail = await new ProductsService(makeCatalogueFastify(seed)).getProductBySlug('organic-honey');
    const list = await new ProductsService(makeCatalogueFastify(seed)).listProducts({
      page: 1,
      limit: 10,
      inStock: false
    });

    const listItem = list.items[0] as unknown as { inStock: boolean };
    expect(listItem).toMatchObject({ inStock: false });
    expect(detail.inStock).toBe(listItem.inStock);
  });

  it('hides the exact figure above the low-stock threshold and shows it at or below', async () => {
    const fastify = makeCatalogueFastify([
      { id: 'healthy', quantity: 50, lowStockThreshold: 5 },
      { id: 'scarce', quantity: 7, lowStockThreshold: 5, reserved: 4 }
    ]);
    const service = new ProductsService(fastify);

    const detail = await service.getProductBySlug('organic-honey');
    const healthy = detail.variants.find((variant) => variant.id === 'healthy');
    const scarce = detail.variants.find((variant) => variant.id === 'scarce');

    expect(healthy).toMatchObject({ inStock: true, lowStock: false, availableQuantity: null });
    // 7 on hand - 4 reserved = 3 available, at/below the threshold of 5.
    expect(scarce).toMatchObject({ inStock: true, lowStock: true, availableQuantity: 3 });
    expect(detail.inStock).toBe(true);
  });

  it('never leaks raw inventory internals into the storefront response', async () => {
    const fastify = makeCatalogueFastify([{ id: 'var_1', quantity: 9, lowStockThreshold: 2 }]);
    const detail = await new ProductsService(fastify).getProductBySlug('organic-honey');

    expect(detail.variants[0]).not.toHaveProperty('inventory');
    expect(detail.variants[0]).not.toHaveProperty('quantity');
    expect(detail.variants[0]).not.toHaveProperty('lowStockThreshold');
    expect(detail.variants[0]).not.toHaveProperty('lowStockAlerted');
  });
});

describe('admin product detail stock figures', () => {
  it('exposes each variant real quantity and threshold, and null when never stocked', async () => {
    const fastify = {
      prisma: {
        product: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'prod_1',
            variants: [
              { id: 'var_1', sku: 'A', inventory: { quantity: 42, lowStockThreshold: 7 } },
              { id: 'var_2', sku: 'B', inventory: null }
            ]
          })
        }
      },
      log: { error: vi.fn() }
    } as unknown as FastifyInstance;

    const product = await new ProductsService(fastify).adminGetProductById('prod_1');

    expect(product.variants[0]).toMatchObject({ id: 'var_1', inventory: { quantity: 42, lowStockThreshold: 7 } });
    expect(product.variants[1]).toMatchObject({ id: 'var_2', inventory: null });
  });
});

type AdminVariantFakeOptions = {
  inventory: { quantity: number; lowStockThreshold: number; updatedAt: Date } | null;
  casCount?: number;
  quantityAfter?: number;
};

function makeAdminVariantFastify(options: AdminVariantFakeOptions) {
  const variant = {
    id: 'variant_1',
    productId: 'prod_1',
    sku: 'SKU-1',
    name: 'Default',
    price: 5000,
    compareAtPrice: null,
    isActive: true,
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    inventory: options.inventory
  };
  const prisma: Record<string, unknown> = {
    storeSettings: { findUnique: vi.fn().mockResolvedValue({ defaultLowStockThreshold: 5 }) },
    user: { findUnique: vi.fn().mockResolvedValue({ email: 'ops@example.test' }) },
    productVariant: {
      findFirst: vi.fn().mockResolvedValue(variant),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: vi.fn().mockResolvedValue({ id: 'variant_1' })
    },
    inventory: {
      create: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: options.casCount ?? 1 }),
      findUnique: vi.fn().mockResolvedValue({
        quantity: options.quantityAfter ?? 0,
        lowStockThreshold: options.inventory?.lowStockThreshold ?? 5,
        lowStockAlerted: false
      })
    },
    inventoryAdjustment: { findUnique: async () => null, create: vi.fn().mockResolvedValue({}) },
    cartItem: { deleteMany: vi.fn() },
    cartReservation: { deleteMany: vi.fn() },
    $transaction: vi.fn(async (arg: unknown) => (arg as (tx: unknown) => Promise<unknown>)(prisma))
  };
  const fastify = {
    prisma,
    redis: { scan: vi.fn().mockResolvedValue(['0', []]), del: vi.fn().mockResolvedValue(0) },
    queues: { analytics: { add: vi.fn() } },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance;
  return { fastify, prisma };
}

describe('admin product editor stock edits go through the movement ledger', () => {
  it('writes a MANUAL_ADJUST movement attributed to the admin, in the same transaction', async () => {
    const { fastify, prisma } = makeAdminVariantFastify({
      inventory: { quantity: 10, lowStockThreshold: 5, updatedAt: new Date('2026-12-01T00:00:00.000Z') },
      quantityAfter: 25
    });

    await new ProductsService(fastify).adminUpdateProductVariant(
      'prod_1',
      'variant_1',
      { quantity: 25 },
      { adminUserId: 'admin_1' }
    );

    expect(prisma.$transaction as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
    expect((prisma.inventoryAdjustment as { create: ReturnType<typeof vi.fn> }).create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          variantId: 'variant_1',
          type: 'MANUAL_ADJUST',
          delta: 15,
          quantityBefore: 10,
          quantityAfter: 25,
          actorType: 'ADMIN',
          adminUserId: 'admin_1',
          actorLabel: 'ops@example.test'
        })
      })
    );
  });

  it('fails with 409 instead of clobbering a concurrently changed quantity', async () => {
    const { fastify, prisma } = makeAdminVariantFastify({
      inventory: { quantity: 10, lowStockThreshold: 5, updatedAt: new Date('2026-12-01T00:00:00.000Z') },
      casCount: 0
    });

    await expect(
      new ProductsService(fastify).adminUpdateProductVariant(
        'prod_1',
        'variant_1',
        { quantity: 99 },
        { adminUserId: 'admin_1' }
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    expect((prisma.inventoryAdjustment as { create: ReturnType<typeof vi.fn> }).create).not.toHaveBeenCalled();
  });

  it('creates the inventory row and an INITIAL movement when the variant was never stocked', async () => {
    const { fastify, prisma } = makeAdminVariantFastify({ inventory: null });

    await new ProductsService(fastify).adminUpdateProductVariant(
      'prod_1',
      'variant_1',
      { quantity: 12 },
      { adminUserId: 'admin_1' }
    );

    expect((prisma.inventory as { create: ReturnType<typeof vi.fn> }).create).toHaveBeenCalledWith({
      data: { variantId: 'variant_1', quantity: 12, lowStockThreshold: 5 }
    });
    expect((prisma.inventoryAdjustment as { create: ReturnType<typeof vi.fn> }).create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'INITIAL',
          delta: 12,
          quantityBefore: 0,
          quantityAfter: 12,
          idempotencyKey: 'initial:variant_1'
        })
      })
    );
  });

  it('leaves a threshold-only edit out of the ledger (not a stock movement)', async () => {
    const { fastify, prisma } = makeAdminVariantFastify({
      inventory: { quantity: 10, lowStockThreshold: 5, updatedAt: new Date('2026-12-01T00:00:00.000Z') },
      quantityAfter: 10
    });

    await new ProductsService(fastify).adminUpdateProductVariant(
      'prod_1',
      'variant_1',
      { lowStockThreshold: 8 },
      { adminUserId: 'admin_1' }
    );

    expect((prisma.inventory as { updateMany: ReturnType<typeof vi.fn> }).updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lowStockThreshold: 8 }) })
    );
    expect((prisma.inventoryAdjustment as { create: ReturnType<typeof vi.fn> }).create).not.toHaveBeenCalled();
  });
});

describe('CSV import stock writes', () => {
  it('writes an IMPORT movement per row, all under the run batchId, and reports it', async () => {
    const prisma: Record<string, unknown> = {
      storeSettings: { findUnique: vi.fn().mockResolvedValue({ defaultLowStockThreshold: 5 }) },
      user: { findUnique: vi.fn().mockResolvedValue({ email: 'ops@example.test' }) },
      category: { findFirst: vi.fn().mockResolvedValue({ id: 'cat_1' }) },
      product: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: 'prod_1' })
      },
      productVariant: {
        findUnique: vi.fn().mockResolvedValue({ id: 'variant_1', productId: 'prod_1' }),
        update: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn().mockResolvedValue({ count: 1 })
      },
      inventory: {
        // First read: the pre-import value (4). Second: the helper's read-back after the
        // relative +6 has been applied.
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({ quantity: 4 })
          .mockResolvedValue({ quantity: 10, lowStockThreshold: 5, lowStockAlerted: false }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        create: vi.fn()
      },
      inventoryAdjustment: { findUnique: async () => null, create: vi.fn().mockResolvedValue({}) },
      $queryRaw: vi.fn().mockResolvedValue([]),
      $transaction: vi.fn(async (arg: unknown) => (arg as (tx: unknown) => Promise<unknown>)(prisma))
    };
    const fastify = {
      prisma,
      redis: { scan: vi.fn().mockResolvedValue(['0', []]), del: vi.fn().mockResolvedValue(0) },
      log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
    } as unknown as FastifyInstance;

    const csv = [
      'name,slug,description,categoryslug,sku,price,quantity',
      'Honey,honey,Great honey,pantry,SKU-1,5000,10'
    ].join('\n');

    const result = await new ProductsService(fastify).adminImportProductsCsv({ csv }, { adminUserId: 'admin_1' });

    expect(result.errors).toEqual([]);
    expect(result.batchId).toMatch(/^[0-9a-f-]{36}$/);
    expect((prisma.inventoryAdjustment as { create: ReturnType<typeof vi.fn> }).create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          variantId: 'variant_1',
          type: 'IMPORT',
          delta: 6,
          quantityAfter: 10,
          batchId: result.batchId,
          idempotencyKey: `import:${result.batchId}:variant_1`
        })
      })
    );
  });
});
