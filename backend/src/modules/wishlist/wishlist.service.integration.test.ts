import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { featureFlags } from '@config/feature-flags';
import { WishlistService } from './wishlist.service';

const databaseUrl = process.env.DATABASE_URL;

/** Creates its own rows and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('wishlist double clicks against Postgres (STK2-8)', () => {
  const unique = `wishlist-test-${crypto.randomUUID()}`;
  const originalFlag = featureFlags.wishlist;
  let prisma: PrismaClient;
  let service: WishlistService;
  let userId: string;
  let productId: string;

  beforeAll(async () => {
    featureFlags.wishlist = true;
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    service = new WishlistService({ prisma } as unknown as FastifyInstance);
    userId = (await prisma.user.create({ data: { email: `${unique}@example.test`, passwordHash: 'x' } })).id;
    const categoryId = (await prisma.category.create({ data: { name: unique, slug: unique } })).id;
    productId = (
      await prisma.product.create({ data: { name: unique, slug: unique, description: unique, categoryId } })
    ).id;
  });

  afterAll(async () => {
    featureFlags.wishlist = originalFlag;
    // By name, not by id: an id left undefined by a failed setup would match every row.
    await prisma.wishlistItem.deleteMany({ where: { product: { slug: unique } } });
    await prisma.product.deleteMany({ where: { slug: unique } });
    await prisma.category.deleteMany({ where: { slug: unique } });
    await prisma.user.deleteMany({ where: { email: `${unique}@example.test` } });
    await prisma.$disconnect();
  });

  it('answers the loser of two adds or two removes with 409 or 404', async () => {
    const statusCodes = (results: PromiseSettledResult<unknown>[]) =>
      results.map((result) =>
        result.status === 'fulfilled' ? 200 : (result.reason as { statusCode?: number }).statusCode
      ).sort();

    for (let round = 0; round < 10; round += 1) {
      const add = () => service.addWishlistItem(userId, { productId });
      expect(statusCodes(await Promise.allSettled([add(), add()]))).toEqual([200, 409]);
      const remove = () => service.removeWishlistItem(userId, productId);
      expect(statusCodes(await Promise.allSettled([remove(), remove()]))).toEqual([200, 404]);
    }
  });
});
