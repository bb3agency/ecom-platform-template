import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyStockMovement } from './apply-stock-movement';

/** Only Postgres itself shows what a failed statement does to the rest of a transaction. */
const databaseUrl = process.env.DATABASE_URL;

/** Creates its own product and removes it again; touches no other row. */
describe.skipIf(!databaseUrl)('applyStockMovement against Postgres', () => {
  const unique = `stock-test-${crypto.randomUUID()}`;
  let prisma: PrismaClient;
  let categoryId: string;
  let productId: string;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    categoryId = (await prisma.category.create({ data: { name: unique, slug: unique } })).id;
    productId = (
      await prisma.product.create({ data: { name: unique, slug: unique, description: unique, categoryId } })
    ).id;
  });

  afterAll(async () => {
    const ofProduct = { variant: { productId } };
    await prisma.inventoryAdjustment.deleteMany({ where: ofProduct });
    await prisma.inventory.deleteMany({ where: ofProduct });
    await prisma.productVariant.deleteMany({ where: { productId } });
    await prisma.product.delete({ where: { id: productId } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  it.each([
    ['with stock left', 10, 8],
    ['that emptied the shelf', 2, 0]
  ])('repeats a sale %s without failing the shared transaction', async (_label, quantity, left) => {
    const variant = await prisma.productVariant.create({
      data: { productId, sku: `${unique}-${quantity}`, name: 'v', price: 100 }
    });
    await prisma.inventory.create({ data: { variantId: variant.id, quantity } });
    const sell = () =>
      prisma.$transaction(async (tx) => {
        const result = await applyStockMovement(tx, {
          variantId: variant.id,
          delta: -2,
          type: 'SALE',
          idempotencyKey: `sale:${unique}:${variant.id}`,
          actor: { type: 'SYSTEM' }
        });
        // What the caller writes next in the same transaction.
        await tx.productVariant.update({ where: { id: variant.id }, data: { name: `applied ${result.applied}` } });
        return result.applied;
      });

    // Two at once: the second waits for the first and then finds it done.
    expect((await Promise.all([sell(), sell()])).sort()).toEqual([false, true]);
    expect(await sell()).toBe(false);
    expect((await prisma.inventory.findUniqueOrThrow({ where: { variantId: variant.id } })).quantity).toBe(left);
  });
});
