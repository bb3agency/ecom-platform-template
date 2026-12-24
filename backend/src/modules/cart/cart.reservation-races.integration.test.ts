import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyStockMovements } from '@common/inventory/apply-stock-movement';
import { lockOrderRow } from '@common/orders/lock-order-row';
import { releaseReservationsForOrder } from '@common/orders/release-reservations';
import { OrdersService } from '@modules/orders/orders.service';
import { createOrderProcessingWorker } from '../../../queues/workers/order-processing.worker';
import { CartService } from './cart.service';

const databaseUrl = process.env.DATABASE_URL;
const address = { fullName: 'A', phone: '9876543210', line1: 'x', city: 'H', state: 'T', pincode: '500001' };

/** Creates its own rows and removes them again; touches no other row. No courier is configured. */
describe.skipIf(!databaseUrl)('cart holds against Postgres', () => {
  const unique = `cart-race-${crypto.randomUUID()}`;
  const base = new PrismaClient({ datasourceUrl: databaseUrl! });
  const settings = { isCodEnabled: true, minOrderValuePaise: 0, couponsEnabled: false };
  const prisma = base.$extends({
    query: {
      storeSettings: { findUnique: async () => settings as never },
      // Already published, so that no running worker takes these orders on while a test looks at them.
      outboxMessage: { create: ({ args, query }) => query({ ...args, data: { ...args.data, status: 'PUBLISHED' } }) }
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
  const createVariant = async (quantity: number) => {
    const sku = `${unique}-${crypto.randomUUID()}`;
    const variant = await base.productVariant.create({ data: { productId, sku, name: 'v', price: 100 } });
    await base.inventory.create({ data: { variantId: variant.id, quantity } });
    return variant.id;
  };
  const heldUnits = async (variantId: string) =>
    (await base.cartReservation.aggregate({ where: { variantId }, _sum: { quantity: true } }))._sum.quantity ?? 0;
  const hold = (variantId: string, quantity: number, userId: string) =>
    carts.addItem(userId, undefined, { variantId, quantity });
  const codes = (results: PromiseSettledResult<unknown>[]) =>
    results.map((result) => (result.status === 'fulfilled' ? 'OK' : ((result.reason as { code?: string }).code ?? String(result.reason))));

  beforeAll(async () => {
    for (const key of ['DELHIVERY_API_KEY', 'SHIPROCKET_EMAIL', 'SHIPROCKET_PASSWORD']) vi.stubEnv(key, '');
    carts = new CartService(fastify);
    orders = new OrdersService(fastify);
    let issued = 0;
    Object.assign(orders, {
      razorpayAdapter: {
        createOrder: async ({ amount }: { amount: number }) => ({
          providerOrderId: `order_${unique}_${(issued += 1)}`,
          amount,
          currency: 'INR'
        })
      }
    });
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
    await base.inventoryAdjustment.deleteMany({ where: { variant: { productId } } });
    await base.invoice.deleteMany({ where: ofUsers });
    await base.payment.deleteMany({ where: ofUsers });
    await base.orderStatusHistory.deleteMany({ where: ofUsers });
    await base.orderItem.deleteMany({ where: ofUsers });
    await base.order.deleteMany({ where: { userId: { in: userIds } } });
    await base.cart.deleteMany({ where: { OR: [{ userId: { in: userIds } }, { sessionToken: { startsWith: unique } }] } });
    await base.product.deleteMany({ where: { id: productId } });
    await base.category.deleteMany({ where: { id: categoryId } });
    await base.user.deleteMany({ where: { id: { in: userIds } } });
    await redis.quit();
    await base.$disconnect();
  });

  it('keeps the lines in place when a quantity is changed (JSTO-3)', async () => {
    const userId = await createUser();
    for (const variantId of [await createVariant(9), await createVariant(9), await createVariant(9)]) {
      await hold(variantId, 1, userId);
    }
    const lines = async () => (await carts.getCart(userId, undefined)).items.map((item) => item.id);
    const before = await lines();
    expect(before).toHaveLength(3);
    for (const [index, itemId] of [...before, before[0]!].entries()) {
      await carts.updateItem(userId, undefined, itemId, { quantity: 2 + index });
      expect(await lines()).toEqual(before);
    }
  });

  it('never lets carts hold more than the stock, and everything held can be ordered', async () => {
    const variantId = await createVariant(5);
    const shoppers: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      const userId = await createUser();
      await carts.getCart(userId, undefined);
      shoppers.push(userId);
    }
    const results = codes(await Promise.allSettled(shoppers.map((userId) => hold(variantId, 1, userId))));
    expect(results.filter((code) => code === 'OK')).toHaveLength(5);
    expect(results.filter((code) => code === 'INSUFFICIENT_STOCK')).toHaveLength(7);
    expect(await heldUnits(variantId)).toBe(5);

    const holders = shoppers.filter((_, index) => results[index] === 'OK');
    const checkouts = await Promise.allSettled(
      holders.map((userId, index) =>
        index % 2 === 0
          ? orders.createOrder(userId, { shippingAddress: address, paymentMode: 'COD' })
          : orders.prepareCheckout(userId, { shippingAddress: address })
      )
    );
    expect(codes(checkouts)).toEqual(['OK', 'OK', 'OK', 'OK', 'OK']);
  }, 30_000);

  it('lets only one of two checkouts hold the last unit once their cart holds have lapsed', async () => {
    const variantId = await createVariant(1);
    const shoppers: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const userId = await createUser();
      await hold(variantId, 1, userId);
      await base.cartReservation.updateMany({ where: { variantId }, data: { expiresAt: new Date(0) } });
      shoppers.push(userId);
    }
    const results = await Promise.allSettled(
      shoppers.map((userId) => orders.prepareCheckout(userId, { shippingAddress: address }))
    );
    expect(codes(results).sort()).toEqual(['INSUFFICIENT_STOCK', 'OK']);
  }, 30_000);

  it('two carts, two merges and the order job work on the same items in any order without a deadlock', async () => {
    const [first, second] = [await createVariant(1000), await createVariant(1000)];
    for (let round = 0; round < 12; round += 1) {
      const [a, b, merging, ordering] = [await createUser(), await createUser(), await createUser(), await createUser()];
      // Each cart holds one item already; it lapsed, so adding the other takes both holds.
      await hold(first, 1, a);
      await hold(second, 1, b);
      await hold(first, 1, ordering);
      await hold(second, 1, ordering);
      const order = await orders.createOrder(ordering, { shippingAddress: address, paymentMode: 'COD' });
      const token = `${unique}-guest-${round}`;
      await carts.addItem(undefined, token, { variantId: second, quantity: 1 });
      await carts.addItem(undefined, token, { variantId: first, quantity: 1 });
      const lapsed = { cart: { userId: { in: [a, b] } } };
      await base.cartReservation.updateMany({ where: lapsed, data: { expiresAt: new Date(0) } });

      const results = await Promise.allSettled([
        hold(second, 1, a),
        hold(first, 1, b),
        carts.mergeGuestCart(merging, token),
        // A shopper goes on adding to the cart whose order is being confirmed.
        hold(first, 1, ordering),
        // What the order-confirm worker does.
        base.$transaction(async (tx) => {
          await lockOrderRow(tx, order.id);
          await applyStockMovements(
            tx,
            [second, first].map((variantId) => ({
              variantId,
              delta: -1,
              type: 'SALE' as const,
              idempotencyKey: `sale:${order.id}:${variantId}`,
              actor: { type: 'SYSTEM' as const },
              orderId: order.id
            }))
          );
          await releaseReservationsForOrder(tx, order.id);
        })
      ]);
      expect(codes(results)).toEqual(['OK', 'OK', 'OK', 'OK', 'OK']);
    }
  }, 60_000);

  it('two sign-ins at the same moment merge a guest cart once', async () => {
    const variantId = await createVariant(10);
    for (let round = 0; round < 5; round += 1) {
      const userId = await createUser();
      await hold(variantId, 1, userId);
      const token = `${unique}-twice-${round}`;
      await carts.addItem(undefined, token, { variantId, quantity: 1 });
      expect(codes(await Promise.allSettled([1, 2].map(() => carts.mergeGuestCart(userId, token))))).toEqual(['OK', 'OK']);
      expect((await carts.getCart(userId, undefined)).items.map(({ quantity }) => quantity)).toEqual([2]);
      await base.cart.deleteMany({ where: { userId } });
    }
  }, 30_000);

  describe('cash on delivery orders whose cart holds have lapsed (OX-1)', () => {
    const cod = { shippingAddress: address, paymentMode: 'COD' as const };
    const liveUnits = async (variantId: string) =>
      (await base.cartReservation.aggregate({ where: { variantId, expiresAt: { gt: new Date() } }, _sum: { quantity: true } }))
        ._sum.quantity ?? 0;
    /** Shoppers with one unit of each item in the cart, and the old holds either lapsed or cleaned up. */
    const idleShoppers = async (count: number, variantIds: string[], leftover: 'expired rows' | 'no rows') => {
      const shoppers: string[] = [];
      for (let index = 0; index < count; index += 1) {
        const userId = await createUser();
        // Every second cart was filled in the other order.
        for (const variantId of index % 2 === 0 ? variantIds : [...variantIds].reverse()) await hold(variantId, 1, userId);
        const ofCart = { cart: { userId } };
        if (leftover === 'no rows') await base.cartReservation.deleteMany({ where: ofCart });
        else await base.cartReservation.updateMany({ where: ofCart, data: { expiresAt: new Date(0) } });
        shoppers.push(userId);
      }
      return shoppers;
    };

    it.each(['expired rows', 'no rows'] as const)('accepts one order for the last unit, at once or one after the other (%s)', async (leftover) => {
      for (let round = 0; round < 5; round += 1) {
        const variantId = await createVariant(1);
        const shoppers = await idleShoppers(4, [variantId], leftover);
        const atOnce = await Promise.allSettled(shoppers.slice(0, 3).map((userId) => orders.createOrder(userId, cod)));
        const later = await Promise.allSettled([orders.createOrder(shoppers[3]!, cod)]);
        expect(codes(atOnce).sort()).toEqual(['INSUFFICIENT_STOCK', 'INSUFFICIENT_STOCK', 'OK']);
        expect(codes(later)).toEqual(['INSUFFICIENT_STOCK']);
        expect(await liveUnits(variantId)).toBe(1);
      }
    }, 60_000);

    it('orders, online checkouts, cart changes and a sign-in on the same two items never deadlock or oversell', async () => {
      for (let round = 0; round < 10; round += 1) {
        const variantIds = [await createVariant(5), await createVariant(5)];
        const shoppers = await idleShoppers(8, variantIds, round % 2 === 0 ? 'no rows' : 'expired rows');
        const token = `${unique}-cod-guest-${round}`;
        for (const variantId of variantIds) await carts.addItem(undefined, token, { variantId, quantity: 1 });
        const results = codes(
          await Promise.allSettled([
            ...shoppers.map((userId, index) =>
              index % 3 === 0
                ? orders.prepareCheckout(userId, { shippingAddress: address })
                : orders.createOrder(userId, cod)
            ),
            // The first ordering shopper signs in on another device at the same moment.
            carts.mergeGuestCart(shoppers[1]!, token)
          ])
        );
        expect(results.pop()).toBe('OK');
        expect(results.filter((code) => !['OK', 'INSUFFICIENT_STOCK', 'CONFLICT'].includes(code))).toEqual([]);
        for (const variantId of variantIds) expect(await liveUnits(variantId)).toBeLessThanOrEqual(5);
      }
    }, 120_000);

    it('the order job takes the stock and removes the hold once, and leaves a hold made afterwards alone', async () => {
      const variantId = await createVariant(3);
      const [userId] = (await idleShoppers(1, [variantId], 'no rows')) as [string];
      const order = await orders.createOrder(userId, cod);
      let run: ((job: { id: string; name: string; data: unknown }) => Promise<void>) | undefined;
      class CapturingWorker {
        constructor(_queue: string, processor: typeof run) {
          run = processor;
        }
        on() {
          return this;
        }
      }
      const queue = { add: async () => undefined } as never;
      createOrderProcessingWorker({}, queue, queue, {} as never, queue, queue, {
        Worker: CapturingWorker as never,
        prisma: prisma as never,
        sendTechnicalFailureAlert: async () => 'sent'
      });
      const job = {
        id: order.id,
        name: 'process-order-update',
        data: { orderId: order.id, toStatus: 'CONFIRMED', triggeredBy: 'COD_ORDER_CREATED', note: 'COD order placed' }
      };
      await Promise.all([run!(job), run!(job)]);
      const shelf = () => base.inventory.findUniqueOrThrow({ where: { variantId }, select: { quantity: true } });
      expect(await shelf()).toEqual({ quantity: 2 });
      expect(await heldUnits(variantId)).toBe(0);

      await hold(variantId, 1, userId);
      await run!(job);
      expect(await shelf()).toEqual({ quantity: 2 });
      expect(await liveUnits(variantId)).toBe(1);
    }, 30_000);

    it('clearing the cart leaves the hold of an order that was just placed (R5-2)', async () => {
      const [ordered, added] = [await createVariant(1), await createVariant(1)];
      const [userId] = (await idleShoppers(1, [ordered], 'no rows')) as [string];
      await orders.createOrder(userId, cod);
      await hold(added, 1, userId);
      expect((await carts.clearCart(userId, undefined)).items).toEqual([]);
      expect([await liveUnits(ordered), await liveUnits(added)]).toEqual([1, 0]);
    });

    it('clearing the cart while the order is being placed gives one or the other (R5-2)', async () => {
      for (let round = 0; round < 20; round += 1) {
        const variantIds = [await createVariant(1), await createVariant(1)];
        const [userId] = (await idleShoppers(1, variantIds, 'expired rows')) as [string];
        const [placed, cleared] = await Promise.allSettled([
          orders.createOrder(userId, cod),
          new Promise((resolve) => setTimeout(resolve, round * 5)).then(() => carts.clearCart(userId, undefined))
        ]);
        expect(codes([cleared!])).toEqual(['OK']);
        const held = placed!.status === 'fulfilled' ? 1 : 0;
        for (const variantId of variantIds) expect(await liveUnits(variantId)).toBe(held);
      }
    }, 60_000);

    it('holds every ordered line for 30 minutes, and nothing for an item that was not ordered', async () => {
      const [ordered, other] = [await createVariant(3), await createVariant(3)];
      const [userId] = (await idleShoppers(1, [ordered], 'no rows')) as [string];
      const cart = await base.cart.findUniqueOrThrow({ where: { userId } });
      await base.cartReservation.create({ data: { cartId: cart.id, variantId: other, quantity: 1, expiresAt: new Date(0) } });
      await orders.createOrder(userId, cod);
      const rows = await base.cartReservation.findMany({ where: { cartId: cart.id, expiresAt: { gt: new Date(Date.now() + 29 * 60_000) } } });
      expect(rows.map(({ variantId, quantity }) => ({ variantId, quantity }))).toEqual([{ variantId: ordered, quantity: 1 }]);
    });
  });
});
