import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CartService } from './cart.service';

const databaseUrl = process.env.DATABASE_URL;
const PAIRS = 8;

/** Creates its own rows and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('cart requests at the same moment, against Postgres', () => {
  const unique = `cart-moment-${crypto.randomUUID()}`;
  const base = new PrismaClient({ datasourceUrl: databaseUrl! });
  const prisma = base.$extends({
    query: {
      storeSettings: { findUnique: async () => ({ minOrderValuePaise: 0, couponsEnabled: false }) as never },
      // Already published, so that no running worker takes these jobs on.
      outboxMessage: { create: ({ args, query }) => query({ ...args, data: { ...args.data, status: 'PUBLISHED' } }) }
    }
  });
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true });
  const fastify = { prisma, redis, log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } } as unknown as FastifyInstance;
  const carts = new CartService(fastify);
  // Chosen before setup: the cleanup below must never run with an id that is not set.
  const categoryId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const userIds: string[] = [];

  const createUser = async () => {
    const id = crypto.randomUUID();
    await base.user.create({ data: { id, email: `${unique}-${userIds.length}@test.local`, passwordHash: 'x' } });
    userIds.push(id);
    return id;
  };
  const createVariant = async (quantity: number) => {
    const variant = await base.productVariant.create({
      data: { productId, sku: `${unique}-${crypto.randomUUID()}`, name: 'v', price: 100 }
    });
    await base.inventory.create({ data: { variantId: variant.id, quantity } });
    return variant.id;
  };

  beforeAll(async () => {
    await base.category.create({ data: { id: categoryId, name: unique, slug: unique } });
    await base.product.create({ data: { id: productId, name: unique, slug: unique, description: unique, categoryId } });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    const ofTest = { OR: [{ userId: { in: userIds } }, { sessionToken: { startsWith: unique } }] };
    for (const sessionId of [...userIds.map((id) => `user:${id}`), `${unique}-guest`]) {
      await base.outboxMessage.deleteMany({ where: { payload: { path: ['sessionId'], equals: sessionId } } });
    }
    await base.cart.deleteMany({ where: ofTest });
    await base.product.deleteMany({ where: { id: productId } });
    await base.category.deleteMany({ where: { id: categoryId } });
    await base.user.deleteMany({ where: { id: { in: userIds } } });
    await redis.quit();
    await base.$disconnect();
  });

  it('gives both first reads of a new customer the same cart (T6-1)', async () => {
    for (let pair = 0; pair < PAIRS; pair += 1) {
      const userId = await createUser();
      const [one, two] = await Promise.all([carts.getCart(userId, undefined), carts.getCart(userId, undefined)]);
      expect(one.id).toBe(two.id);
    }
  });

  it('gives both first reads of a guest the same cart (T6-1)', async () => {
    for (let pair = 0; pair < PAIRS; pair += 1) {
      const token = `${unique}-${pair}`;
      const [one, two] = await Promise.all([carts.getCart(undefined, token), carts.getCart(undefined, token)]);
      expect(one.id).toBe(two.id);
    }
  });

  it('counts both adds of one item, new to the cart or already in it (T6-1)', async () => {
    for (let pair = 0; pair < PAIRS; pair += 1) {
      const [userId, variantId] = [await createUser(), await createVariant(10)];
      const add = () => carts.addItem(userId, undefined, { variantId, quantity: 1 });
      const quantities = async () => (await carts.getCart(userId, undefined)).items.map(({ quantity }) => quantity);
      await Promise.all([add(), add()]);
      expect(await quantities()).toEqual([2]);
      await Promise.all([add(), add()]);
      expect(await quantities()).toEqual([4]);
      const held = await base.cartReservation.aggregate({ where: { variantId }, _sum: { quantity: true } });
      expect(held._sum.quantity).toBe(4);
    }
  });

  it.each([0, 1])('reads the cart while another request changes its holds one after the other (first: %i)', async (first) => {
    const userId = await createUser();
    const variantIds = [await createVariant(5), await createVariant(5)];
    for (const variantId of variantIds) await carts.addItem(userId, undefined, { variantId, quantity: 1 });
    // Older holds, so that reading the cart renews them.
    await base.cartReservation.updateMany({
      where: { cart: { userId } },
      data: { expiresAt: new Date(Date.now() + 60_000) }
    });
    let reading: Promise<unknown> = Promise.resolve();
    await base.$transaction(async (tx) => {
      const change = (variantId: string) =>
        tx.cartReservation.updateMany({ where: { variantId, cart: { userId } }, data: { quantity: 1 } });
      await change(variantIds[first]!);
      reading = carts.getCart(userId, undefined);
      reading.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await change(variantIds[1 - first]!);
    });
    await expect(reading).resolves.toMatchObject({ items: [{ quantity: 1 }, { quantity: 1 }] });
  });

  it('never sells more than the stock to adds at the same moment', async () => {
    const [userId, variantId] = [await createUser(), await createVariant(3)];
    const results = await Promise.allSettled(
      [2, 2].map((quantity) => carts.addItem(userId, undefined, { variantId, quantity }))
    );
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'INSUFFICIENT_STOCK' } });
  });

  it('keeps the limit per shopper of a hot item for adds at the same moment', async () => {
    const variantId = await createVariant(100);
    vi.stubEnv('HOT_SKU_VARIANT_IDS', variantId);
    vi.stubEnv('HOT_SKU_USER_RESERVE_CAP', '2');
    vi.resetModules();
    const { CartService: HotCartService } = await import('./cart.service');
    const hotCarts = new HotCartService(fastify);
    const userId = await createUser();
    // Both pass the Redis check before either has put the item in the cart.
    vi.spyOn(redis, 'ttl').mockResolvedValue(-2);
    const results = await Promise.allSettled(
      [2, 2].map((quantity) => hotCarts.addItem(userId, undefined, { variantId, quantity }))
    );
    vi.restoreAllMocks();
    for (const kind of ['cooldown', 'admission']) {
      const keys = await redis.keys(`hot:${kind}:${variantId}:*`);
      if (keys.length > 0) await redis.del(...keys);
    }
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'RATE_LIMIT_EXCEEDED' } });
    expect((await carts.getCart(userId, undefined)).items.map(({ quantity }) => quantity)).toEqual([2]);
  });

  it('waits longer than five seconds for others who buy the same item (T6-2)', async () => {
    const [userId, variantId, token] = [await createUser(), await createVariant(5), `${unique}-guest`];
    await carts.addItem(undefined, token, { variantId, quantity: 1 });
    let locked: () => void = () => undefined;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const others = base.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "variantId" FROM "Inventory" WHERE "variantId" = ${variantId} FOR NO KEY UPDATE`;
        locked();
        await new Promise((resolve) => setTimeout(resolve, 6000));
      },
      { timeout: 15_000 }
    );
    await isLocked;
    const buyer = await createUser();
    const [added, merged] = await Promise.all([
      carts.addItem(buyer, undefined, { variantId, quantity: 1 }),
      carts.mergeGuestCart(userId, token)
    ]);
    expect(added.items).toHaveLength(1);
    expect(merged.items).toHaveLength(1);
    await others;
  }, 20_000);
});
