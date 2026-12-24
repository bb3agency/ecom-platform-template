import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ProductsService } from './products.service';

describe('ProductsService public catalog search', () => {
  it('filters active categories by name or slug', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'cat_1', name: 'Fruits', slug: 'fruits' }]);
    const fastify = {
      prisma: {
        category: { findMany }
      }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    const categories = await service.listCategories({ search: 'fruit' });

    expect(categories).toHaveLength(1);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        isActive: true,
        // Only categories that hold active products (directly or via a child).
        OR: [
          { products: { some: { isActive: true } } },
          { children: { some: { isActive: true, products: { some: { isActive: true } } } } }
        ],
        // Search is nested under AND so it composes with the active-products OR.
        AND: [
          {
            OR: [
              { name: { contains: 'fruit', mode: 'insensitive' } },
              { slug: { contains: 'fruit', mode: 'insensitive' } }
            ]
          }
        ]
      },
      orderBy: [{ parentId: 'asc' }, { name: 'asc' }]
    });
  });

  it('searches products with admin-style contains matching', async () => {
    const product = {
      id: 'prod_1',
      name: 'Organic Honey',
      slug: 'organic-honey',
      category: { id: 'cat_1', name: 'Pantry', slug: 'pantry' },
      images: [],
      variants: [{ id: 'var_1', price: 5000, isActive: true, inventory: { quantity: 5 } }]
    };

    const fastify = {
      prisma: {
        $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
        product: {
          findMany: vi.fn().mockResolvedValue([product]),
          count: vi.fn().mockResolvedValue(1)
        },
        cartReservation: {
          groupBy: vi.fn().mockResolvedValue([])
        }
      },
      redis: {
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockResolvedValue('OK')
      },
      queues: {
        analytics: { add: vi.fn() }
      },
      log: { error: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new ProductsService(fastify);
    const response = await service.listProducts({
      search: 'honey',
      page: 1,
      limit: 10,
      inStock: false
    });

    expect(response.items).toHaveLength(1);
    expect(fastify.prisma.product.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isActive: true,
          OR: expect.arrayContaining([
            { name: { contains: 'honey', mode: 'insensitive' } },
            { description: { contains: 'honey', mode: 'insensitive' } },
            { tags: { hasSome: ['honey'] } }
          ])
        })
      })
    );
  });
});

describe('ProductsService public listing filters', () => {
  function makeListFastify() {
    const redisGet = vi.fn().mockResolvedValue(null);
    const findMany = vi.fn().mockResolvedValue([]);
    const queryRaw = vi.fn().mockResolvedValue([]);
    const fastify = {
      prisma: {
        $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
        $queryRaw: queryRaw,
        product: { findMany, count: vi.fn().mockResolvedValue(0) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ reviewsEnabled: false }) },
        cartReservation: { groupBy: vi.fn().mockResolvedValue([]) }
      },
      redis: { get: redisGet, set: vi.fn().mockResolvedValue('OK') },
      queues: { analytics: { add: vi.fn() } },
      log: { error: vi.fn(), warn: vi.fn() }
    } as unknown as FastifyInstance;
    return { service: new ProductsService(fastify), redisGet, findMany, queryRaw };
  }

  it('applies both price limits when both are given (ORD-9)', async () => {
    const { service, findMany } = makeListFastify();
    await service.listProducts({ minPrice: 20000, maxPrice: 40000 });
    const args = findMany.mock.calls[0]?.[0] as {
      where: { variants: { some: { price: unknown } } };
      include: { variants: { where: { price: unknown } } };
    };
    expect(args.where.variants.some.price).toEqual({ gte: 20000, lte: 40000 });
    expect(args.include.variants.where.price).toEqual({ gte: 20000, lte: 40000 });
  });

  it('filters by featured on the plain and the search query, and only when asked (WEB-18)', async () => {
    const { service, findMany } = makeListFastify();
    await service.listProducts({ featured: true });
    await service.listProducts({ featured: true, search: 'honey' });
    await service.listProducts({});
    const wheres = findMany.mock.calls.map((call) => (call[0] as { where: Record<string, unknown> }).where);
    expect(wheres[0]).toMatchObject({ isActive: true, isFeatured: true });
    expect(wheres[1]).toMatchObject({ isActive: true, isFeatured: true });
    expect(wheres[2]).not.toHaveProperty('isFeatured');
  });

  it('filters by featured in the popularity ranking and its count (WEB-18)', async () => {
    const { service, queryRaw } = makeListFastify();
    await service.listProducts({ featured: true, sort: 'popularity' });
    expect(queryRaw).toHaveBeenCalledTimes(2);
    for (const call of queryRaw.mock.calls) {
      expect((call[0] as { sql: string }).sql).toContain('p."isFeatured" =');
    }
  });

  it('caches featured and unfiltered lists under different keys (WEB-18)', async () => {
    const { service, redisGet } = makeListFastify();
    await service.listProducts({});
    await service.listProducts({ featured: true });
    await service.listProducts({ featured: false });
    expect(new Set(redisGet.mock.calls.map((call) => String(call[0]))).size).toBe(3);
  });
});
