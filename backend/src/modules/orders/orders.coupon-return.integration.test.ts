import crypto from 'node:crypto';
import { type Prisma, PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import DelhiveryAdapter from '@modules/shipping/adapters/delhivery.adapter';
import { createOrderProcessingWorker } from '../../../queues/workers/order-processing.worker';
import { createRefundsWorker } from '../../../queues/workers/refunds.worker';
import { createShippingWorker } from '../../../queues/workers/shipping.worker';
import { OrdersService } from './orders.service';

const databaseUrl = process.env.DATABASE_URL;

/** Creates its own rows and removes them again; touches no other row. Courier and gateway are stand-ins. */
describe.skipIf(!databaseUrl)('what a cancelled or refunded order gives back, against Postgres', () => {
  const unique = `coupon-return-${crypto.randomUUID()}`;
  const base = new PrismaClient({ datasourceUrl: databaseUrl! });
  const prisma = base.$extends({
    query: {
      storeSettings: { findUnique: async () => ({ cancellationWindowHours: 24, contactEmail: null }) as never },
      opsConfigSecret: { findMany: async () => [] },
      // Already published, so that no running worker takes these jobs on.
      outboxMessage: { create: ({ args, query }) => query({ ...args, data: { ...args.data, status: 'PUBLISHED' } }) }
    }
  });
  const orders = new OrdersService({
    prisma,
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    checkoutRisk: {}
  } as unknown as FastifyInstance);
  // Chosen before setup: the cleanup below must never run with an id that is not set.
  const categoryId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const variantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const orderIds: string[] = [];
  const couponIds: string[] = [];

  const TOTAL = 1000;
  const USES_BEFORE = 3;
  type Payment = Partial<Prisma.PaymentUncheckedCreateWithoutOrderInput>;

  /** An order that used its own coupon, whose stock has been taken unless `history` says otherwise. */
  const orderWithCoupon = async (paymentMode: 'PREPAID' | 'COD', payment: Payment = {}, history?: string) => {
    const [orderId, couponId] = [crypto.randomUUID(), crypto.randomUUID()];
    const number = `${unique}-${orderIds.length}`;
    couponIds.push(couponId);
    await base.coupon.create({
      data: { id: couponId, code: number.toUpperCase(), type: 'FLAT_AMOUNT_OFF', value: 100, validFrom: new Date(0), usesCount: USES_BEFORE }
    });
    orderIds.push(orderId);
    await base.order.create({
      data: {
        id: orderId,
        orderNumber: number,
        userId,
        status: 'CONFIRMED',
        paymentMode,
        selectedShippingProvider: 'DELHIVERY',
        shippingAddress: {},
        subtotal: TOTAL + 100,
        discountAmount: 100,
        total: TOTAL,
        coupons: { connect: { id: couponId } },
        couponUsages: { create: { couponId, userId, discountAmount: 100 } },
        items: {
          create: { variantId, productName: 'p', variantName: 'v', sku: unique, quantity: 1, unitPrice: TOTAL + 100, totalPrice: TOTAL + 100 }
        },
        payment: {
          create: {
            provider: paymentMode === 'COD' ? 'COD' : 'RAZORPAY',
            providerOrderId: `order_${number}`,
            providerPaymentId: paymentMode === 'COD' ? null : `pay_${number}`,
            amount: TOTAL,
            status: paymentMode === 'COD' ? 'CREATED' : 'CAPTURED',
            ...payment
          }
        },
        statusHistory: {
          create: {
            fromStatus: null,
            toStatus: 'CONFIRMED',
            triggeredBy: history ?? (paymentMode === 'COD' ? 'COD_ORDER_CREATED' : 'PREPAID_CONFIRMED'),
            note: 'x'
          }
        }
      }
    });
    return { orderId, couponId, number };
  };
  type TestOrder = Awaited<ReturnType<typeof orderWithCoupon>>;
  const awbOf = ({ orderId }: TestOrder) => `AWB${orderId}`;
  const withParcel = async (order: TestOrder) => {
    await base.shipment.create({
      data: { orderId: order.orderId, provider: 'DELHIVERY', status: 'BOOKED', awbNumber: awbOf(order) }
    });
    return order;
  };

  const statusOf = async ({ orderId }: TestOrder) => (await base.order.findUniqueOrThrow({ where: { id: orderId } })).status;
  const couponOf = async ({ couponId }: TestOrder) => ({
    usesCount: (await base.coupon.findUniqueOrThrow({ where: { id: couponId } })).usesCount,
    usages: await base.couponUsage.count({ where: { couponId } })
  });
  const jobRows = (orderId: string, where: Prisma.OutboxMessageWhereInput = {}) =>
    base.outboxMessage.findMany({
      where: { ...where, OR: [['orderId'], ['data', 'orderId']].map((path) => ({ payload: { path, equals: orderId } })) }
    });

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
  const alert = (async () => 'sent') as never;
  const orderJob = handlerOf((WorkerCtor) =>
    createOrderProcessingWorker({}, queue, queue, {} as never, queue, queue, {
      Worker: WorkerCtor,
      prisma: prisma as never,
      sendTechnicalFailureAlert: alert
    })
  );
  const shippingJob = handlerOf((WorkerCtor) =>
    createShippingWorker({}, queue, {
      Worker: WorkerCtor,
      prisma: prisma as never,
      createShippingProvider: (() => ({})) as never,
      createShippingAdapterForProvider: (() => null) as never,
      sendTechnicalFailureAlert: alert
    })
  );
  const sentRefunds = vi.fn(async (_input: { amount?: number }) => ({ providerRefundId: `rfnd_${crypto.randomUUID()}` }));
  const refundJob = handlerOf((WorkerCtor) =>
    createRefundsWorker({} as never, {
      Worker: WorkerCtor,
      prisma: prisma as never,
      sendTechnicalFailureAlert: alert,
      createPaymentProvider: (() => ({ findRefundByReceipt: async () => null, initiateRefund: sentRefunds })) as never
    })
  );

  const recordSale = ({ orderId }: TestOrder, triggeredBy: string) =>
    orderJob({ id: orderId, name: 'process-order-update', data: { orderId, toStatus: 'CONFIRMED', triggeredBy, note: 'x' } });
  const courierReportsCancelled = (order: TestOrder) =>
    shippingJob({
      id: order.orderId,
      name: 'update-shipment-status',
      data: { awb: awbOf(order), status: 'CANCELLED', description: 'x', location: null, occurredAt: new Date().toISOString() }
    });
  const checkCourier = async ({ orderId }: TestOrder) =>
    orders.adminSyncShipmentStatus((await base.shipment.findUniqueOrThrow({ where: { orderId } })).id);

  beforeAll(async () => {
    vi.stubEnv('DELHIVERY_API_KEY', 'test');
    await base.user.create({ data: { id: userId, email: `${unique}@test.local`, passwordHash: 'x' } });
    await base.category.create({ data: { id: categoryId, name: unique, slug: unique } });
    await base.product.create({ data: { id: productId, name: unique, slug: unique, description: unique, categoryId } });
    await base.productVariant.create({ data: { id: variantId, productId, sku: unique, name: 'v', price: TOTAL + 100 } });
    // Nothing on the shelf: an order whose sale is still to be recorded finds it sold out.
    await base.inventory.create({ data: { variantId, quantity: 0 } });
  });

  beforeEach(async () => {
    sentRefunds.mockClear();
    vi.spyOn(DelhiveryAdapter.prototype, 'trackShipment').mockResolvedValue({ status: 'CANCELLED', events: [], providerPayload: {} } as never);
    await base.inventory.update({ where: { variantId }, data: { quantity: 0 } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    const ofOrders = { orderId: { in: orderIds } };
    for (const orderId of orderIds) {
      await base.outboxMessage.deleteMany({ where: { id: { in: (await jobRows(orderId)).map(({ id }) => id) } } });
    }
    await base.idempotencyRecord.deleteMany({ where: { scopeKey: { in: orderIds.map((id) => `refund-reservation:${id}`) } } });
    await base.inventoryAdjustment.deleteMany({ where: { variantId } });
    await base.shipmentEvent.deleteMany({ where: { shipment: ofOrders } });
    await base.shipment.deleteMany({ where: ofOrders });
    await base.manualRefund.deleteMany({ where: ofOrders });
    await base.payment.deleteMany({ where: ofOrders });
    await base.orderStatusHistory.deleteMany({ where: ofOrders });
    await base.orderItem.deleteMany({ where: ofOrders });
    await base.couponUsage.deleteMany({ where: ofOrders });
    await base.order.deleteMany({ where: { id: { in: orderIds } } });
    await base.coupon.deleteMany({ where: { id: { in: couponIds } } });
    await base.product.deleteMany({ where: { id: productId } });
    await base.category.deleteMany({ where: { id: categoryId } });
    await base.user.deleteMany({ where: { id: userId } });
    await base.$disconnect();
  });

  type Case = {
    name: string;
    order: () => Promise<TestOrder>;
    end: (order: TestOrder) => Promise<unknown>;
    status: 'CANCELLED' | 'REFUNDED';
  };
  const cases: Case[] = [
    {
      name: 'the customer cancels',
      order: () => orderWithCoupon('PREPAID'),
      end: ({ orderId }) => orders.cancelMyOrder(userId, orderId),
      status: 'CANCELLED'
    },
    {
      name: 'an admin cancels',
      order: () => orderWithCoupon('PREPAID'),
      end: ({ orderId }) => orders.adminCancelOrder(orderId),
      status: 'CANCELLED'
    },
    {
      name: 'an admin sets the status to cancelled',
      order: () => orderWithCoupon('PREPAID'),
      end: ({ orderId }) => orders.adminUpdateOrderStatus(orderId, { status: 'CANCELLED' }),
      status: 'CANCELLED'
    },
    {
      name: 'a paid order turns out to be sold out',
      order: () => orderWithCoupon('PREPAID', {}, 'SYSTEM'),
      end: (order) => recordSale(order, 'PREPAID_CONFIRMED'),
      status: 'CANCELLED'
    },
    {
      name: 'a COD order turns out to be sold out',
      order: () => orderWithCoupon('COD', {}, 'SYSTEM'),
      end: (order) => recordSale(order, 'COD_ORDER_CREATED'),
      status: 'CANCELLED'
    },
    {
      name: 'the gateway has refunded everything',
      order: () => orderWithCoupon('PREPAID', { refundPendingAmountPaise: TOTAL }),
      end: ({ orderId, number }) =>
        orderJob({
          id: orderId,
          name: 'payment-webhook',
          data: {
            event: 'refund.processed',
            providerOrderId: `order_${number}`,
            providerPaymentId: `pay_${number}`,
            providerRefundId: `rfnd_${number}`,
            refundAmountPaise: TOTAL
          }
        }),
      status: 'REFUNDED'
    },
    {
      name: 'the store has paid a COD order back by hand',
      order: async () => {
        const order = await orderWithCoupon('COD', { status: 'CAPTURED', refundOwedPaise: TOTAL, refundOwedSince: new Date() });
        await base.order.update({ where: { id: order.orderId }, data: { status: 'DELIVERED' } });
        return order;
      },
      end: ({ orderId }) =>
        orders.adminRecordManualRefund(orderId, 'admin', { amountPaise: TOTAL, method: 'UPI', reference: 'UTR1' }, 'key-1'),
      status: 'REFUNDED'
    }
  ];

  it.each(cases)('$name: the coupon can be used again, once, also when it is repeated', async ({ order, end, status }) => {
    const ended = await order();
    expect(await couponOf(ended)).toEqual({ usesCount: USES_BEFORE, usages: 1 });

    await end(ended);
    expect(await statusOf(ended)).toBe(status);
    expect(await couponOf(ended)).toEqual({ usesCount: USES_BEFORE - 1, usages: 0 });

    // Refused or without effect, depending on the way it ended.
    await Promise.allSettled([end(ended)]);
    expect(await statusOf(ended)).toBe(status);
    expect(await couponOf(ended)).toEqual({ usesCount: USES_BEFORE - 1, usages: 0 });
  });

  it.each<[string, (order: TestOrder) => Promise<unknown>]>([
    ['the customer cancels', ({ orderId }) => orders.cancelMyOrder(userId, orderId)],
    ['the courier reports the parcel cancelled', courierReportsCancelled],
    ['"Check courier" finds the parcel cancelled', checkCourier]
  ])('%s after a part refund: the rest of the money is sent back', async (_name, cancel) => {
    const order = await withParcel(await orderWithCoupon('PREPAID', { status: 'PARTIALLY_REFUNDED', refundedAmountPaise: 400 }));

    await cancel(order);
    expect(await statusOf(order)).toBe('CANCELLED');
    const refunds = await jobRows(order.orderId, { queueName: 'refunds' });
    expect(refunds.map(({ jobName }) => jobName)).toEqual(['initiate-razorpay-refund']);

    const [{ jobId, jobName, payload }] = refunds as [(typeof refunds)[number]];
    await refundJob({ id: jobId, name: jobName, data: payload, opts: { attempts: 3 }, attemptsMade: 0 });
    expect(sentRefunds).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerPaymentId: `pay_${order.number}`, amount: 600 }));
  });
});
