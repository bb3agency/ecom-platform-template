import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ProductsService } from './products.service';

describe('ProductsService variant management', () => {
  it('creates product variant with inventory default threshold', async () => {
    const prisma: Record<string, unknown> = {
      storeSettings: {
        findUnique: vi.fn().mockResolvedValue({
          defaultLowStockThreshold: 8
        })
      },
      product: {
        findUnique: vi.fn().mockResolvedValue({ id: 'prod_1' })
      },
      productVariant: {
        findFirst: vi.fn().mockResolvedValue(null), // no existing variants → sortOrder 0
        create: vi.fn().mockResolvedValue({ id: 'variant_1', sku: 'SKU-1' })
      },
      inventoryAdjustment: { findUnique: async () => null, create: vi.fn() },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (arg: unknown) => (arg as (tx: unknown) => Promise<unknown>)(prisma))
    };
    const fastify = {
      prisma,
      redis: {
        scan: vi.fn().mockResolvedValue(['0', []]),
        del: vi.fn().mockResolvedValue(0)
      },
      queues: {
        analytics: {
          add: vi.fn()
        }
      },
      log: {
        error: vi.fn()
      }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    const created = await service.adminCreateProductVariant('prod_1', {
      sku: 'SKU-1',
      name: 'Variant 1',
      price: 1000
    });

    expect(created.id).toBe('variant_1');
    // The opening balance is explained by an INITIAL ledger row written in the same transaction.
    expect((prisma.inventoryAdjustment as { create: ReturnType<typeof vi.fn> }).create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          variantId: 'variant_1',
          type: 'INITIAL',
          quantityBefore: 0,
          idempotencyKey: 'initial:variant_1'
        })
      })
    );
    expect(fastify.prisma.productVariant.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          inventory: {
            create: expect.objectContaining({
              lowStockThreshold: 8
            })
          }
        })
      })
    );
  });

  it('rejects compareAtPrice less than or equal to price', async () => {
    const fastify = {
      prisma: {
        storeSettings: {
          findUnique: vi.fn().mockResolvedValue({
            defaultLowStockThreshold: 5
          })
        },
        product: {
          findUnique: vi.fn().mockResolvedValue({ id: 'prod_1' })
        },
        productVariant: {
          create: vi.fn()
        }
      },
      redis: {
        scan: vi.fn().mockResolvedValue(['0', []]),
        del: vi.fn().mockResolvedValue(0)
      },
      queues: {
        analytics: {
          add: vi.fn()
        }
      },
      log: {
        error: vi.fn()
      }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    await expect(
      service.adminCreateProductVariant('prod_1', {
        sku: 'SKU-1',
        name: 'Variant 1',
        price: 1000,
        compareAtPrice: 1000
      })
    ).rejects.toMatchObject({
      statusCode: 400
    });
  });

  it('updates variant box dimensions (packageLengthCm, packageWidthCm, packageHeightCm)', async () => {
    const existingVariant = {
      id: 'variant_1',
      productId: 'prod_1',
      sku: 'SKU-1',
      name: 'Default',
      price: 5000,
      compareAtPrice: null,
      weight: 500,
      packageLengthCm: null,
      packageWidthCm: null,
      packageHeightCm: null,
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      inventory: { quantity: 10, lowStockThreshold: 5 }
    };
    const updatedVariant = {
      ...existingVariant,
      packageLengthCm: 20,
      packageWidthCm: 15,
      packageHeightCm: 10
    };
    const updateManyFn = vi.fn().mockResolvedValue({ count: 1 });

    const fastify = {
      prisma: {
        storeSettings: {
          findUnique: vi.fn().mockResolvedValue({ defaultLowStockThreshold: 5 })
        },
        productVariant: {
          findFirst: vi.fn().mockResolvedValue(existingVariant),
          updateMany: updateManyFn,
          findUniqueOrThrow: vi.fn().mockResolvedValue(updatedVariant)
        }
      },
      redis: {
        scan: vi.fn().mockResolvedValue(['0', []]),
        del: vi.fn().mockResolvedValue(0)
      },
      queues: { analytics: { add: vi.fn() } },
      log: { error: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    const result = await service.adminUpdateProductVariant('prod_1', 'variant_1', {
      packageLengthCm: 20,
      packageWidthCm: 15,
      packageHeightCm: 10
    });

    expect(result).toEqual(updatedVariant);
    expect(updateManyFn).toHaveBeenCalledWith({
      where: { id: 'variant_1', updatedAt: existingVariant.updatedAt },
      data: {
        packageLengthCm: 20,
        packageWidthCm: 15,
        packageHeightCm: 10
      }
    });
  });

  it('persists the keepUpright packing flag on variant update', async () => {
    const existingVariant = {
      id: 'variant_1',
      productId: 'prod_1',
      sku: 'SKU-1',
      name: 'Default',
      price: 5000,
      compareAtPrice: null,
      weight: 500,
      packageLengthCm: 10,
      packageWidthCm: 10,
      packageHeightCm: 30,
      keepUpright: false,
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      inventory: { quantity: 10, lowStockThreshold: 5 }
    };
    const updatedVariant = { ...existingVariant, keepUpright: true };
    const updateManyFn = vi.fn().mockResolvedValue({ count: 1 });

    const fastify = {
      prisma: {
        storeSettings: {
          findUnique: vi.fn().mockResolvedValue({ defaultLowStockThreshold: 5 })
        },
        productVariant: {
          findFirst: vi.fn().mockResolvedValue(existingVariant),
          updateMany: updateManyFn,
          findUniqueOrThrow: vi.fn().mockResolvedValue(updatedVariant)
        }
      },
      redis: {
        scan: vi.fn().mockResolvedValue(['0', []]),
        del: vi.fn().mockResolvedValue(0)
      },
      queues: { analytics: { add: vi.fn() } },
      log: { error: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    const result = await service.adminUpdateProductVariant('prod_1', 'variant_1', {
      keepUpright: true
    });

    expect(result).toEqual(updatedVariant);
    expect(updateManyFn).toHaveBeenCalledWith({
      where: { id: 'variant_1', updatedAt: existingVariant.updatedAt },
      data: { keepUpright: true }
    });
  });

  it('updates primary variant price and compareAtPrice without touching sku or name', async () => {
    const existingVariant = {
      id: 'variant_1',
      productId: 'prod_1',
      sku: 'HNY-500',
      name: 'Default',
      price: 5000,
      compareAtPrice: 50000,
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      inventory: { quantity: 12, lowStockThreshold: 10 }
    };
    const updatedVariant = {
      ...existingVariant,
      price: 7500,
      compareAtPrice: 12000
    };
    const updateManyFn = vi.fn().mockResolvedValue({ count: 1 });

    const fastify = {
      prisma: {
        storeSettings: {
          findUnique: vi.fn().mockResolvedValue({
            defaultLowStockThreshold: 10
          })
        },
        productVariant: {
          findFirst: vi.fn().mockResolvedValue(existingVariant),
          updateMany: updateManyFn,
          findUniqueOrThrow: vi.fn().mockResolvedValue(updatedVariant)
        }
      },
      redis: {
        scan: vi.fn().mockResolvedValue(['0', []]),
        del: vi.fn().mockResolvedValue(0)
      },
      queues: {
        analytics: {
          add: vi.fn()
        }
      },
      log: {
        error: vi.fn()
      }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    const result = await service.adminUpdateProductVariant('prod_1', 'variant_1', {
      price: 7500,
      compareAtPrice: 12000
    });

    expect(result).toEqual(updatedVariant);
    expect(updateManyFn).toHaveBeenCalledWith({
      where: {
        id: 'variant_1',
        updatedAt: existingVariant.updatedAt
      },
      data: {
        price: 7500,
        compareAtPrice: 12000
      }
    });
  });

  it('clears compareAtPrice when null is sent (optional, not mandatory)', async () => {
    const existingVariant = {
      id: 'variant_1',
      productId: 'prod_1',
      sku: 'HNY-500',
      name: 'Default',
      price: 5000,
      compareAtPrice: 50000,
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      inventory: { quantity: 12, lowStockThreshold: 10 }
    };
    const updatedVariant = { ...existingVariant, compareAtPrice: null };
    const updateManyFn = vi.fn().mockResolvedValue({ count: 1 });

    const fastify = {
      prisma: {
        storeSettings: {
          findUnique: vi.fn().mockResolvedValue({ defaultLowStockThreshold: 10 })
        },
        productVariant: {
          findFirst: vi.fn().mockResolvedValue(existingVariant),
          updateMany: updateManyFn,
          findUniqueOrThrow: vi.fn().mockResolvedValue(updatedVariant)
        }
      },
      redis: { scan: vi.fn().mockResolvedValue(['0', []]), del: vi.fn().mockResolvedValue(0) },
      queues: { analytics: { add: vi.fn() } },
      log: { error: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    // Sending null must NOT throw "must be greater than price" and must clear the field.
    const result = await service.adminUpdateProductVariant('prod_1', 'variant_1', {
      compareAtPrice: null
    });

    expect(result).toEqual(updatedVariant);
    expect(updateManyFn).toHaveBeenCalledWith({
      where: { id: 'variant_1', updatedAt: existingVariant.updatedAt },
      data: { compareAtPrice: null }
    });
  });

  it('treats compareAtPrice 0 (legacy corrupt data) as cleared, not an error', async () => {
    const existingVariant = {
      id: 'variant_1',
      productId: 'prod_1',
      sku: 'HNY-500',
      name: 'Default',
      price: 20000,
      compareAtPrice: 0, // legacy bad value from the old Math.floor(null)=0 bug
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      inventory: { quantity: 12, lowStockThreshold: 10 }
    };
    const updatedVariant = { ...existingVariant, compareAtPrice: null };
    const updateManyFn = vi.fn().mockResolvedValue({ count: 1 });

    const fastify = {
      prisma: {
        storeSettings: {
          findUnique: vi.fn().mockResolvedValue({ defaultLowStockThreshold: 10 })
        },
        productVariant: {
          findFirst: vi.fn().mockResolvedValue(existingVariant),
          updateMany: updateManyFn,
          findUniqueOrThrow: vi.fn().mockResolvedValue(updatedVariant)
        }
      },
      redis: { scan: vi.fn().mockResolvedValue(['0', []]), del: vi.fn().mockResolvedValue(0) },
      queues: { analytics: { add: vi.fn() } },
      log: { error: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    // Sending 0 must NOT throw "must be greater than price" — it clears to null.
    const result = await service.adminUpdateProductVariant('prod_1', 'variant_1', {
      compareAtPrice: 0
    });

    expect(result).toEqual(updatedVariant);
    expect(updateManyFn).toHaveBeenCalledWith({
      where: { id: 'variant_1', updatedAt: existingVariant.updatedAt },
      data: { compareAtPrice: null }
    });
  });

  it('checks the compare price only when a price is sent (PX-3)', async () => {
    const stored = {
      id: 'variant_1',
      productId: 'prod_1',
      name: 'Default',
      price: 30000,
      compareAtPrice: 25000, // stored below the price by an earlier CSV import
      isActive: true,
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      inventory: { quantity: 12, lowStockThreshold: 10 }
    };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const fastify = {
      prisma: {
        productVariant: {
          findFirst: vi.fn().mockResolvedValue(stored),
          updateMany,
          findUniqueOrThrow: vi.fn().mockResolvedValue(stored)
        },
        cartItem: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue(null) }
      },
      redis: { scan: vi.fn().mockResolvedValue(['0', []]), del: vi.fn() },
      log: { error: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new ProductsService(fastify);

    await service.adminUpdateProductVariant('prod_1', 'variant_1', { name: 'Jar' });
    await service.adminUpdateProductVariant('prod_1', 'variant_1', { isActive: false });
    expect(updateMany).toHaveBeenCalledTimes(2);
    for (const input of [{ price: 26000 }, { compareAtPrice: 29000 }]) {
      await expect(service.adminUpdateProductVariant('prod_1', 'variant_1', input)).rejects.toMatchObject({
        statusCode: 400
      });
    }
    expect(updateMany).toHaveBeenCalledTimes(2);
  });

  it('reorders variants: sets sortOrder by position and returns the product', async () => {
    const updateFn = vi.fn().mockImplementation((args) => Promise.resolve(args));
    const txFn = vi.fn().mockResolvedValue([]);
    const productOut = { id: 'prod_1', variants: [{ id: 'v3' }, { id: 'v1' }, { id: 'v2' }] };
    // adminGetProductById now normalises each variant's inventory (admin surface).
    const expectedProduct = {
      id: 'prod_1',
      variants: [
        { id: 'v3', inventory: null },
        { id: 'v1', inventory: null },
        { id: 'v2', inventory: null }
      ]
    };

    const fastify = {
      prisma: {
        productVariant: {
          findMany: vi.fn().mockResolvedValue([{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }]),
          update: updateFn
        },
        product: { findUnique: vi.fn().mockResolvedValue(productOut) },
        $transaction: txFn
      },
      redis: { scan: vi.fn().mockResolvedValue(['0', []]), del: vi.fn().mockResolvedValue(0) },
      queues: { analytics: { add: vi.fn() } },
      log: { error: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    const result = await service.adminReorderProductVariants('prod_1', ['v3', 'v1', 'v2']);

    expect(txFn).toHaveBeenCalledTimes(1);
    expect(updateFn).toHaveBeenCalledWith({ where: { id: 'v3' }, data: { sortOrder: 0 } });
    expect(updateFn).toHaveBeenCalledWith({ where: { id: 'v1' }, data: { sortOrder: 1 } });
    expect(updateFn).toHaveBeenCalledWith({ where: { id: 'v2' }, data: { sortOrder: 2 } });
    expect(result).toEqual(expectedProduct);
  });

  it('rejects a reorder that does not list every variant exactly once', async () => {
    const fastify = {
      prisma: {
        productVariant: {
          findMany: vi.fn().mockResolvedValue([{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }])
        }
      },
      redis: { scan: vi.fn().mockResolvedValue(['0', []]), del: vi.fn().mockResolvedValue(0) },
      queues: { analytics: { add: vi.fn() } },
      log: { error: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    // 'v9' is not a variant of this product (and 'v3' is missing).
    await expect(
      service.adminReorderProductVariants('prod_1', ['v1', 'v2', 'v9'])
    ).rejects.toMatchObject({ statusCode: 400 });
  });

});
