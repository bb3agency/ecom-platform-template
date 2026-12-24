import Fastify from 'fastify';
import { CouponType, OrderStatus, PaymentStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { OrdersService } from './orders.service';
import { cancelMyOrderSchema } from './orders.schemas';
import { MAX_COUPON_PERCENTAGE } from '@common/coupons/percentage-cap';

/**
 * Regression suite for the three money defects fixed in core 0.6.1:
 *   1. a return marked REFUNDED never refunded any money,
 *   2. customers could choose their own refund amount on cancel,
 *   3. admin item edits rewrote a paid order's total with no money movement.
 */

type OutboxRow = { queueName: string; jobName: string; payload: Record<string, unknown>; jobId?: string };
type HistoryRow = { orderId: string; fromStatus: string; toStatus: string; triggeredBy: string; note: string };

// --------------------------------------------------------------------------------------
// Defect 1 — return refunds
// --------------------------------------------------------------------------------------

function buildReturnHarness(opts: {
  returnStatus: string;
  paymentMode?: 'PREPAID' | 'COD';
  payment?: {
    status: PaymentStatus;
    providerPaymentId: string | null;
    amount: number;
    refundedAmountPaise: number;
    refundPendingAmountPaise: number;
  } | null;
  discountAmount?: number;
}) {
  const outbox: OutboxRow[] = [];
  const history: HistoryRow[] = [];

  // Two lines of 2 × ₹100 and 1 × ₹100. subtotal 30000, shipping 5000, discount 3000.
  const orderItems = [
    { id: 'oi_1', quantity: 2, unitPrice: 10000, variantId: 'variant_1' },
    { id: 'oi_2', quantity: 1, unitPrice: 10000, variantId: 'variant_2' }
  ];

  const returnRow = {
    id: 'rr_1',
    orderId: 'order_1',
    status: opts.returnStatus,
    // One unit of the first line only — a PARTIAL return.
    items: [{ orderItemId: 'oi_1', quantity: 1 }]
  };

  const refundedRow = {
    id: 'rr_1',
    orderId: 'order_1',
    status: 'REFUNDED',
    adminNote: 'ok [admin:admin_1]',
    updatedAt: new Date()
  };

  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    returnRequest: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: vi.fn().mockResolvedValue(refundedRow)
    },
    orderItem: {
      findMany: vi.fn().mockResolvedValue(orderItems.map((i) => ({ id: i.id, variantId: i.variantId, quantity: i.quantity })))
    },
    order: {
      findUnique: vi.fn().mockResolvedValue({ status: OrderStatus.DELIVERED })
    },
    orderStatusHistory: {
      create: vi.fn(async (args: { data: HistoryRow }) => {
        history.push(args.data);
        return args.data;
      })
    },
    inventory: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue({ quantity: 5, lowStockThreshold: 0, lowStockAlerted: false })
    },
    inventoryAdjustment: { findUnique: async () => null, create: vi.fn().mockResolvedValue({ id: 'adj_1' }) },
    // The debt is recorded from a fresh read of the payment inside the transaction.
    payment: {
      findUnique: vi.fn(async () =>
        opts.payment === null
          ? null
          : {
              id: 'pay_row',
              refundOwedPaise: 0,
              ...(opts.payment ?? {
                status: PaymentStatus.CAPTURED,
                providerPaymentId: 'pay_1',
                amount: 32000,
                refundedAmountPaise: 0,
                refundPendingAmountPaise: 0
              })
            }
      ),
      updateMany: vi.fn().mockResolvedValue({ count: 1 })
    },
    // Only here: the refund job and the message are saved in the transaction of the return.
    outboxMessage: {
      create: vi.fn(async (args: { data: OutboxRow }) => {
        outbox.push(args.data);
        return args.data;
      })
    }
  };

  const fastify = {
    prisma: {
      returnRequest: {
        findUnique: vi.fn().mockResolvedValue(returnRow)
      },
      // The service calls order.findUnique twice with different selects: once to price the
      // refund, once to find the customer's contact details.
      order: {
        findUnique: vi.fn(async (args: { select?: Record<string, unknown> }) => {
          if (args.select && 'orderNumber' in args.select) {
            return { orderNumber: 'ORD-1', user: { email: 'c@example.com', phone: null } };
          }
          return {
            id: 'order_1',
            status: OrderStatus.DELIVERED,
            paymentMode: opts.paymentMode ?? 'PREPAID',
            subtotal: 30000,
            discountAmount: opts.discountAmount ?? 3000,
            items: orderItems.map((i) => ({
              id: i.id,
              quantity: i.quantity,
              unitPrice: i.unitPrice,
              totalPrice: i.unitPrice * i.quantity
            })),
            payment:
              opts.payment === undefined
                ? {
                    status: PaymentStatus.CAPTURED,
                    providerPaymentId: 'pay_1',
                    amount: 32000,
                    refundedAmountPaise: 0,
                    refundPendingAmountPaise: 0
                  }
                : opts.payment
          };
        })
      },
      user: { findUnique: vi.fn().mockResolvedValue({ email: 'ops@example.com' }) },
      $transaction: vi.fn(async (fn: (arg: unknown) => Promise<unknown>) => fn(tx))
    },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    queues: {},
    redis: null
  } as unknown as FastifyInstance;

  const messages = () => outbox.filter((row) => row.queueName === 'notifications');
  return { fastify, service: new OrdersService(fastify), outbox, history, messages, tx };
}

