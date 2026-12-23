import { OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { adminCancelOrderSchema } from './orders.schemas';
import { buildRefundOwed } from './refund-owed';
import { OrdersService } from './orders.service';

/**
 * Findings 4 and 5, and the recorded refund debt. The payment row is a real (in-memory) row
 * whose updateMany honours its WHERE, so a guard that is missing from the query fails here.
 */
type PaymentRow = {
  id: string;
  orderId: string;
  providerPaymentId: string | null;
  status: PaymentStatus;
  amount: number;
  refundedAmountPaise: number;
  refundPendingAmountPaise: number;
  refundOwedPaise: number;
  refundOwedSince: Date | null;
};

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, cond]) => {
    const value = row[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as { gte?: number; in?: unknown[] };
      if (c.gte !== undefined) return (value as number) >= c.gte;
      if (c.in !== undefined) return c.in.includes(value);
      throw new Error(`unsupported condition on ${key}`);
    }
    return value === cond;
  });
}

function apply(row: Record<string, unknown>, data: Record<string, unknown>): void {
  for (const [key, change] of Object.entries(data)) {
    const c = change as { increment?: number; decrement?: number } | null;
    if (c && typeof c === 'object' && !(change instanceof Date)) {
      row[key] = (row[key] as number) + (c.increment ?? 0) - (c.decrement ?? 0);
    } else {
      row[key] = change;
    }
  }
}

function build(
  opts: {
    status?: OrderStatus;
    paymentMode?: 'COD' | 'PREPAID';
    provider?: 'LOCAL' | 'SHIPROCKET';
    payment?: Partial<PaymentRow>;
    otherReturns?: Array<{ id: string; status: string; items: Array<Record<string, unknown>> }>;
  } = {}
) {
  const cod = opts.paymentMode === 'COD';
  const payment: PaymentRow = {
    id: 'pay_row',
    orderId: 'order_1',
    providerPaymentId: cod ? null : 'pay_1',
    status: PaymentStatus.CAPTURED,
    amount: 32000,
    refundedAmountPaise: 0,
    refundPendingAmountPaise: 0,
    refundOwedPaise: 0,
    refundOwedSince: null,
    ...opts.payment
  };
  const order = {
    id: 'order_1',
    orderNumber: 'ORD-1',
    status: opts.status ?? OrderStatus.DELIVERED,
    paymentMode: opts.paymentMode ?? 'PREPAID',
    selectedShippingProvider: opts.provider ?? 'SHIPROCKET',
    subtotal: 30000,
    discountAmount: 0,
    updatedAt: new Date(0),
    items: [{ id: 'oi_1', variantId: 'v1', quantity: 3, unitPrice: 10000, totalPrice: 30000 }],
    invoice: null,
    shipment: null,
    statusHistory: [
      { id: 'h1', fromStatus: null, toStatus: 'CONFIRMED', triggeredBy: 'PREPAID_CONFIRMED', note: null, createdAt: new Date(0) }
    ]
  };
  const returnRow = {
    id: 'rr_1',
    orderId: 'order_1',
    status: 'PICKED_UP',
    items: [{ orderItemId: 'oi_1', quantity: 1 }] as Array<Record<string, unknown>>
  };
  const history: Array<{ fromStatus: string; toStatus: string; note: string }> = [];
  const outbox: Array<{ jobName: string; jobId: string; payload: Record<string, unknown> }> = [];
  const manual: Array<Record<string, unknown>> = [];
  const view = () => ({ ...order, payment: { ...payment } });

  const db = {
    $queryRaw: vi.fn(async () => []),
    order: {
      findUnique: vi.fn(async () => view()),
      findUniqueOrThrow: vi.fn(async () => view())
    },
    payment: {
      findUnique: vi.fn(async () => ({ ...payment })),
      findUniqueOrThrow: vi.fn(async () => ({ ...payment })),
      update: vi.fn(async (args: { data: Record<string, unknown> }) => {
        apply(payment, args.data);
        return { ...payment };
      }),
      updateMany: vi.fn(async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (!matches(payment, args.where)) return { count: 0 };
        apply(payment, args.data);
        return { count: 1 };
      })
    },
    manualRefund: {
      findUnique: vi.fn(async (args: { where: { idempotencyKey: string } }) =>
        manual.find((row) => row['idempotencyKey'] === args.where.idempotencyKey) ?? null
      ),
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        if (manual.some((row) => row['idempotencyKey'] === args.data['idempotencyKey'])) {
          throw new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
        }
        const row = { id: `mr_${manual.length + 1}`, ...args.data };
        manual.push(row);
        return row;
      })
    },
    orderStatusHistory: {
      create: vi.fn(async (args: { data: (typeof history)[number] }) => void history.push(args.data))
    },
    outboxMessage: {
      create: vi.fn(async (args: { data: (typeof outbox)[number] }) => void outbox.push(args.data))
    },
    returnRequest: {
      findUnique: vi.fn(async () => ({ ...returnRow })),
      findMany: vi.fn(async () => [returnRow, ...(opts.otherReturns ?? [])].filter((row) => row.status === 'REFUNDED')),
      updateMany: vi.fn(async (args: { data: Partial<typeof returnRow> }) => {
        Object.assign(returnRow, args.data);
        return { count: 1 };
      }),
      findUniqueOrThrow: vi.fn(async () => ({
        id: 'rr_1',
        orderId: 'order_1',
        status: 'REFUNDED',
        adminNote: null,
        updatedAt: new Date()
      }))
    },
    user: { findUnique: vi.fn(async () => null) },
    couponUsage: {
      findMany: vi.fn(async () => [{ id: 'cu_1', couponId: 'c_1' }]),
      delete: vi.fn(async () => undefined)
    },
    coupon: {
      findUnique: vi.fn(async () => ({ id: 'c_1', usesCount: 1 })),
      update: vi.fn(async () => undefined),
      updateMany: vi.fn(async () => ({ count: 1 }))
    },
    inventory: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () => ({ quantity: 5, lowStockThreshold: 0, lowStockAlerted: false }))
    },
    inventoryAdjustment: { findUnique: async () => null, create: vi.fn(async () => ({ id: 'adj_1' })) },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db))
  };
  const fastify = {
    prisma: db,
    queues: {},
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    redis: null
  } as unknown as FastifyInstance;
  const service = new OrdersService(fastify);
  const internals = service as unknown as Record<string, () => unknown>;
  vi.spyOn(internals, 'serializeOrder').mockReturnValue({});
  vi.spyOn(internals, 'resolveReturnRestockQuantities').mockResolvedValue(new Map());
  vi.spyOn(internals, 'updateOrderStatusWithCas').mockImplementation((async (args: { toStatus: OrderStatus }) => {
    order.status = args.toStatus;
  }) as never);
  vi.spyOn(service, 'adminGetOrderById').mockImplementation((async () => buildRefundOwed(view())) as never);
  const jobs = () => outbox.filter((row) => row.jobName === 'initiate-razorpay-refund');
  return { service, db, payment, order, history, outbox, jobs, manual };
}

