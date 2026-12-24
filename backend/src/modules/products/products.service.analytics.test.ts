import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ProductsService } from './products.service';

function createRedisMock() {
  return {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
    scan: vi.fn().mockResolvedValue(['0', []]),
    del: vi.fn().mockResolvedValue(0)
  };
}

describe('ProductsService public reads', () => {
  it('applies in-stock variant filter when listing products', async () => {
    const analyticsAdd = vi.fn().mockResolvedValue(undefined);
    const redis = createRedisMock();
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const fastify = {
      prisma: {
        $transaction: vi.fn().mockResolvedValue([[], 0]),
        product: {
          findMany,
          count
        }
      },
      queues: {
        analytics: {
          add: analyticsAdd
        }
      },
      redis,
      log: {
        error: vi.fn()
      }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    await service.listProducts({ page: 1, limit: 20 });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          variants: expect.objectContaining({
            some: expect.objectContaining({
              isActive: true,
              inventory: {
                is: {
                  quantity: {
                    gt: 0
                  }
                }
              }
            })
          })
        })
      })
    );
    expect(count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          variants: expect.objectContaining({
            some: expect.objectContaining({
              isActive: true
            })
          })
        })
      })
    );
  });

  function listFastify(item: Record<string, unknown>) {
    const redis = createRedisMock();
    const product = {
      id: 'prod_1',
      slug: 'milk',
      name: 'Milk',
      description: 'Fresh milk',
      tags: [],
      isFeatured: false,
      category: { id: 'cat_1', name: 'Dairy', slug: 'dairy' },
      variants: [],
      ...item
    };
    const analyticsAdd = vi.fn().mockResolvedValue(undefined);
    const fastify = {
      prisma: {
        $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
        product: { findMany: vi.fn().mockResolvedValue([product]), count: vi.fn().mockResolvedValue(1) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ reviewsEnabled: false }) },
        cartReservation: { groupBy: vi.fn().mockResolvedValue([]) }
      },
      queues: { analytics: { add: analyticsAdd } },
      redis,
      log: { error: vi.fn() }
    } as unknown as FastifyInstance;
    return { service: new ProductsService(fastify), redis, analyticsAdd };
  }

  it('records no event for a list or a search: nobody reads them (P8-1)', async () => {
    const { service, redis, analyticsAdd } = listFastify({});
    const fresh = await service.listProducts({ page: 1, limit: 20 });
    await service.listProducts({ search: 'milk', page: 1, limit: 20 });
    redis.get.mockResolvedValue(JSON.stringify(fresh));
    expect(await service.listProducts({ page: 1, limit: 20 })).toEqual(fresh);
    expect(analyticsAdd).not.toHaveBeenCalled();
  });

  it('keeps a list for a minute, but not one above 120 kB or one with a price limit (P8-1)', async () => {
    const usual = listFastify({});
    await usual.service.listProducts({ page: 1, limit: 20 });
    expect(usual.redis.set).toHaveBeenCalledWith(expect.stringMatching(/^products:list:/), expect.any(String), 'EX', 60);

    // 50,000 letters of three bytes each: the size in Redis counts, not the number of letters.
    const large = listFastify({ description: 'प'.repeat(50_000) });
    await large.service.listProducts({ page: 1, limit: 20 });
    expect(large.redis.set).not.toHaveBeenCalled();

    for (const range of [{ minPrice: 0 }, { maxPrice: 500 }]) {
      const priced = listFastify({});
      await priced.service.listProducts({ page: 1, limit: 20, sort: 'newest', search: 'milk', ...range });
      expect(priced.redis.set).not.toHaveBeenCalled();
    }
  });

  it('fetches active variants with inventory included when fetching product by slug', async () => {
    const analyticsAdd = vi.fn().mockResolvedValue(undefined);
    const redis = createRedisMock();
    const findFirst = vi.fn().mockResolvedValue({
      id: 'prod_1',
      slug: 'fresh-milk',
      name: 'Fresh Milk',
      category: { id: 'cat_1', name: 'Dairy', slug: 'dairy' },
      variants: []
    });
    const fastify = {
      prisma: {
        product: {
          findFirst
        },
        storeSettings: {
          findUnique: vi.fn().mockResolvedValue({ reviewsEnabled: false })
        },
        cartReservation: {
          groupBy: vi.fn().mockResolvedValue([])
        }
      },
      queues: {
        analytics: {
          add: analyticsAdd
        }
      },
      redis,
      log: {
        error: vi.fn()
      }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    await service.getProductBySlug('fresh-milk');

    // Service now fetches all active variants and includes inventory for inStock calculation
    // rather than filtering by stock level in the DB query itself.
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          slug: 'fresh-milk',
          isActive: true,
          variants: expect.objectContaining({
            some: expect.objectContaining({
              isActive: true
            })
          })
        }),
        include: expect.objectContaining({
          variants: expect.objectContaining({
            include: expect.objectContaining({ inventory: true })
          })
        })
      })
    );
  });
});

