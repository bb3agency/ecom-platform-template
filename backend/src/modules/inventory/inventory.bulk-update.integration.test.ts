import crypto from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { registerInventoryRoutes } from './inventory.routes';

/** Real routes, schemas, guards, error handler and database; only Redis and the login are stand-ins. */
const databaseUrl = process.env.DATABASE_URL;

/** Creates its own rows and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('bulk stock update by variant ID or SKU (JADM-11)', () => {
  const unique = `bulk-${crypto.randomUUID()}`;
  const email = `${unique}@example.test`;
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let categoryId: string;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    const admin = await prisma.user.create({
      data: { firstName: 'Test', lastName: 'Admin', email, role: 'ADMIN', passwordHash: 'x' }
    });
    categoryId = (await prisma.category.create({ data: { name: unique, slug: unique } })).id;

    app = Fastify();
    app.decorateRequest('jwtVerify', async function (this: { user?: unknown }) {
      this.user = { sub: admin.id, role: 'ADMIN', permissions: ['inventory:read', 'inventory:write'] };
    } as never);
    app.decorate('prisma', prisma as never);
    app.decorate('redis', {
      get: vi.fn().mockResolvedValue(null),
      scan: vi.fn().mockResolvedValue(['0', []]),
      del: vi.fn()
    } as never);
    await registerGlobalErrorHandler(app);
    await registerInventoryRoutes(app);
  });

  afterAll(async () => {
    await app?.close();
    // By category name, not by id: an id left undefined by a failed setup would match every row.
    const category = { name: unique };
    const variant = { product: { category } };
    await prisma.inventoryAdjustment.deleteMany({ where: { variant } });
    await prisma.inventory.deleteMany({ where: { variant } });
    await prisma.productVariant.deleteMany({ where: variant });
    await prisma.product.deleteMany({ where: { category } });
    await prisma.category.deleteMany({ where: category });
    await prisma.user.deleteMany({ where: { email } });
    await prisma.$disconnect();
  });

  /** Two variants with 5 in stock and a low-stock threshold of 3. */
  async function createVariants() {
    const slug = `${unique}-${crypto.randomUUID().slice(0, 8)}`;
    const product = await prisma.product.create({
      data: {
        name: slug,
        slug,
        description: slug,
        categoryId,
        variants: {
          create: [0, 1].map((n) => ({
            sku: `${slug}-${n}`,
            name: 'v',
            price: 100,
            inventory: { create: { quantity: 5, lowStockThreshold: 3 } }
          }))
        }
      },
      include: { variants: { orderBy: { sku: 'asc' } } }
    });
    return [product.variants[0]!, product.variants[1]!] as const;
  }

  const send = (updates: Array<Record<string, unknown>>) =>
    app.inject({ method: 'POST', url: '/api/v1/admin/inventory/bulk-update', payload: { updates } });

  const stockOf = async (variantId: string) =>
    (await prisma.inventory.findUniqueOrThrow({ where: { variantId } })).quantity;

  it('updates a variant named by SKU next to one named by ID', async () => {
    const [first, second] = await createVariants();
    const response = await send([
      { sku: first.sku, quantity: 12 },
      { variantId: second.id, quantity: 8, lowStockThreshold: 4 }
    ]);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ updated: 2, failed: [] });
    expect(await prisma.inventory.findUniqueOrThrow({ where: { variantId: first.id } })).toMatchObject({
      quantity: 12,
      lowStockThreshold: 3
    });
    expect(await prisma.inventory.findUniqueOrThrow({ where: { variantId: second.id } })).toMatchObject({
      quantity: 8,
      lowStockThreshold: 4
    });
    expect(
      await prisma.inventoryAdjustment.findMany({ where: { variantId: first.id } })
    ).toMatchObject([{ delta: 7, batchId: response.json().batchId }]);
  });

  it('ignores spaces around a SKU', async () => {
    const [first] = await createVariants();
    const response = await send([{ sku: ` ${first.sku} `, quantity: 6 }]);
    expect(response.json()).toMatchObject({ updated: 1, failed: [] });
    expect(await stockOf(first.id)).toBe(6);
  });

  it('names an unknown SKU or ID as it was sent and applies the rest', async () => {
    const [first] = await createVariants();
    const response = await send([
      { sku: ' no-such-sku ', quantity: 1 },
      { sku: first.sku, quantity: 9 },
      { variantId: 'no-such-id', quantity: 1 }
    ]);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ updated: 1, failed: [' no-such-sku ', 'no-such-id'] });
    expect(await stockOf(first.id)).toBe(9);
  });

  it.each([
    ['by ID', (v: { id: string }) => [{ variantId: v.id }, { variantId: v.id }]],
    ['by SKU', (v: { sku: string }) => [{ sku: v.sku }, { sku: v.sku }]],
    ['by ID and by SKU', (v: { id: string; sku: string }) => [{ variantId: v.id }, { sku: v.sku }]]
  ])('refuses the whole run when one variant is named twice %s', async (_name, rows) => {
    const [first, second] = await createVariants();
    const response = await send([
      { variantId: second.id, quantity: 20 },
      ...rows(first).map((row, index) => ({ ...row, quantity: 10 + index }))
    ]);
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error.message).toBe(
      `${rows(first).map((row) => ('sku' in row ? row.sku : null)).find(Boolean) ?? first.id} is listed twice. Keep one line for it.`
    );
    expect([await stockOf(first.id), await stockOf(second.id)]).toEqual([5, 5]);
  });

  it.each([
    ['both names', { variantId: 'a', sku: 'b', quantity: 1 }],
    ['no name', { quantity: 1, lowStockThreshold: 1 }],
    ['an empty SKU', { sku: '', quantity: 1 }],
    ['nothing to change', { sku: 'b' }]
  ])('refuses a row with %s', async (_name, row) => {
    expect((await send([row])).statusCode).toBe(400);
  });
});
