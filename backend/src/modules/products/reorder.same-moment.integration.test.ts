import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GalleryService } from '@modules/gallery/gallery.service';
import { ProductsService } from './products.service';

const databaseUrl = process.env.DATABASE_URL;
const PAIRS = 10;

/** Creates its own rows and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('two opposite orders saved at the same moment, against Postgres (T6-3)', () => {
  const unique = `reorder-${crypto.randomUUID()}`;
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
  const fastify = { prisma, log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } } as unknown as FastifyInstance;
  // Chosen before setup: the cleanup below must never run with an id that is not set.
  const categoryId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
  const reversed = [...ids].reverse();

  beforeAll(async () => {
    await prisma.category.create({ data: { id: categoryId, name: unique, slug: unique } });
    await prisma.product.create({ data: { id: productId, name: unique, slug: unique, description: unique, categoryId } });
    await prisma.productVariant.createMany({
      data: ids.map((id, sortOrder) => ({ id, productId, sku: id, name: 'v', price: 100, sortOrder }))
    });
    await prisma.productImage.createMany({ data: ids.map((id, sortOrder) => ({ id, productId, url: id, altText: 'x', sortOrder })) });
    await prisma.galleryImage.createMany({ data: ids.map((id, sortOrder) => ({ id, imageUrl: id, altText: 'x', sortOrder })) });
  });

  afterAll(async () => {
    await prisma.galleryImage.deleteMany({ where: { id: { in: ids } } });
    await prisma.product.deleteMany({ where: { id: productId } });
    await prisma.category.deleteMany({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  const products = new ProductsService(fastify);
  // There is no cache in this test.
  Object.assign(products, { invalidateProductListCacheSafe: async () => undefined });
  const gallery = new GalleryService(fastify);
  const inOrder = { orderBy: { sortOrder: 'asc' }, select: { id: true } } as const;
  const lists: Array<[string, (order: string[]) => Promise<unknown>, () => Promise<Array<{ id: string }>>]> = [
    [
      'sizes',
      (order) => products.adminReorderProductVariants(productId, order),
      () => prisma.productVariant.findMany({ where: { productId }, ...inOrder })
    ],
    [
      'product images',
      (order) => products.adminReorderProductImages(productId, { images: order.map((id, sortOrder) => ({ id, sortOrder })) }),
      () => prisma.productImage.findMany({ where: { productId }, ...inOrder })
    ],
    ['gallery', (order) => gallery.adminReorder(order), () => prisma.galleryImage.findMany({ where: { id: { in: ids } }, ...inOrder })]
  ];

  it.each(lists)('%s: both are saved and one of them stands', async (_name, reorder, read) => {
    for (let pair = 0; pair < PAIRS; pair += 1) {
      await Promise.all([reorder(ids), reorder(reversed)]);
      expect([ids, reversed]).toContainEqual((await read()).map(({ id }) => id));
    }
    await reorder(reversed);
    expect((await read()).map(({ id }) => id)).toEqual(reversed);
  });
});
