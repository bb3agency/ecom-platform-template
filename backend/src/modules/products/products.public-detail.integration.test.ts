import crypto from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerProductsRoutes } from './products.routes';

const databaseUrl = process.env.DATABASE_URL;

/** Creates its own rows and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('the public product page on a real database', () => {
  const unique = `pdetail-${crypto.randomUUID()}`;
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let reviewsEnabled = true;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    const category = await prisma.category.create({ data: { name: unique, slug: unique } });
    const product = await prisma.product.create({
      data: {
        name: `${unique} honey`,
        slug: unique,
        description: 'd',
        categoryId: category.id,
        variants: { create: { sku: unique, name: '500 g', price: 100, inventory: { create: { quantity: 5 } } } }
      }
    });
    const user = await prisma.user.create({ data: { email: `${unique}@example.com`, passwordHash: 'x', firstName: 'A' } });
    // Mean of the approved ones: 4.25, which is shown as 4.3.
    for (const [index, [rating, approved]] of ([[5, true], [4, true], [4, true], [4, true], [1, false]] as const).entries()) {
      const order = await prisma.order.create({
        data: { orderNumber: `${unique}-${index}`, userId: user.id, shippingAddress: {}, subtotal: 100, total: 100 }
      });
      await prisma.review.create({ data: { userId: user.id, productId: product.id, orderId: order.id, rating, approved, body: 'x' } });
    }

    app = Fastify();
    // The setting is one row for the whole database, so it is answered here and not changed there.
    app.decorate('prisma', prisma.$extends({
      query: { storeSettings: { findUnique: async () => ({ reviewsEnabled }) as never } }
    }) as never);
    app.decorate('redis', { get: vi.fn().mockResolvedValue(null), set: vi.fn() } as never);
    await registerProductsRoutes(app);
  });

  afterAll(async () => {
    await app?.close();
    // By name, not by id: an id left undefined by a failed setup would match every row.
    await prisma.outboxMessage.deleteMany({ where: { payload: { path: ['sessionId'], string_contains: unique } } });
    await prisma.review.deleteMany({ where: { product: { slug: unique } } });
    await prisma.order.deleteMany({ where: { orderNumber: { startsWith: unique } } });
    await prisma.user.deleteMany({ where: { email: `${unique}@example.com` } });
    await prisma.product.deleteMany({ where: { slug: unique } });
    await prisma.category.deleteMany({ where: { slug: unique } });
    await prisma.$disconnect();
  });

  async function read(url: string) {
    const response = await app.inject({ method: 'GET', url });
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as Record<string, unknown>;
  }

  it('gives rating and number of the approved reviews, as the list does, and not the reviews (P8-5)', async () => {
    const summary = { rating: 4.3, reviewCount: 4 };
    // `reviews` stays in the answer: pages count it when it has entries and else use the two numbers.
    expect(await read(`/api/v1/products/${unique}`)).toMatchObject({ ...summary, reviews: [] });
    const { items } = (await read(`/api/v1/products?category=${unique}`)) as { items: unknown[] };
    expect(items).toEqual([expect.objectContaining(summary)]);
  });

  it('gives no rating while the merchant has reviews switched off', async () => {
    reviewsEnabled = false;
    try {
      expect(await read(`/api/v1/products/${unique}`)).toMatchObject({ rating: 0, reviewCount: 0, reviews: [] });
    } finally {
      reviewsEnabled = true;
    }
  });

  it('writes no background message for a product, a list or a search (P8-1)', async () => {
    await read(`/api/v1/products/${unique}`);
    await read(`/api/v1/products?category=${unique}`);
    await read(`/api/v1/products?search=${unique}`);
    const written = { payload: { path: ['sessionId'], string_contains: unique } };
    expect(await prisma.outboxMessage.count({ where: written })).toBe(0);
  });
});