function refundJobs(outbox: OutboxRow[]) {
  return outbox.filter((row) => row.jobName === 'initiate-razorpay-refund');
}

describe('adminUpdateReturnRequest — refund on REFUNDED (defect 1)', () => {
  it('refunds exactly the returned lines, net of their pro-rata discount and never shipping', async () => {
    const { service, outbox } = buildReturnHarness({ returnStatus: 'PICKED_UP' });

    await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED', adminNote: 'ok' });

    const jobs = refundJobs(outbox);
    expect(jobs).toHaveLength(1);
    // 1 × 10000 returned, minus round(10000 × 3000 / 30000) = 1000 of apportioned discount.
    // Shipping (5000) is NOT refunded, and the other 20000 of unreturned goods is untouched.
    expect(jobs[0]!.payload).toMatchObject({
      orderId: 'order_1',
      refundAmountPaise: 9000,
      initiatedBy: 'ADMIN'
    });
    expect(jobs[0]!.queueName).toBe('refunds');
  });

  it('uses a deterministic jobId keyed on the return request', async () => {
    const { service, outbox } = buildReturnHarness({ returnStatus: 'PICKED_UP' });

    await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });

    // Colons are sanitized to hyphens by writeOutboxMessage (BullMQ forbids them).
    expect(refundJobs(outbox)[0]!.jobId).toBe('initiate-razorpay-refund-return-rr_1');
  });

  it('writes an order status-history row for the refund, like every other refund path', async () => {
    const { service, history } = buildReturnHarness({ returnStatus: 'PICKED_UP' });

    await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });

    const row = history.find((h) => h.note.includes('Return refund requested'));
    expect(row).toBeDefined();
    expect(row!.note).toContain('9000 paise');
    // A refund event is not a status change.
    expect(row!.fromStatus).toBe(row!.toStatus);
  });

  it('tells the customer the refund is genuinely on its way', async () => {
    const { service, messages } = buildReturnHarness({ returnStatus: 'PICKED_UP' });

    await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });

    const data = messages()[0]!.payload['data'] as { returnStatusLine: string };
    expect(data.returnStatusLine).toContain('refund approved and sent to your bank');
  });

  it('re-saving an already-REFUNDED return does not refund a second time', async () => {
    const { service, outbox, history } = buildReturnHarness({ returnStatus: 'REFUNDED' });

    await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });

    // The status CAS only runs on a real transition, so the no-op re-save plans no refund
    // at all — and even if it reached the queue, the deterministic jobId and the worker's
    // CAS gate would collapse it.
    expect(refundJobs(outbox)).toHaveLength(0);
    expect(history).toHaveLength(0);
  });

  it('does not refund on APPROVED or PICKED_UP — only the terminal step moves money', async () => {
    for (const [from, to] of [
      ['REQUESTED', 'APPROVED'],
      ['APPROVED', 'PICKED_UP']
    ] as const) {
      const { service, outbox } = buildReturnHarness({ returnStatus: from });
      await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: to });
      expect(refundJobs(outbox)).toHaveLength(0);
    }
  });

  it('a COD return does not pretend to refund — it records an explicit manual refund owed', async () => {
    const { service, outbox, history, messages } = buildReturnHarness({
      returnStatus: 'PICKED_UP',
      paymentMode: 'COD',
      payment: {
        status: PaymentStatus.CAPTURED,
        // A COD capture is cash at the door: there is no provider payment to reverse.
        providerPaymentId: null,
        amount: 32000,
        refundedAmountPaise: 0,
        refundPendingAmountPaise: 0
      }
    });

    await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });

    expect(refundJobs(outbox)).toHaveLength(0);

    const owed = history.find((h) => h.note.startsWith('Refund still owed'));
    expect(owed).toBeDefined();
    expect(owed!.note).toContain('9000 paise');
    expect(owed!.note).toContain('collect-on-delivery');
    expect(owed!.note).toContain('Refund the customer manually');

    // And the customer is told the truth instead of "5-7 business days".
    const data = messages()[0]!.payload['data'] as { returnStatusLine: string };
    expect(data.returnStatusLine).toContain('our team will contact you');
    expect(data.returnStatusLine).not.toContain('5-7 business days');
  });

  it('says there is nothing to refund when the discount made the returned item free (JREF-7)', async () => {
    const { service, outbox, history, messages } = buildReturnHarness({ returnStatus: 'PICKED_UP', discountAmount: 30000 });

    await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });

    expect(refundJobs(outbox)).toHaveLength(0);
    expect(history.map((row) => row.note)).toEqual([
      'Return completed for return request rr_1 — nothing to refund: the discount made these items free. [admin:admin_1]'
    ]);
    const data = messages()[0]!.payload['data'] as { returnStatusLine: string };
    expect(data.returnStatusLine).toBe(
      'return completed — there is nothing to refund, because the discount made these items free'
    );
  });

  it('asks for no further refund when the whole payment was already refunded', async () => {
    const { service, outbox, history } = buildReturnHarness({
      returnStatus: 'PICKED_UP',
      payment: {
        status: PaymentStatus.REFUNDED,
        providerPaymentId: 'pay_1',
        amount: 32000,
        refundedAmountPaise: 32000,
        refundPendingAmountPaise: 0
      }
    });

    await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });

    expect(refundJobs(outbox)).toHaveLength(0);
    expect(history.some((h) => h.note.startsWith('Refund still owed'))).toBe(false);
    expect(history.some((h) => h.note.startsWith('Return completed'))).toBe(true);
  });
});

