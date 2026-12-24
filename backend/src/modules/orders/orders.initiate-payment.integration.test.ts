import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createReconciliationWorker } from '@queues/workers/reconciliation.worker';
import { OrdersService } from './orders.service';

const databaseUrl = process.env.DATABASE_URL;

/** Creates its own rows and removes them again; touches no other row. Razorpay is a stand-in. */
describe.skipIf(!databaseUrl)('paying an unpaid order again, against Postgres (T6-4)', () => {
  const unique = `initiate-${crypto.randomUUID()}`;
  const base = new PrismaClient({ datasourceUrl: databaseUrl! });
  const prisma = base.$extends({
    query: {
      // Already published, so that no running worker takes these jobs on.
      outboxMessage: { create: ({ args, query }) => query({ ...args, data: { ...args.data, status: 'PUBLISHED' } }) }
    }
  });
  /** Runs after the order has been read and before its payment is written. */
  let meanwhile: (() => Promise<unknown>) | null = null;
  const orders = new OrdersService({
    prisma,
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    checkoutRisk: { assertInitiatePaymentAllowed: async () => void (await meanwhile?.()) }
  } as unknown as FastifyInstance);
  Object.assign(orders, {
    razorpayAdapter: {
      createOrder: async ({ amount }: { amount: number }) => ({ providerOrderId: `${unique}-new`, amount, currency: 'INR' })
    }
  });
  // Chosen before setup: the cleanup below must never run with an id that is not set.
  const userId = crypto.randomUUID();
  const orderIds: string[] = [];

  /** An unpaid order of the old payment flow whose first attempt failed for `amount`. */
  const unpaidOrder = async (amount: number | null) => {
    const orderId = crypto.randomUUID();
    await base.order.create({
      data: { id: orderId, orderNumber: orderId, userId, status: 'PENDING_PAYMENT', shippingAddress: {}, subtotal: 1000, total: 1000 }
    });
    orderIds.push(orderId);
    if (amount !== null) {
      await base.payment.create({
        data: { orderId, provider: 'RAZORPAY', providerOrderId: `${orderId}-old`, amount, status: 'FAILED' }
      });
    }
    return orderId;
  };
  const paymentOf = (orderId: string) =>
    base.payment.findUniqueOrThrow({
      where: { orderId },
      select: { status: true, providerOrderId: true, providerPaymentId: true, amount: true }
    });

  beforeAll(async () => {
    await base.user.create({ data: { id: userId, email: `${unique}@test.local`, passwordHash: 'x' } });
  });

  afterAll(async () => {
    for (const orderId of orderIds) {
      await base.outboxMessage.deleteMany({ where: { payload: { path: ['payload', 'orderId'], equals: orderId } } });
    }
    for (const orderId of orderIds) {
      await base.reconciliationIssue.deleteMany({ where: { aggregateRef: { contains: orderId } } });
    }
    await base.orderStatusHistory.deleteMany({ where: { orderId: { in: orderIds } } });
    await base.payment.deleteMany({ where: { orderId: { in: orderIds } } });
    await base.order.deleteMany({ where: { id: { in: orderIds } } });
    await base.user.deleteMany({ where: { id: userId } });
    await base.$disconnect();
  });

  it.each([
    ['for the same total', 1000],
    ['after the total was changed', 900]
  ])('keeps a payment that arrives in between (%s)', async (_name, amount) => {
    const orderId = await unpaidOrder(amount);
    meanwhile = () =>
      base.payment.update({ where: { orderId }, data: { status: 'CAPTURED', providerPaymentId: `pay_${orderId}` } });
    await expect(orders.initiatePayment(userId, { orderId })).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_PAYMENT_CAPTURED'
    });
    expect(await paymentOf(orderId)).toEqual({
      status: 'CAPTURED',
      providerOrderId: `${orderId}-old`,
      providerPaymentId: `pay_${orderId}`,
      amount
    });
  });

  it.each([
    ['the same Razorpay order for the same total', 1000, 'old'],
    ['a new Razorpay order after the total was changed', 900, 'new'],
    ['a new Razorpay order when there is none yet', null, 'new']
  ])('offers %s', async (_name, amount, which) => {
    const orderId = await unpaidOrder(amount);
    meanwhile = null;
    const providerOrderId = which === 'old' ? `${orderId}-old` : `${unique}-new`;
    expect(await orders.initiatePayment(userId, { orderId })).toMatchObject({ providerOrderId, amount: 1000 });
    expect(await paymentOf(orderId)).toEqual({ status: 'CREATED', providerOrderId, providerPaymentId: null, amount: 1000 });
  });

  it.each([
    ['is left alone when the customer starts to pay it again while the check runs', true, 'PENDING_PAYMENT'],
    ['is cancelled when nothing happened', false, 'CANCELLED']
  ])('an order that waited 31 minutes %s (V8-2)', async (_name, paysAgain, expected) => {
    const orderId = await unpaidOrder(1000);
    meanwhile = null;
    await base.$executeRaw`UPDATE "Order" SET "updatedAt" = now() AT TIME ZONE 'utc' - interval '31 minutes' WHERE id = ${orderId}`;
    let read = false;
    // The check sees this one order only, and no issue of another one.
    const onlyThisOrder = base.$extends({
      query: {
        order: {
          findMany: async ({ args, query }) => {
            const rows = await query({ ...args, where: { AND: [args.where ?? {}, { id: orderId }] } });
            if (!read && paysAgain) await orders.retryPayment(userId, orderId);
            read = true;
            return rows;
          }
        },
        payment: { findMany: async () => [] },
        reconciliationIssue: { findMany: async () => [] }
      }
    });
    let run: ((job: { name: string }) => Promise<void>) | undefined;
    vi.stubEnv('RECONCILIATION_AUTO_HEAL_ISSUES', 'STALE_PENDING_PAYMENT');
    try {
      createReconciliationWorker({} as never, {
        prisma: onlyThisOrder as never,
        Worker: function (_queue: string, process: typeof run) {
          run = process;
          return { on: () => undefined };
        } as never,
        sendTechnicalFailureAlert: vi.fn(async () => undefined) as never
      });
      await run!({ name: 'run-order-lifecycle-check' });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(read).toBe(true);
    expect((await base.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(expected);
  });
});