const upi = (amountPaise: number, reference = 'UTR1') => ({ amountPaise, method: 'UPI' as const, reference });

describe('return refunds record the exact debt', () => {
  it('COD: owes the returned lines only, and the merchant settles it by hand', async () => {
    const h = build({ paymentMode: 'COD' });
    await h.service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });

    expect(h.payment.refundOwedPaise).toBe(10000);
    expect(h.jobs()).toHaveLength(0);

    const after = await h.service.adminRecordManualRefund('order_1', 'admin_1', upi(10000), 'k1');
    expect(after).toBeNull();
    expect(h.payment).toMatchObject({
      refundOwedPaise: 0,
      refundOwedSince: null,
      refundedAmountPaise: 10000,
      status: 'PARTIALLY_REFUNDED'
    });
    // A part refund does not end the order.
    expect(h.order.status).toBe('DELIVERED');
    expect(h.outbox.at(-1)).toMatchObject({
      jobName: 'generate-credit-note',
      payload: { orderId: 'order_1', refundAmountPaise: 10000, providerRefundId: 'manual-mr_1' }
    });
  });

  const settled = (id: string, refundPaise: number) => ({
    id,
    status: 'REFUNDED',
    items: [{ orderItemId: 'oi_1', quantity: 1, refundPaise }]
  });
  it.each([
    ['the one return', {}, [10000], ['rr_1']],
    ['the second return, after the first was paid', { otherReturns: [settled('rr_0', 7000)], payment: { refundedAmountPaise: 7000 } }, [10000], ['rr_1']],
    ['part of the debt', {}, [4000, 6000], [undefined, undefined]],
    ['a debt that is not only the return', { payment: { refundOwedPaise: 500 } }, [10500], [undefined]],
    ['a return after another refund', { payment: { refundedAmountPaise: 500 } }, [10000], [undefined]],
    ['one of two equal returns', { otherReturns: [settled('rr_0', 10000)], payment: { refundedAmountPaise: 10000 } }, [10000], [undefined]]
  ])('COD: links the credit note to the return only when that is certain (%s)', async (_label, opts, amounts, links) => {
    const h = build({ paymentMode: 'COD', ...opts });
    await h.service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });
    for (const [index, amount] of amounts.entries()) {
      await h.service.adminRecordManualRefund('order_1', 'admin_1', upi(amount), `k${index}`);
    }
    const jobs = h.outbox.filter((row) => row.jobName === 'generate-credit-note');
    expect(jobs.map((job) => job.payload['returnRequestId'])).toEqual(links);
  });

  it('prepaid: records the debt and tells the worker to pay no more than it', async () => {
    const h = build();
    await h.service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });
    expect(h.payment.refundOwedPaise).toBe(10000);
    expect(h.jobs()[0]!.payload).toMatchObject({ refundAmountPaise: 10000, recordedOwed: true });
  });

  it('never owes more than the payment can still give back', async () => {
    const h = build({ paymentMode: 'COD', payment: { refundedAmountPaise: 20000, refundOwedPaise: 9000 } });
    await h.service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });
    expect(h.payment.refundOwedPaise).toBe(12000);
  });
});