// --------------------------------------------------------------------------------------
// Defect 2 — customer cancel refund amount
// --------------------------------------------------------------------------------------

function buildCancelHarness() {
  const outbox: OutboxRow[] = [];
  const order = {
    id: 'order_1',
    orderNumber: 'ORD-1',
    userId: 'user_1',
    status: OrderStatus.CONFIRMED,
    shippingAddress: { fullName: 'T', phone: '9', line1: 'L', city: 'C', state: 'S', pincode: '560001' },
    subtotal: 100000,
    shippingCharge: 0,
    discountAmount: 0,
    total: 100000,
    notes: null,
    paymentMode: 'PREPAID',
    createdAt: new Date(),
    updatedAt: new Date(),
    user: { email: 'c@example.com', phone: '9' },
    items: [{ variantId: 'variant_1', quantity: 1 }],
    statusHistory: [],
    payment: {
      status: PaymentStatus.CAPTURED,
      providerPaymentId: 'pay_1',
      amount: 100000,
      refundedAmountPaise: 0,
      refundPendingAmountPaise: 0
    },
    shipment: null
  };

  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    order: {
      findFirst: vi.fn().mockResolvedValue(order),
      update: vi.fn().mockResolvedValue({ id: 'order_1' }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: vi.fn().mockResolvedValue({ ...order, status: OrderStatus.CANCELLED })
    },
    orderStatusHistory: { create: vi.fn().mockResolvedValue(undefined), findFirst: vi.fn().mockResolvedValue(null) },
    inventory: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue({ quantity: 5, lowStockThreshold: 0, lowStockAlerted: false })
    },
    inventoryAdjustment: { findUnique: async () => null, create: vi.fn().mockResolvedValue({ id: 'adj_1' }) },
    couponUsage: { findMany: vi.fn().mockResolvedValue([]), delete: vi.fn().mockResolvedValue(undefined) },
    storeSettings: { findUnique: vi.fn().mockResolvedValue({ cancellationWindowHours: 24 }) },
    outboxMessage: {
      create: vi.fn(async (args: { data: OutboxRow }) => {
        outbox.push(args.data);
        return args.data;
      })
    }
  };

  const fastify = {
    prisma: {
      $transaction: vi.fn(async (fn: (arg: unknown) => Promise<unknown>) => fn(tx))
    },
    queues: { notifications: { add: vi.fn() }, orderProcessing: { add: vi.fn() } },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    redis: null
  } as unknown as FastifyInstance;

  return { fastify, service: new OrdersService(fastify), outbox };
}

