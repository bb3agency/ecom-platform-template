import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyShippingNotificationSurcharge } from '@common/shipping/notification-surcharge';
import { CartService } from '@modules/cart/cart.service';
import DelhiveryAdapter from '@modules/shipping/adapters/delhivery.adapter';
import { createOrderProcessingWorker } from '../../../queues/workers/order-processing.worker';
import { createRefundsWorker } from '../../../queues/workers/refunds.worker';
import { OrdersService } from './orders.service';

const databaseUrl = process.env.DATABASE_URL;
const LOCAL_PINCODE = '500001';
const COURIER_PINCODE = '560001';
const addressAt = (pincode: string) => ({ fullName: 'A', phone: '9876543210', line1: 'x', city: 'H', state: 'T', pincode });

function withParams(url: string, params: Record<string, string>): string {
  const parsed = new URL(url);
  for (const [name, value] of Object.entries(params)) parsed.searchParams.set(name, value);
  return parsed.toString();
}

/**
 * The store's only database connection is the one the open transaction holds, so a step that asks
 * for a second one waits in vain and fails here. Creates its own rows and removes them again.
 */
describe.skipIf(!databaseUrl)('money and stock steps on one database connection', () => {
  const unique = `one-conn-${crypto.randomUUID()}`;
  const base = new PrismaClient({ datasourceUrl: databaseUrl! });
  const single = new PrismaClient({
    datasourceUrl: withParams(databaseUrl ?? 'postgresql://localhost/unused', { connection_limit: '1', pool_timeout: '5' })
  });
  const settings = {
    isCodEnabled: true,
    minOrderValuePaise: 0,
    couponsEnabled: true,
    returnsEnabled: true,
    pickupPincode: '500002',
    boxPresets: [],
    localDeliveryEnabled: true,
    localDeliveryPincodes: [{ pincode: LOCAL_PINCODE, feePaise: 3000 }]
  };
  const prisma = single.$extends({
    query: {
      // The shared row stays as it is; the read still goes to the database.
      storeSettings: { findUnique: async ({ args, query }) => ({ ...(await query(args)), ...settings }) as never },
      // Already published, so that no running worker takes these orders on.
      outboxMessage: { create: ({ args, query }) => query({ ...args, data: { ...args.data, status: 'PUBLISHED' } }) }
    }
  });
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true });
  const checkoutRisk = { assertInitiatePaymentAllowed: async (): Promise<void> => undefined };
  const fastify = {
    prisma,
    redis,
    queues: { notifications: { add: async () => undefined } },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    checkoutRisk
  } as unknown as FastifyInstance;
  let carts: CartService;
  let orders: OrdersService;
  // Chosen before setup: the cleanup below must never run with an id that is not set.
  const categoryId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const couponId = crypto.randomUUID();
  const userIds: string[] = [];
  const redisKeys: string[] = [];

  const createVariant = async (quantity = 5) => {
    const variant = await base.productVariant.create({
      data: { productId, sku: `${unique}-${crypto.randomUUID()}`, name: 'v', price: 10000, weight: 200 }
    });
    await base.inventory.create({ data: { variantId: variant.id, quantity } });
    return variant.id;
  };
  const createUser = async () => {
    const user = await base.user.create({ data: { email: `${unique}-${userIds.length}@test.local`, passwordHash: 'x' } });
    userIds.push(user.id);
    return user.id;
  };
  const shopperWithItem = async () => {
    const [userId, variantId] = [await createUser(), await createVariant()];
    await carts.addItem(userId, undefined, { variantId, quantity: 1 });
    return { userId, variantId };
  };
  const withCourier = () => {
    vi.stubEnv('DELHIVERY_API_KEY', 'test');
    vi.spyOn(DelhiveryAdapter.prototype, 'checkServiceability').mockResolvedValue({ serviceable: true } as never);
    vi.spyOn(DelhiveryAdapter.prototype, 'calculateDeliveryRate').mockResolvedValue({
      shippingChargePaise: 7000,
      estimatedDays: 3
    } as never);
  };
  const quoteKey = (userId: string, mode: 'COD' | 'PREPAID') => `shipping:quote:${userId}:${COURIER_PINCODE}:${mode}`;
  const payOnline = async (userId: string, pincode: string) => {
    const session = await orders.prepareCheckout(userId, { shippingAddress: addressAt(pincode) });
    redisKeys.push(session.checkoutSessionId);
    return orders.confirmPrepaid(userId, {
      checkoutSessionId: session.checkoutSessionId,
      razorpayOrderId: session.razorpayOrderId,
      razorpayPaymentId: `pay_${session.razorpayOrderId}`,
      razorpaySignature: 'x'
    });
  };
  type Handler = (job: Record<string, unknown>, token?: string) => Promise<void>;
  const handlerOf = (create: (WorkerCtor: never) => unknown): Handler => {
    let handler: Handler | undefined;
    create(function FakeWorker(_queue: string, processor: Handler) {
      handler = processor;
      return { on: () => undefined };
    } as never);
    return handler!;
  };
  const queue = { add: async () => undefined } as never;
  const orderJobs = () =>
    handlerOf((WorkerCtor) =>
      createOrderProcessingWorker({}, queue, queue, {} as never, queue, queue, {
        Worker: WorkerCtor,
        prisma: prisma as never,
        sendTechnicalFailureAlert: async () => 'sent'
      })
    );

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
        }),
        verifyPaymentSignature: () => true
      }
    });
    await base.category.create({ data: { id: categoryId, name: unique, slug: unique } });
    await base.product.create({ data: { id: productId, name: unique, slug: unique, description: unique, categoryId } });
    await base.coupon.create({
      data: {
        id: couponId,
        code: unique.toUpperCase(),
        type: 'FREE_SHIPPING',
        value: 0,
        minOrderPaise: 0,
        maxUsesPerUser: 5,
        validFrom: new Date(0)
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.stubEnv('DELHIVERY_API_KEY', '');
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    const ofUsers = { order: { userId: { in: userIds } } };
    const ownOrders = await base.order.findMany({ where: { userId: { in: userIds } }, select: { id: true, orderNumber: true } });
    const orderIds = ownOrders.map(({ id }) => id);
    await base.outboxMessage.deleteMany({
      where: {
        OR: [
          ...userIds.map((id) => ({ payload: { path: ['userId'], equals: id } })),
          ...orderIds.map((id) => ({ payload: { path: ['orderId'], equals: id } })),
          // The message about a return names the order by its number only.
          ...ownOrders.map(({ orderNumber }) => ({ payload: { path: ['data', 'orderNumber'], equals: orderNumber } }))
        ]
      }
    });
    await base.idempotencyRecord.deleteMany({ where: { scopeKey: { in: orderIds.map((id) => `refund-reservation:${id}`) } } });
    await base.inventoryAdjustment.deleteMany({ where: { variant: { productId } } });
    await base.returnRequest.deleteMany({ where: { orderId: { in: orderIds } } });
    await base.invoice.deleteMany({ where: ofUsers });
    await base.payment.deleteMany({ where: ofUsers });
    await base.orderStatusHistory.deleteMany({ where: ofUsers });
    await base.orderItem.deleteMany({ where: ofUsers });
    await base.couponUsage.deleteMany({ where: { couponId } });
    await base.order.deleteMany({ where: { userId: { in: userIds } } });
    await base.cart.deleteMany({ where: { OR: [{ userId: { in: userIds } }, { sessionToken: { startsWith: unique } }] } });
    await base.coupon.deleteMany({ where: { id: couponId } });
    await base.product.deleteMany({ where: { id: productId } });
    await base.category.deleteMany({ where: { id: categoryId } });
    await base.user.deleteMany({ where: { id: { in: userIds } } });
    const keys = [...redisKeys, ...userIds.flatMap((id) => [quoteKey(id, 'COD'), quoteKey(id, 'PREPAID')])];
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
    await single.$disconnect();
    await base.$disconnect();
  });

  it('places a COD order the merchant delivers', async () => {
    const { userId } = await shopperWithItem();
    const order = await orders.createOrder(userId, { shippingAddress: addressAt(LOCAL_PINCODE), paymentMode: 'COD' });
    expect(order).toMatchObject({ status: 'CONFIRMED', shippingCharge: 3000 });
  });

  it('places several COD orders at the same moment', async () => {
    const shoppers = [await shopperWithItem(), await shopperWithItem(), await shopperWithItem()];
    const placed = await Promise.all(
      shoppers.map(({ userId }) => orders.createOrder(userId, { shippingAddress: addressAt(LOCAL_PINCODE), paymentMode: 'COD' }))
    );
    expect(placed.map(({ status }) => status)).toEqual(['CONFIRMED', 'CONFIRMED', 'CONFIRMED']);
  });

  it('places a COD order while no courier is configured', async () => {
    const { userId } = await shopperWithItem();
    const order = await orders.createOrder(userId, { shippingAddress: addressAt(COURIER_PINCODE), paymentMode: 'COD' });
    expect(order).toMatchObject({ status: 'CONFIRMED' });
  });

  it('places a COD order at the courier rate that was stored for it', async () => {
    withCourier();
    const { userId } = await shopperWithItem();
    const order = await orders.createOrder(userId, { shippingAddress: addressAt(COURIER_PINCODE), paymentMode: 'COD' });
    expect(order).toMatchObject({ status: 'CONFIRMED', shippingCharge: applyShippingNotificationSurcharge(7000) });
  });

  it('places a COD order when the stored courier rate is gone by the time the order is made', async () => {
    withCourier();
    const { userId } = await shopperWithItem();
    const store = CartService.prototype.storeCourierQuoteForCheckout;
    vi.spyOn(CartService.prototype, 'storeCourierQuoteForCheckout').mockImplementation(async function (this: CartService, ...args) {
      const moved = await store.apply(this, args);
      await redis.del(quoteKey(userId, 'COD'));
      return moved;
    });
    const order = await orders.createOrder(userId, { shippingAddress: addressAt(COURIER_PINCODE), paymentMode: 'COD' });
    expect(order).toMatchObject({ status: 'CONFIRMED', shippingCharge: applyShippingNotificationSurcharge(7000) });
  });

  it.each([LOCAL_PINCODE, COURIER_PINCODE])('takes an online payment for %s from checkout to confirmation', async (pincode) => {
    withCourier();
    const { userId } = await shopperWithItem();
    expect(await payOnline(userId, pincode)).toMatchObject({ status: 'CONFIRMED', payment: { status: 'CAPTURED' } });
  });

  it('merges a guest cart and its coupon at sign-in', async () => {
    const [userId, variantId, token] = [await createUser(), await createVariant(), `${unique}-guest`];
    await carts.addItem(undefined, token, { variantId, quantity: 1 });
    await base.cart.update({ where: { sessionToken: token }, data: { couponId } });
    const merged = await carts.mergeGuestCart(userId, token);
    expect(merged.items).toHaveLength(1);
    expect(merged.coupon?.id).toBe(couponId);
  });

  it('merges a guest cart into a cart that already holds a coupon', async () => {
    const { userId, variantId } = await shopperWithItem();
    await base.cart.update({ where: { userId }, data: { couponId } });
    const token = `${unique}-guest-2`;
    await carts.addItem(undefined, token, { variantId, quantity: 1 });
    const merged = await carts.mergeGuestCart(userId, token);
    expect(merged.items.map(({ quantity }) => quantity)).toEqual([2]);
    expect(merged.coupon?.id).toBe(couponId);
  });

  it('changes and clears a cart', async () => {
    const { userId, variantId } = await shopperWithItem();
    const [line] = (await carts.getCart(userId, undefined)).items;
    await carts.updateItem(userId, undefined, line!.id, { quantity: 2 });
    await carts.deleteItem(userId, undefined, line!.id);
    await carts.addItem(userId, undefined, { variantId, quantity: 1 });
    expect((await carts.clearCart(userId, undefined)).items).toEqual([]);
  });

  it('confirms the order, cancels it and refunds it', async () => {
    const { userId, variantId } = await shopperWithItem();
    const order = await payOnline(userId, LOCAL_PINCODE);
    const stock = async () => (await base.inventory.findUniqueOrThrow({ where: { variantId } })).quantity;
    await orderJobs()({
      id: order.id,
      name: 'process-order-update',
      data: { orderId: order.id, toStatus: 'CONFIRMED', triggeredBy: 'PREPAID_CONFIRMED', note: 'Payment confirmed' }
    });
    expect(await stock()).toBe(4);

    expect(await orders.cancelMyOrder(userId, order.id)).toMatchObject({ status: 'CANCELLED' });
    expect(await stock()).toBe(5);

    const refund = await base.outboxMessage.findFirstOrThrow({
      where: { queueName: 'refunds', payload: { path: ['orderId'], equals: order.id } }
    });
    const refunds = handlerOf((WorkerCtor) =>
      createRefundsWorker({} as never, {
        Worker: WorkerCtor,
        prisma: prisma as never,
        sendTechnicalFailureAlert: (async () => undefined) as never,
        createPaymentProvider: (() => ({
          findRefundByReceipt: async () => null,
          initiateRefund: async () => ({ providerRefundId: `rfnd_${order.id}` })
        })) as never
      })
    );
    await refunds({ id: refund.jobId, name: refund.jobName, data: refund.payload, opts: { attempts: 3 }, attemptsMade: 0 });
    expect(await base.payment.findUnique({ where: { orderId: order.id } })).toMatchObject({ refundPendingAmountPaise: 13000 });
  });

  describe('while another request has the connection for some seconds (R5-4)', () => {
    /** Resolves once the connection is taken; it is free again after `seconds`. */
    const takeConnection = (seconds: number) =>
      new Promise<void>((taken) => {
        void single.$transaction(
          async (tx) => {
            taken();
            await tx.$queryRaw`SELECT 1 AS "one" FROM pg_sleep(${seconds}::float8)`;
          },
          { timeout: 15_000 }
        );
      });

    it('a COD order waits for it', async () => {
      const { userId } = await shopperWithItem();
      vi.spyOn(CartService.prototype, 'storeCourierQuoteForCheckout').mockImplementation(async () => {
        await takeConnection(3);
        return false;
      });
      const order = await orders.createOrder(userId, { shippingAddress: addressAt(LOCAL_PINCODE), paymentMode: 'COD' });
      expect(order).toMatchObject({ status: 'CONFIRMED' });
    }, 20_000);

    it('an online checkout waits for it', async () => {
      const { userId } = await shopperWithItem();
      vi.spyOn(checkoutRisk, 'assertInitiatePaymentAllowed').mockImplementation(() => takeConnection(3));
      expect(await payOnline(userId, LOCAL_PINCODE)).toMatchObject({ status: 'CONFIRMED' });
    }, 20_000);

    it('a paid confirmation and the cancellations wait for it (R7-1)', async () => {
      // Every transaction of this service finds the only connection taken for three seconds.
      const busy = new Proxy(prisma, {
        get: (target, key) =>
          key === '$transaction'
            ? async (run: never, options: never) => {
                await takeConnection(3);
                return target.$transaction(run, options);
              }
            : (Reflect.get(target, key) as unknown)
      });
      const inARush = new OrdersService({ ...fastify, prisma: busy } as unknown as FastifyInstance);
      Object.assign(inARush, { razorpayAdapter: (orders as unknown as { razorpayAdapter: unknown }).razorpayAdapter });
      const confirmInARush = async () => {
        const { userId } = await shopperWithItem();
        const session = await orders.prepareCheckout(userId, { shippingAddress: addressAt(LOCAL_PINCODE) });
        redisKeys.push(session.checkoutSessionId);
        const order = await inARush.confirmPrepaid(userId, {
          checkoutSessionId: session.checkoutSessionId,
          razorpayOrderId: session.razorpayOrderId,
          razorpayPaymentId: `pay_${session.razorpayOrderId}`,
          razorpaySignature: 'x'
        });
        expect(order).toMatchObject({ status: 'CONFIRMED' });
        return { userId, orderId: order.id };
      };
      const [first, second, third] = [await confirmInARush(), await confirmInARush(), await confirmInARush()];
      expect(await inARush.cancelMyOrder(first.userId, first.orderId)).toMatchObject({ status: 'CANCELLED' });
      expect(await inARush.adminCancelOrder(second.orderId, {})).toMatchObject({ status: 'CANCELLED' });
      expect(await inARush.adminUpdateOrderStatus(third.orderId, { status: 'CANCELLED' })).toMatchObject({
        status: 'CANCELLED'
      });
    }, 60_000);

    it('a COD order waits longer than five seconds for others who buy the same item', async () => {
      const { userId, variantId } = await shopperWithItem();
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
      const order = await orders.createOrder(userId, { shippingAddress: addressAt(LOCAL_PINCODE), paymentMode: 'COD' });
      expect(order).toMatchObject({ status: 'CONFIRMED' });
      await others;
    }, 20_000);
  });

  it('returns a delivered order', async () => {
    const { userId } = await shopperWithItem();
    const order = await payOnline(userId, LOCAL_PINCODE);
    await base.order.update({ where: { id: order.id }, data: { status: 'DELIVERED' } });
    await base.orderStatusHistory.create({
      data: { orderId: order.id, fromStatus: 'SHIPPED', toStatus: 'DELIVERED', triggeredBy: 'SYSTEM', note: 'x' }
    });
    const { id } = (await orders.createReturnRequest(userId, order.id, {
      items: [{ orderItemId: order.items[0]!.id, quantity: 1 }],
      reason: 'damaged'
    })) as { id: string };
    for (const status of ['APPROVED', 'PICKED_UP', 'REFUNDED'] as const) {
      expect(await orders.adminUpdateReturnRequest('admin', id, { status })).toMatchObject({ status });
    }
  });
});