describe('a return on an order whose money is already accounted for', () => {
  const complete = async (opts: Parameters<typeof build>[0]) => {
    const h = build(opts);
    // The customer is told what happens to the money.
    Object.assign(h.order, { user: { email: 'c@example.com', phone: null } });
    await h.service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });
    const sent = h.outbox.find((row) => row.jobName === 'send-primary')!.payload as { data: { returnStatusLine: string } };
    return { h, note: h.history.at(-1)!.note, line: sent.data.returnStatusLine };
  };

  it.each<[string, { paymentMode?: 'COD'; payment: Partial<PaymentRow> }]>([
    ['COD, all of it already owed', { paymentMode: 'COD', payment: { refundOwedPaise: 32000 } }],
    [
      'COD, all of it already paid back',
      { paymentMode: 'COD', payment: { status: PaymentStatus.REFUNDED, refundedAmountPaise: 32000 } }
    ],
    ['prepaid, all of it already owed', { payment: { refundOwedPaise: 32000 } }],
    ['prepaid, all of it with the provider', { payment: { refundOwedPaise: 32000, refundPendingAmountPaise: 32000 } }]
  ])('asks nobody to refund again: %s', async (_label, opts) => {
    const { h, note, line } = await complete(opts);
    expect(h.payment.refundOwedPaise).toBe(opts.payment.refundOwedPaise ?? 0);
    expect(h.jobs()).toHaveLength(0);
    expect(note).toMatch(/^Return completed .*nothing more to refund/);
    expect(line).toMatch(/covered by the refund already recorded/);
  });

  it('names only the amount this return added', async () => {
    const { note, line } = await complete({ paymentMode: 'COD', payment: { refundOwedPaise: 28000 } });
    expect(note).toMatch(/^Refund still owed \(4000 paise\).*Refund the customer manually/);
    expect(line).toMatch(/our team will contact you/);
  });

  it('still asks a person to look when the money was never recorded as collected', async () => {
    const { note } = await complete({ paymentMode: 'COD', payment: { status: PaymentStatus.CREATED } });
    expect(note).toMatch(/^Refund still owed \(10000 paise\)/);
  });
});

