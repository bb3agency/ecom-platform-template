import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CartService } from '@modules/cart/cart.service';
import { OrdersService } from './orders.service';

const databaseUrl = process.env.DATABASE_URL;
const cod = {
  shippingAddress: { fullName: 'A', phone: '9876543210', line1: 'x', city: 'H', state: 'T', pincode: '500001' },
  paymentMode: 'COD' as const
};

/** Creates its own rows and removes them again; touches no other row. No courier is configured. */
describe.skipIf(!databaseUrl)('one cart, one order, against Postgres', () => {
  const unique = `cart-claim-${crypto.randomUUID()}`;
  const base = new PrismaClient({ datasourceUrl: databaseUrl! });
  const settings = { isCodEnabled: true, minOrderValuePaise: 0, couponsEnabled: false };
  /** Runs once, right after a checkout has read the cart. */
  let afterCartRead: (() => Promise<unknown>) | null = null;
  const prisma = base.$extends({
    query: {
      storeSettings: { findUnique: async () => settings as never },
      // Already published, so that no running worker takes these orders on while a test looks at them.
      outboxMessage: { create: ({ args, query }) => query({ ...args, data: { ...args.data, status: 'PUBLISHED' } }) },
      cart: {
        findFirst: async ({ args, query }) => {
          const cart = await query(args);
          const change = afterCartRead;
          afterCartRead = null;
          await change?.();
          return cart;
        }
      }
    }
  });
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true });
  const fastify = {
    prisma,
    redis,
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    checkoutRisk: { assertInitiatePaymentAllowed: async () => undefined }
  } as unknown as FastifyInstance;
  let carts: CartService;
  let orders: OrdersService;
  // Chosen before setup: the cleanup below must never run with an id that is not set.
  const categoryId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const userIds: string[] = [];

  const createUser = async () => {
    const user = await base.user.create({
      data: { email: `${unique}-${userIds.length}@test.local`, passwordHash: 'x' }
    });
    userIds.push(user.id);
    return user.id;
  };
  const createVariant = async () => {
    const sku = `${unique}-${crypto.randomUUID()}`;
    const variant = await base.productVariant.create({ data: { productId, sku, name: 'v', price: 100 } });
    await base.inventory.create({ data: { variantId: variant.id, quantity: 100 } });
    return variant.id;
  };
  const cartLines = async (userId: string) =>
    (await base.cartItem.findMany({ where: { cart: { userId } }, select: { variantId: true, quantity: true } }));

  /** Places a COD order that waits inside its transaction, runs `change` meanwhile, then lets it go on. */
  const orderWhile = async (userId: string, change: () => Promise<unknown>) => {
    let letGo = () => undefined as void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    let locked = () => undefined as void;
    const ready = new Promise<void>((resolve) => (locked = resolve));
    // The order row refers to the customer, so creating it waits for this lock.
    const blocker = base.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
      locked();
      await held;
    });
    await ready;
    const order = Promise.allSettled([orders.createOrder(userId, cod)]).then(([result]) => result!);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 400));
    await pause();
    // Not awaited yet: a change that needs the stock rows waits for the order, which holds them.
    const changed = Promise.allSettled([change()]).then(([result]) => result!);
    await pause();
    letGo();
    await blocker;
    return { order: await order, changed: await changed };
  };

  beforeAll(async () => {
    for (const key of ['DELHIVERY_API_KEY', 'SHIPROCKET_EMAIL', 'SHIPROCKET_PASSWORD']) vi.stubEnv(key, '');
    carts = new CartService(fastify);
    orders = new OrdersService(fastify);
    await base.category.create({ data: { id: categoryId, name: unique, slug: unique } });
    await base.product.create({ data: { id: productId, name: unique, slug: unique, description: unique, categoryId } });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    const ofUsers = { order: { userId: { in: userIds } } };
    const orderIds = (await base.order.findMany({ where: { userId: { in: userIds } }, select: { id: true } })).map(({ id }) => id);
    await base.outboxMessage.deleteMany({
      where: {
        OR: [
          ...userIds.map((id) => ({ payload: { path: ['userId'], equals: id } })),
          ...orderIds.map((id) => ({ payload: { path: ['orderId'], equals: id } }))
        ]
      }
    });
    await base.payment.deleteMany({ where: ofUsers });
    await base.orderStatusHistory.deleteMany({ where: ofUsers });
    await base.orderItem.deleteMany({ where: ofUsers });
    await base.order.deleteMany({ where: { userId: { in: userIds } } });
    await base.cart.deleteMany({ where: { userId: { in: userIds } } });
    await base.product.deleteMany({ where: { id: productId } });
    await base.category.deleteMany({ where: { id: categoryId } });
    await base.user.deleteMany({ where: { id: { in: userIds } } });
    await redis.quit();
    await base.$disconnect();
  });

  it('two COD orders placed at once on one cart give one order', async () => {
    const variants = [await createVariant(), await createVariant()];
    for (let round = 0; round < 5; round += 1) {
      const userId = await createUser();
      for (const variantId of variants) await carts.addItem(userId, undefined, { variantId, quantity: 2 });
      const results = await Promise.allSettled([orders.createOrder(userId, cod), orders.createOrder(userId, cod)]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const refused = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
      expect(refused.reason).toMatchObject({ code: 'CONFLICT', statusCode: 409 });
      expect(await base.order.count({ where: { userId } })).toBe(1);
      expect(await cartLines(userId)).toEqual([]);
    }
  }, 30_000);

  it('keeps an item that was added while the order was being placed', async () => {
    const [ordered, added] = [await createVariant(), await createVariant()];
    const userId = await createUser();
    await carts.addItem(userId, undefined, { variantId: ordered, quantity: 1 });
    const { order, changed } = await orderWhile(userId, () =>
      carts.addItem(userId, undefined, { variantId: added, quantity: 1 })
    );
    expect([order.status, changed.status]).toEqual(['fulfilled', 'fulfilled']);
    expect(await cartLines(userId)).toEqual([{ variantId: added, quantity: 1 }]);
  }, 30_000);

  it('refuses the order when the quantity it read was changed meanwhile', async () => {
    const variantId = await createVariant();
    const userId = await createUser();
    await carts.addItem(userId, undefined, { variantId, quantity: 1 });
    // As a paid checkout of the same cart changes it: without the stock rows.
    const { order } = await orderWhile(userId, () =>
      base.cartItem.updateMany({ where: { variantId, cart: { userId } }, data: { quantity: 3 } })
    );
    expect(order).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
    expect(await cartLines(userId)).toEqual([{ variantId, quantity: 3 }]);
    expect(await base.order.count({ where: { userId } })).toBe(0);
  }, 30_000);

  it('keeps the hold of the order when the ordered line is removed from the cart at that moment', async () => {
    const variantId = await createVariant();
    const userId = await createUser();
    await carts.addItem(userId, undefined, { variantId, quantity: 2 });
    const [line] = await base.cartItem.findMany({ where: { cart: { userId } } });
    const { order, changed } = await orderWhile(userId, () => carts.deleteItem(userId, undefined, line!.id));
    expect([order.status, changed.status]).toEqual(['fulfilled', 'fulfilled']);
    expect(await base.cartReservation.findMany({ where: { variantId }, select: { quantity: true } })).toEqual([{ quantity: 2 }]);
  }, 30_000);

  it('removes a line once when two tabs remove it at the same moment (OX-4)', async () => {
    const [removed, kept] = [await createVariant(), await createVariant()];
    for (let round = 0; round < 5; round += 1) {
      const userId = await createUser();
      for (const variantId of [removed, kept]) await carts.addItem(userId, undefined, { variantId, quantity: 1 });
      const line = await base.cartItem.findFirstOrThrow({ where: { variantId: removed, cart: { userId } } });
      const results = await Promise.allSettled([1, 2].map(() => carts.deleteItem(userId, undefined, line.id)));
      const failed = results.filter((result) => result.status === 'rejected');
      // The slower tab may also look only after the line is gone; that is the ordinary 404.
      for (const { reason } of failed) expect(reason).toMatchObject({ code: 'NOT_FOUND' });
      expect(await cartLines(userId)).toEqual([{ variantId: kept, quantity: 1 }]);
    }
  }, 30_000);

  it.each(['prepareCheckout', 'createOrder'] as const)(
    '%s answers PRICE_CHANGED and reprices the other lines when a repriced line is removed meanwhile (OX-4)',
    async (checkout) => {
      const [gone, stays] = [await createVariant(), await createVariant()];
      const userId = await createUser();
      for (const variantId of [gone, stays]) await carts.addItem(userId, undefined, { variantId, quantity: 1 });
      await base.productVariant.updateMany({ where: { id: { in: [gone, stays] } }, data: { price: 150 } });
      afterCartRead = () => base.cartItem.deleteMany({ where: { variantId: gone, cart: { userId } } });
      await expect(orders[checkout](userId, cod)).rejects.toMatchObject({ code: 'PRICE_CHANGED', statusCode: 409 });
      expect(await base.cartItem.findMany({ where: { cart: { userId } }, select: { variantId: true, priceSnapshot: true } })).toEqual([
        { variantId: stays, priceSnapshot: 150 }
      ]);
    }
  );
});