describe('customer cancel refund amount (defect 2)', () => {
  it('refunds the FULL refundable amount — no amount is sent to the refunds worker', async () => {
    const { service, outbox } = buildCancelHarness();

    await service.cancelMyOrder('user_1', 'order_1', { reason: 'Changed my mind' });

    const jobs = refundJobs(outbox);
    expect(jobs).toHaveLength(1);
    // An absent refundAmountPaise is the worker's contract for "the whole refundable
    // balance". The old body let the customer send `1` here and keep the order cancelled.
    expect(jobs[0]!.payload).not.toHaveProperty('refundAmountPaise');
    expect(jobs[0]!.payload).toMatchObject({ orderId: 'order_1', initiatedBy: 'CUSTOMER' });
    expect(jobs[0]!.jobId).toBe('initiate-razorpay-refund-order_1-full-cancelled');
  });

  it('the customer cancel schema no longer declares refundAmountPaise at all', () => {
    const body = cancelMyOrderSchema.body as {
      additionalProperties: boolean;
      properties: Record<string, unknown>;
    };
    expect(body.additionalProperties).toBe(false);
    expect(Object.keys(body.properties)).toEqual(['reason']);
  });

  it('a cancel body that still sends refundAmountPaise never reaches the handler with it', async () => {
    // Fastify's Ajv runs with `removeAdditional: true`, so `additionalProperties: false`
    // STRIPS the undeclared field rather than 400ing. Either way the amount cannot reach
    // the service — which is the property that matters. (The service signature no longer
    // accepts one either, so this is belt and braces.)
    const seen: Array<Record<string, unknown>> = [];
    const app = Fastify();
    app.post('/api/v1/orders/:id/cancel', { schema: { body: cancelMyOrderSchema.body } }, async (request) => {
      seen.push(request.body as Record<string, unknown>);
      return { ok: true };
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/orders/order_1/cancel',
      payload: { reason: 'Changed my mind', refundAmountPaise: 1 }
    });

    expect(response.statusCode).toBe(200);
    expect(seen[0]).toEqual({ reason: 'Changed my mind' });
    expect(seen[0]).not.toHaveProperty('refundAmountPaise');

    await app.close();
  });
});

// --------------------------------------------------------------------------------------
// Defect 3 — admin item edits on a paid order
// --------------------------------------------------------------------------------------