describe('adminRecordManualRefund', () => {
  it('concurrent calls cannot record more than is owed', async () => {
    const h = build({ paymentMode: 'COD', payment: { refundOwedPaise: 10000 } });
    const results = await Promise.allSettled([
      h.service.adminRecordManualRefund('order_1', 'a', upi(10000), 'k1'),
      h.service.adminRecordManualRefund('order_1', 'a', upi(10000), 'k2'),
      h.service.adminRecordManualRefund('order_1', 'a', upi(1), 'k3')
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(h.payment.refundedAmountPaise).toBeLessThanOrEqual(10000);
    expect(h.payment.refundOwedPaise).toBeGreaterThanOrEqual(0);
  });

  it('returns the first result for a repeated key and refuses the key with other details', async () => {
    const h = build({ paymentMode: 'COD', payment: { refundOwedPaise: 10000 } });
    await h.service.adminRecordManualRefund('order_1', 'a', upi(4000), 'k1');
    await h.service.adminRecordManualRefund('order_1', 'a', upi(4000), 'k1');
    expect(h.payment.refundedAmountPaise).toBe(4000);
    await expect(h.service.adminRecordManualRefund('order_1', 'a', upi(5000), 'k1')).rejects.toMatchObject({
      statusCode: 409
    });
  });

  it('marks the order refunded once everything was paid back', async () => {
    const h = build({ paymentMode: 'COD', payment: { refundOwedPaise: 32000 } });
    await h.service.adminRecordManualRefund('order_1', 'admin_1', upi(32000, 'UTR 9'), 'k1');
    expect(h.payment.status).toBe('REFUNDED');
    expect(h.order.status).toBe('REFUNDED');
    expect(h.history.at(-1)).toMatchObject({
      fromStatus: 'DELIVERED',
      toStatus: 'REFUNDED',
      note: 'Refund paid outside the gateway (32000 paise) by upi — ref UTR 9 [admin:admin_1]'
    });
  });

  it.each([
    ['an online payment', { payment: { refundOwedPaise: 10000 } }],
    ['a COD order that owes nothing', { paymentMode: 'COD' as const }],
    ['COD cash that was never collected', { paymentMode: 'COD' as const, payment: { refundOwedPaise: 10000, status: PaymentStatus.CREATED } }]
  ])('refuses %s', async (_label, opts) => {
    const h = build(opts);
    await expect(h.service.adminRecordManualRefund('order_1', 'a', upi(100), 'k1')).rejects.toMatchObject({
      statusCode: 409
    });
    expect(h.payment.refundedAmountPaise).toBe(0);
  });
});

describe('adminUpdateOrderStatus refunds', () => {
  const refund = (refundAmountPaise?: number) => ({
    status: OrderStatus.REFUNDED,
    ...(refundAmountPaise !== undefined ? { refundAmountPaise } : {})
  });

  it.each([OrderStatus.SHIPPED, OrderStatus.OUT_FOR_DELIVERY])(
    'refuses a full refund of a %s order, which could never become REFUNDED (finding 5)',
    async (status) => {
      for (const amount of [undefined, 32000]) {
        const h = build({ status });
        await expect(h.service.adminUpdateOrderStatus('order_1', refund(amount))).rejects.toMatchObject({
          statusCode: 409
        });
        expect(h.jobs()).toHaveLength(0);
        expect(h.payment.refundOwedPaise).toBe(0);
      }
    }
  );

  it('SHIPPED to CANCELLED refunds, restocks and releases the coupon, like Cancel order does (finding 4)', async () => {
    const h = build({ status: OrderStatus.SHIPPED });
    await h.service.adminUpdateOrderStatus('order_1', { status: OrderStatus.CANCELLED });
    expect(h.jobs()).toHaveLength(1);
    expect(h.db.inventory.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ quantity: { increment: 3 } }) })
    );
    expect(h.db.couponUsage.delete).toHaveBeenCalled();
  });

  it('allows a part refund while the parcel travels, and records it', async () => {
    const h = build({ status: OrderStatus.SHIPPED });
    await h.service.adminUpdateOrderStatus('order_1', refund(500));
    expect(h.payment.refundOwedPaise).toBe(500);
    expect(h.jobs()[0]!.payload).toMatchObject({ refundAmountPaise: 500, recordedOwed: true });
  });

  it('refuses a second refund until the first one is finished', async () => {
    const h = build();
    await h.service.adminUpdateOrderStatus('order_1', refund(500));
    await expect(h.service.adminUpdateOrderStatus('order_1', refund(500))).rejects.toMatchObject({ statusCode: 409 });
    expect(h.payment.refundOwedPaise).toBe(500);

    // Settled: the same amount again is a new refund, so it needs its own job id.
    Object.assign(h.payment, { refundOwedPaise: 0, refundedAmountPaise: 500, status: 'PARTIALLY_REFUNDED' });
    await h.service.adminUpdateOrderStatus('order_1', refund(500));
    expect(new Set(h.jobs().map((job) => job.jobId)).size).toBe(2);
  });

  it('keeps what the admin typed with a refund or a cancellation in the history (JADM-7)', async () => {
    const h = build();
    await h.service.adminUpdateOrderStatus('order_1', { ...refund(500), note: 'One jar was broken [admin:admin_1]' });
    expect(h.history.at(-1)!.note).toBe('Refund initiated (500 paise). One jar was broken [admin:admin_1]');

    const cancelNote = async (reason?: string) => {
      const c = build({ status: OrderStatus.CONFIRMED });
      await c.service.adminCancelOrder('order_1', reason ? { reason } : undefined);
      return c.history.find((row) => row.toStatus === 'CANCELLED')!.note;
    };
    expect(await cancelNote('Out of stock [admin:admin_1]')).toBe('Cancelled by admin: Out of stock [admin:admin_1]');
    expect(await cancelNote('Cancelled by admin [admin:admin_1]')).toBe('Cancelled by admin [admin:admin_1]');
    expect(await cancelNote()).toBe('Cancelled by admin');
  });

  it('an admin cancel always sends the whole remaining balance back (JREF-8)', async () => {
    const h = build({ status: OrderStatus.CONFIRMED });
    await h.service.adminCancelOrder('order_1', { reason: 'x', refundAmountPaise: 1 } as never);
    expect(h.jobs()).toHaveLength(1);
    expect(h.jobs()[0]!.payload).not.toHaveProperty('refundAmountPaise');
    expect(adminCancelOrderSchema.body.properties).not.toHaveProperty('refundAmountPaise');
  });

  it('COD: records what is owed instead of pretending a gateway refund happened', async () => {
    const h = build({ paymentMode: 'COD' });
    await h.service.adminUpdateOrderStatus('order_1', refund());
    expect(h.payment.refundOwedPaise).toBe(32000);
    expect(h.jobs()).toHaveLength(0);
    expect(h.history.at(-1)!.note).toMatch(/^Refund still owed \(32000 paise\)/);
    expect(h.order.status).toBe('DELIVERED');
  });
});

