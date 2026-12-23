import crypto from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerProductsRoutes } from './products.routes';

/** Sorting and stock are decided by Postgres and by the response schema, so both are real here. */
const databaseUrl = process.env.DATABASE_URL;

type ListedProduct = {
  slug: string;
  inStock: boolean;
  variants: Array<Record<string, unknown> & { name: string; price: number; inStock: boolean }>;
};

/** Creates its own rows and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('the public product list on a real database', () => {
  const unique = `plist-${crypto.randomUUID()}`;
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let cartId: string;
  const cachedKeys: string[] = [];

  /** [product, [variant price, stock, held in a live checkout][]] in the order they were created. */
  const catalogue: Array<[string, Array<[number, number, number]>]> = [
    ['mid', [[300, 5, 0]]],
    // Cheapest size sold out, next one fully held: the card shows the 500 one.
    ['sizes', [[100, 0, 0], [200, 2, 2], [500, 9, 1]]],
    ['cheap', [[150, 5, 0], [900, 5, 0]]],
    ['tie-a', [[400, 5, 0]]],
    ['tie-b', [[400, 5, 0]]],
    // Nothing left: placed by the cheapest (or dearest) size, which is what its card shows.
    ['sold-out', [[250, 0, 0], [260, 0, 0]]]
  ];

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    const expiresAt = new Date(Date.now() + 3_600_000);
    const category = await prisma.category.create({ data: { name: unique, slug: unique } });
    cartId = (await prisma.cart.create({ data: { sessionToken: unique, expiresAt } })).id;
    for (const [name, variants] of catalogue) {
      const product = await prisma.product.create({
        data: {
          name: `${name} honey`,
          slug: `${unique}-${name}`,
          description: 'd',
          categoryId: category.id,
          variants: {
            create: variants.map(([price, quantity]) => ({
              sku: `${unique}-${name}-${price}`,
              name: String(price),
              price,
              inventory: { create: { quantity } }
            }))
          }
        },
        include: { variants: true }
      });
      for (const [price, , held] of variants.filter(([, , units]) => units > 0)) {
        const variantId = product.variants.find((variant) => variant.price === price)!.id;
        await prisma.cartReservation.create({ data: { cartId, variantId, quantity: held, expiresAt } });
      }
    }

    app = Fastify();
    app.decorate('prisma', prisma as never);
    app.decorate('redis', {
      get: vi.fn(async (key: string) => void cachedKeys.push(key)),
      set: vi.fn()
    } as never);
    await registerProductsRoutes(app);
  });

  afterAll(async () => {
    await app?.close();
    // By name, not by id: an id left undefined by a failed setup would match every row.
    await prisma.cart.deleteMany({ where: { sessionToken: unique } });
    await prisma.product.deleteMany({ where: { category: { slug: unique } } });
    await prisma.category.deleteMany({ where: { slug: unique } });
    await prisma.$disconnect();
  });

  async function list(query: Record<string, string>) {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/products',
      query: { category: unique, inStock: 'false', ...query }
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as { items: ListedProduct[]; meta: { total: number; totalPages: number } };
    return { ...body, names: body.items.map((item) => item.slug.slice(unique.length + 1)) };
  }

  /** What the card shows: the first size that can be bought, else the first one. */
  const cardPrice = (item: ListedProduct) => (item.variants.find((v) => v.inStock) ?? item.variants[0]!).price;
  const ties = async () => {
    const rows = await prisma.product.findMany({
      where: { slug: { in: [`${unique}-tie-a`, `${unique}-tie-b`] } },
      orderBy: { id: 'asc' }
    });
    return rows.map((row) => row.slug.slice(unique.length + 1));
  };

  it('sorts by the price the card shows, with and without a search word (JSTO-2)', async () => {
    for (const search of [{}, { search: 'HONEY' }]) {
      const ascending = await list({ sort: 'price_asc', ...search });
      expect(ascending.names).toEqual(['cheap', 'sold-out', 'mid', ...(await ties()), 'sizes']);
      expect(ascending.items.map(cardPrice)).toEqual([150, 250, 300, 400, 400, 500]);
      expect(ascending.meta.total).toBe(6);

      const descending = await list({ sort: 'price_desc', ...search });
      expect(descending.names).toEqual(['cheap', 'sizes', ...(await ties()), 'mid', 'sold-out']);
      expect(descending.items.map(cardPrice)).toEqual([900, 500, 400, 400, 300, 260]);
    }
  });

  it('keeps the order across pages, each product once (JSTO-2)', async () => {
    const pages = [];
    for (const page of ['1', '2', '3']) {
      pages.push(await list({ sort: 'price_asc', limit: '2', page }));
    }
    expect(pages.flatMap((page) => page.names)).toEqual(['cheap', 'sold-out', 'mid', ...(await ties()), 'sizes']);
    expect(pages[0]!.meta).toMatchObject({ total: 6, totalPages: 3 });
  });

  it('sorts by the sizes that match the price range and the stock filter (JSTO-2)', async () => {
    const range = await list({ sort: 'price_asc', minPrice: '200', maxPrice: '900' });
    expect(range.names).toEqual(['sold-out', 'mid', ...(await ties()), 'sizes', 'cheap']);

    const inStock = await list({ sort: 'price_asc', inStock: 'true' });
    expect(inStock.names).toEqual(['cheap', 'mid', ...(await ties()), 'sizes']);
    expect(inStock.items.map(cardPrice)).toEqual([150, 300, 400, 400, 500]);
  });

  it.each(['newest', 'popularity', 'price_asc', 'price_desc'])(
    'finds the same products for a search when sorted by %s (JSTO-2)',
    async (sort) => {
      const bySku = await list({ sort, search: `${unique}-sizes-500` });
      expect([bySku.names, bySku.meta.total]).toEqual([['sizes'], 1]);
      expect((await list({ sort, search: 'nothing-like-this' })).meta.total).toBe(0);
    }
  );

  it.each(['newest', 'popularity', 'price_asc'])(
    'says for each size whether it can be bought, as the product page does, sorted by %s (JSTO-5)',
    async (sort) => {
      const { items } = await list({ sort });
      const sizes = items.find((item) => item.slug === `${unique}-sizes`)!;
      expect(sizes.inStock).toBe(true);
      expect(Object.fromEntries(sizes.variants.map((variant) => [variant.name, variant.inStock]))).toEqual({
        100: false,
        200: false,
        500: true
      });
      // The number of units stays private.
      for (const variant of sizes.variants) {
        expect(variant).not.toHaveProperty('inventory');
        expect(variant).not.toHaveProperty('quantity');
        expect(variant).not.toHaveProperty('availableQuantity');
      }
    }
  );
});