function buildItemEditHarness(
  payment: { id: string; status: PaymentStatus; amount: number } | null,
  paymentMode: 'COD' | 'PREPAID' = 'COD'
) {
  const paymentUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
  const orderUpdate = vi.fn().mockResolvedValue(undefined);
  const historyCreate = vi.fn().mockResolvedValue(undefined);
  const order = {
    id: 'order_1',
    status: OrderStatus.CONFIRMED,
    paymentMode,
    subtotal: 20000,
    shippingCharge: 5000,
    discountAmount: 0,
    total: 25000,
    payment,
    items: [{ id: 'item_1', variantId: 'variant_1', quantity: 2, unitPrice: 10000, totalPrice: 20000 }]
  };

  const tx = {
    orderItem: {
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { quantity: number; totalPrice: number } }) => ({
        id: where.id,
        quantity: data.quantity,
        unitPrice: 10000,
        totalPrice: data.totalPrice
      }))
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
    order: { findUnique: vi.fn().mockResolvedValue(order), update: orderUpdate },
    payment: { updateMany: paymentUpdateMany },
    orderStatusHistory: { create: historyCreate, findFirst: vi.fn().mockResolvedValue({ id: 'hist_deducted' }) },
    outboxMessage: { create: vi.fn().mockResolvedValue({}) },
    inventory: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue({ quantity: 9, lowStockThreshold: 0, lowStockAlerted: false })
    },
    inventoryAdjustment: { findUnique: async () => null, create: vi.fn().mockResolvedValue({ id: 'adj_1' }) }
  };

  const fastify = {
    prisma: {
      order: { findUnique: vi.fn().mockResolvedValue(order), update: orderUpdate },
      user: { findUnique: vi.fn().mockResolvedValue({ email: 'ops@example.com' }) },
      $transaction: vi.fn(async (fn: (arg: unknown) => Promise<unknown>) => fn(tx))
    },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    redis: null
  } as unknown as FastifyInstance;

  return { service: new OrdersService(fastify), paymentUpdateMany, orderUpdate, historyCreate };
}

describe('adminUpdateOrderItems on a paid order (defect 3)', () => {
  for (const status of [PaymentStatus.CAPTURED, PaymentStatus.PARTIALLY_REFUNDED, PaymentStatus.REFUNDED]) {
    it(`refuses the edit with ORDER_PAYMENT_CAPTURED when the payment is ${status}`, async () => {
      const { service, orderUpdate, paymentUpdateMany } = buildItemEditHarness({
        id: 'pay_1',
        status,
        amount: 25000
      });

      await expect(
        service.adminUpdateOrderItems('admin_1', 'order_1', [{ orderItemId: 'item_1', quantity: 1 }])
      ).rejects.toMatchObject({ code: 'ORDER_PAYMENT_CAPTURED', statusCode: 409 });

      // Nothing was written: no new total, no silent divergence from payment.amount.
      expect(orderUpdate).not.toHaveBeenCalled();
      expect(paymentUpdateMany).not.toHaveBeenCalled();
    });
  }

  it('allows the edit when nothing is captured yet and keeps payment.amount in step', async () => {
    const { service, paymentUpdateMany, historyCreate } = buildItemEditHarness({
      id: 'pay_1',
      status: PaymentStatus.CREATED,
      amount: 25000
    });

    // COD/unpaid order: 2 → 1 unit. subtotal 10000 + shipping 5000 = total 15000.
    const result = await service.adminUpdateOrderItems('admin_1', 'order_1', [
      { orderItemId: 'item_1', quantity: 1 }
    ]);

    expect(result.subtotal).toBe(10000);
    expect(result.total).toBe(15000);
    // The invariant: order.total and payment.amount can never silently disagree.
    expect(paymentUpdateMany).toHaveBeenCalledWith({
      where: { id: 'pay_1', status: { notIn: [PaymentStatus.CAPTURED, PaymentStatus.PARTIALLY_REFUNDED, PaymentStatus.REFUNDED] } },
      data: { amount: 15000 }
    });
    expect(historyCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        triggeredBy: 'ADMIN',
        note: 'Items updated by admin — order total ₹250 → ₹150 [admin:admin_1]'
      })
    });
  });

  it('leaves the amount of an unpaid online payment as its Razorpay order has it', async () => {
    const { service, orderUpdate, paymentUpdateMany } = buildItemEditHarness(
      { id: 'pay_1', status: PaymentStatus.CREATED, amount: 25000 },
      'PREPAID'
    );

    await service.adminUpdateOrderItems('admin_1', 'order_1', [{ orderItemId: 'item_1', quantity: 1 }]);

    // The two now differ, which makes initiatePayment create a Razorpay order for the new total.
    expect(orderUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { subtotal: 10000, total: 15000 } }));
    expect(paymentUpdateMany).not.toHaveBeenCalled();
  });

  it('still works on an order with no payment row at all', async () => {
    const { service, paymentUpdateMany } = buildItemEditHarness(null);

    const result = await service.adminUpdateOrderItems('admin_1', 'order_1', [
      { orderItemId: 'item_1', quantity: 3 }
    ]);

    expect(result.total).toBe(35000);
    expect(paymentUpdateMany).not.toHaveBeenCalled();
  });
});