describe('local COD order marked delivered', () => {
  const note = 'COD payment marked as collected on local delivery';
  const deliver = (h: ReturnType<typeof build>) =>
    h.service.adminUpdateOrderStatus('order_1', { status: OrderStatus.DELIVERED });
  const local = (status: PaymentStatus, payment: Partial<PaymentRow> = {}) =>
    build({
      status: OrderStatus.OUT_FOR_DELIVERY,
      paymentMode: 'COD',
      provider: 'LOCAL',
      payment: { status, ...payment }
    });

  it.each([PaymentStatus.CREATED, PaymentStatus.FAILED])('records the cash for a %s payment', async (status) => {
    const h = local(status);
    await deliver(h);
    expect(h.payment).toMatchObject({ status: 'CAPTURED', capturedAt: expect.any(Date) });
    expect(h.history.filter((row) => row.note === note)).toHaveLength(1);
  });

  it.each([PaymentStatus.PARTIALLY_REFUNDED, PaymentStatus.REFUNDED])('never turns a %s payment back into CAPTURED', async (status) => {
    const h = local(status, { refundedAmountPaise: 32000 });
    await deliver(h);
    expect(h.order.status).toBe('DELIVERED');
    expect(h.payment.status).toBe(status);
    expect(h.history.some((row) => row.note === note)).toBe(false);
  });

  it('does not record the cash twice when another path captured it after the order was read', async () => {
    const h = local(PaymentStatus.CREATED);
    const capturedAt = new Date(0);
    const stale = await h.db.order.findUnique();
    h.db.order.findUnique.mockResolvedValueOnce(stale);
    Object.assign(h.payment, { status: PaymentStatus.CAPTURED, capturedAt });
    await deliver(h);
    expect(h.payment).toMatchObject({ status: 'CAPTURED', capturedAt });
    expect(h.history.some((row) => row.note === note)).toBe(false);
  });
});

describe('adminRetryRefund', () => {
  it('retries a recorded debt with the recorded amount', async () => {
    const h = build({ payment: { refundOwedPaise: 9000, refundOwedSince: new Date(0) } });
    await h.service.adminRetryRefund('order_1', 'admin_1');
    expect(h.jobs()[0]!.payload).toMatchObject({ refundAmountPaise: 9000, recordedOwed: true });
  });

  it('refuses COD: there is no online payment to refund', async () => {
    const h = build({ paymentMode: 'COD', payment: { refundOwedPaise: 9000 } });
    await expect(h.service.adminRetryRefund('order_1', 'admin_1')).rejects.toMatchObject({ statusCode: 409 });
    expect(h.jobs()).toHaveLength(0);
  });
});