// --------------------------------------------------------------------------------------
// Stored PERCENTAGE_OFF value above the cap — ORDER-CREATION apply site
// Mirrors cart.service.shipping-quote-fingerprint.test.ts. The cart previews the
// discount; this site writes the order total, so a corrupt row reaching only the cart
// clamp would still give the order away at checkout.
// --------------------------------------------------------------------------------------

type PrivateOrdersService = {
  calculateOrderDiscount: (
    subtotal: number,
    coupon: unknown,
    items: Array<{
      priceSnapshot: number;
      quantity: number;
      variant: { productId: string; product: { categoryId: string } };
    }>
  ) => number;
};

describe('calculateOrderDiscount — stored percentage above the cap', () => {
  const orderItems = [
    { priceSnapshot: 100000, quantity: 1, variant: { productId: 'p1', product: { categoryId: 'c1' } } }
  ];

  function buildDiscountHarness() {
    const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
    const fastify = { prisma: {}, log, redis: null } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    return { log, priv: service as unknown as PrivateOrdersService };
  }

  it('clamps a pre-existing value of 500 instead of zeroing the order total', () => {
    const h = buildDiscountHarness();

    const discount = h.priv.calculateOrderDiscount(
      100000,
      { id: 'coupon_bad', code: 'OOPS', type: CouponType.PERCENTAGE_OFF, value: 500, applicableTo: null },
      orderItems
    );

    // Before the fix this returned the full 100000 — a free order at checkout.
    expect(discount).toBe(99000);
    expect(discount).toBeLessThan(100000);
    expect(100000 - discount).toBeGreaterThan(0);
    // Loud, not silent: log.error emails Ops/Admin so the corrupt row reaches a human.
    expect(h.log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        couponId: 'coupon_bad',
        couponCode: 'OOPS',
        storedValue: 500,
        appliedPercentage: MAX_COUPON_PERCENTAGE,
        maxPercentage: MAX_COUPON_PERCENTAGE
      }),
      expect.stringContaining('above the percentage cap')
    );
  });

  it('clamps exactly 100 — the value a confused admin actually lands on', () => {
    const h = buildDiscountHarness();

    const discount = h.priv.calculateOrderDiscount(
      100000,
      { id: 'coupon_100', code: 'HUNDRED', type: CouponType.PERCENTAGE_OFF, value: 100, applicableTo: null },
      orderItems
    );

    expect(discount).toBe(99000);
    expect(h.log.error).toHaveBeenCalled();
  });

  it('leaves a healthy percentage coupon exactly as it was', () => {
    const h = buildDiscountHarness();

    const discount = h.priv.calculateOrderDiscount(
      100000,
      { id: 'coupon_ok', code: 'SAVE20', type: CouponType.PERCENTAGE_OFF, value: 20, applicableTo: null },
      orderItems
    );

    expect(discount).toBe(20000);
    expect(h.log.error).not.toHaveBeenCalled();
  });

  it('does not touch FLAT_AMOUNT_OFF, whose value is paise and is clamped to the subtotal', () => {
    const h = buildDiscountHarness();

    const discount = h.priv.calculateOrderDiscount(
      100000,
      { id: 'coupon_flat', code: 'FREE', type: CouponType.FLAT_AMOUNT_OFF, value: 500000, applicableTo: null },
      orderItems
    );

    // A genuine free cart stays expressible as a large FLAT_AMOUNT_OFF.
    expect(discount).toBe(100000);
    expect(h.log.error).not.toHaveBeenCalled();
  });
});
