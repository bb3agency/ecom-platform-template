import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let failedHandler: ((job: unknown, error: Error) => void) | undefined;

const state = {
  processor: undefined as undefined | ((job: { name: string; data: unknown }) => Promise<void>),
  notificationsAdd: vi.fn(),
  // Top-level prisma, outside $transaction.
  topOrderFindUnique: vi.fn(),
  adminFindMany: vi.fn(),
  paymentFindFirst: vi.fn(),
  tx: {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    payment: {
      findFirst: vi.fn(),
      update: vi.fn()
    },
    inventory: {
      updateMany: vi.fn(),
      findUnique: vi.fn()
    },
    inventoryAdjustment: {
      findUnique: async () => null,
      create: vi.fn()
    },
    order: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn()
    },
    orderStatusHistory: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([])
    },
    coupon: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 })
    },
    couponUsage: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue(undefined),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      delete: vi.fn().mockResolvedValue(undefined)
    },
    user: {
      findMany: (args: unknown): Promise<unknown> => state.adminFindMany(args) as Promise<unknown>
    },
    cart: {
      findFirst: vi.fn().mockResolvedValue({ id: 'cart_1' })
    },
    cartReservation: {
      deleteMany: vi.fn().mockResolvedValue({ count: 1 })
    },
    // No refund job of this version has reserved anything unless a test says so.
    idempotencyRecord: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([])
    },
    invoice: {
      findUnique: vi.fn(),
      // Sequential-number scan (computeNextSequentialInvoiceNumber) — empty DB by default.
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn()
    }
  }
};

function MockWorker(_name: string, processor: (job: { name: string; data: unknown }) => Promise<void>) {
  state.processor = processor;
  return { on: (event: string, handler: (job: unknown, error: Error) => void) => { if (event === 'failed') failedHandler = handler; } };
}

const reconciliationIssue = { findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() };

function MockPrismaClient() {
  return {
    reconciliationIssue,
    $transaction<T>(fn: (tx: typeof state.tx) => Promise<T>) {
      return fn(state.tx);
    },
    payment: {
      findFirst: state.paymentFindFirst
    },
    order: {
      findUnique: state.topOrderFindUnique
    },
    user: {
      findMany: state.adminFindMany
    }
  };
}

type PaymentRow = {
  id: string;
  orderId: string;
  providerPaymentId: string | null;
  status: string;
  amount: number;
  refundedAmountPaise: number;
  refundPendingAmountPaise: number;
  refundOwedPaise: number;
  refundOwedSince: Date | null;
};

type NumericWrite = number | { increment?: number; decrement?: number };

function applyNumericWrite(current: number, write: NumericWrite | undefined): number {
  if (write === undefined) return current;
  if (typeof write === 'number') return write;
  if (typeof write.increment === 'number') return current + write.increment;
  if (typeof write.decrement === 'number') return current - write.decrement;
  return current;
}

/**
 * Installs a mutable in-memory Payment row behind tx.payment.findFirst/update so
 * the money accounting is asserted on the ROW the database ends up holding, not
 * on the arguments of a single call. Prisma atomic ops (increment/decrement) are
 * applied the way Postgres would, which is what makes the concurrency property
 * tests below meaningful.
 */
function usePaymentRow(overrides: Partial<PaymentRow> = {}): { current: PaymentRow } {
  const row: PaymentRow = {
    id: 'payment_1',
    orderId: 'order_1',
    providerPaymentId: 'pay_1',
    status: 'CAPTURED',
    amount: 100000,
    refundedAmountPaise: 0,
    refundPendingAmountPaise: 0,
    refundOwedPaise: 0,
    refundOwedSince: null,
    ...overrides
  };
  const handle = { current: row };
  state.tx.payment.findFirst.mockImplementation(async () => ({ ...handle.current }));
  state.tx.payment.update.mockImplementation(async (args: {
    data: {
      status?: string;
      providerPaymentId?: string | null;
      refundedAmountPaise?: NumericWrite;
      refundPendingAmountPaise?: NumericWrite;
      refundOwedPaise?: NumericWrite;
      refundOwedSince?: Date | null;
    };
  }) => {
    const next: PaymentRow = {
      ...handle.current,
      status: args.data.status ?? handle.current.status,
      providerPaymentId:
        args.data.providerPaymentId === undefined
          ? handle.current.providerPaymentId
          : args.data.providerPaymentId,
      refundedAmountPaise: applyNumericWrite(handle.current.refundedAmountPaise, args.data.refundedAmountPaise),
      refundPendingAmountPaise: applyNumericWrite(
        handle.current.refundPendingAmountPaise,
        args.data.refundPendingAmountPaise
      ),
      refundOwedPaise: applyNumericWrite(handle.current.refundOwedPaise, args.data.refundOwedPaise),
      refundOwedSince:
        args.data.refundOwedSince === undefined ? handle.current.refundOwedSince : args.data.refundOwedSince
    };
    handle.current = next;
    return { ...next };
  });
  return handle;
}

import { createOrderProcessingWorker } from './order-processing.worker';
import { featureFlags } from '../../src/config/feature-flags';

describe('order-processing worker error and retry behavior', () => {
  const mockConnection = {} as Parameters<typeof createOrderProcessingWorker>[0];
  let originalGstFlag: boolean;
  type QueueArg = Parameters<typeof createOrderProcessingWorker>[1];
  type InvoiceStorageArg = Parameters<typeof createOrderProcessingWorker>[3];
  type WorkerDeps = NonNullable<Parameters<typeof createOrderProcessingWorker>[6]>;
  type WorkerType = NonNullable<WorkerDeps['Worker']>;
  type PrismaType = NonNullable<WorkerDeps['PrismaClient']>;
  const mockQueue = { add: state.notificationsAdd } as unknown as QueueArg;
  const sendTechnicalFailureAlert = vi.fn().mockResolvedValue(undefined);
  const workerDeps = { Worker: MockWorker as unknown as WorkerType, PrismaClient: MockPrismaClient as unknown as PrismaType, sendTechnicalFailureAlert };
  const boot = (invoiceStorageAdapterArg?: InvoiceStorageArg) =>
    createOrderProcessingWorker(
      mockConnection,
      mockQueue,
      mockQueue,
      invoiceStorageAdapterArg,
      mockQueue,
      mockQueue,
      workerDeps
    );

  beforeEach(() => {
    originalGstFlag = featureFlags.gstInvoicing;
    featureFlags.gstInvoicing = true;
    failedHandler = undefined;
    sendTechnicalFailureAlert.mockReset();
    state.processor = undefined;
    state.paymentFindFirst.mockReset();
    state.tx.payment.findFirst.mockReset();
    state.tx.$executeRaw.mockReset();
    state.tx.$queryRaw.mockReset();
    state.tx.payment.update.mockReset();
    state.tx.inventory.updateMany.mockReset();
    state.tx.inventory.findUnique.mockReset();
    state.tx.inventory.findUnique.mockResolvedValue({
      quantity: 8,
      lowStockThreshold: 0,
      lowStockAlerted: false
    });
    state.tx.inventoryAdjustment.create.mockReset();
    state.tx.inventoryAdjustment.create.mockResolvedValue({ id: 'adj_1' });
    state.tx.order.findUnique.mockReset();
    state.tx.order.update.mockReset();
    state.tx.order.updateMany.mockReset();
    state.tx.orderStatusHistory.create.mockReset();
    state.tx.orderStatusHistory.findFirst.mockReset();
    state.tx.orderStatusHistory.findMany.mockReset();
    state.tx.orderStatusHistory.findMany.mockResolvedValue([]);
    state.tx.coupon.update.mockReset();
    state.tx.coupon.updateMany.mockReset();
    state.tx.coupon.updateMany.mockResolvedValue({ count: 1 });
    state.tx.coupon.findUnique.mockReset();
    state.tx.coupon.findUnique.mockResolvedValue({ usesCount: 2, maxUsesTotal: null, maxUsesPerUser: null });
    state.tx.couponUsage.findUnique.mockReset();
    state.tx.couponUsage.create.mockReset();
    state.tx.couponUsage.findMany.mockReset();
    state.tx.couponUsage.delete.mockReset();
    state.tx.cart.findFirst.mockReset();
    state.tx.cartReservation.deleteMany.mockReset();
    state.tx.invoice.findUnique.mockReset();
    state.tx.invoice.findMany.mockReset();
    state.tx.invoice.findMany.mockResolvedValue([]);
    state.tx.invoice.create.mockReset();
    state.notificationsAdd.mockReset();
    state.topOrderFindUnique.mockReset();
    state.adminFindMany.mockReset();
    state.adminFindMany.mockResolvedValue([]);
    state.topOrderFindUnique.mockResolvedValue(null);
    state.tx.couponUsage.findUnique.mockResolvedValue(null);
    state.tx.couponUsage.findMany.mockResolvedValue([]);
    state.tx.cart.findFirst.mockResolvedValue({ id: 'cart_1' });
    state.tx.cartReservation.deleteMany.mockResolvedValue({ count: 1 });
    state.tx.$executeRaw.mockResolvedValue(undefined);
    state.tx.$queryRaw.mockResolvedValue([{ nextval: 1n }]);
    vi.unstubAllEnvs();
    vi.stubEnv('INVOICE_STORAGE_ROOT', 'tmp/invoices');
  });

  afterEach(() => {
    featureFlags.gstInvoicing = originalGstFlag;
  });

  it('its own queues retry a job and remove finished ones', () => {
    const queues = new Map<string, { defaultJobOptions?: unknown }>();
    const QueueSpy = function (name: string, options: { defaultJobOptions?: unknown }) {
      queues.set(name, options);
      return { add: vi.fn() };
    };
    createOrderProcessingWorker(mockConnection, undefined, undefined, {} as InvoiceStorageArg, undefined, undefined, {
      ...workerDeps,
      Queue: QueueSpy as unknown as NonNullable<WorkerDeps['Queue']>
    });

    expect([...queues.keys()].sort()).toEqual(['analytics', 'notifications', 'order-processing', 'refunds']);
    for (const [name, { defaultJobOptions }] of queues) {
      expect(defaultJobOptions).toMatchObject({
        // Messages wait longer for their provider, webhooks for the database.
        attempts: name === 'notifications' || name === 'order-processing' ? 8 : 3,
        removeOnComplete: { age: expect.any(Number) },
        removeOnFail: { age: expect.any(Number) }
      });
    }
  });

  it('returns without changes when payment is missing', async () => {
    boot();
    state.tx.payment.findFirst.mockResolvedValue(null);

    await state.processor?.({
      name: 'payment-webhook',
      data: { providerOrderId: 'order_1', providerPaymentId: 'pay_1', event: 'payment.failed', payload: '{}' }
    });

    expect(state.tx.payment.update).not.toHaveBeenCalled();
    expect(state.tx.order.update).not.toHaveBeenCalled();
  });

  it('throws when payment update fails so BullMQ can retry', async () => {
    boot();
    state.tx.payment.findFirst.mockResolvedValue({
      id: 'payment_1',
      orderId: 'order_1',
      providerPaymentId: null,
      status: 'CREATED'
    });
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      status: 'PENDING_PAYMENT',
      user: {
        email: 'test@example.com',
        phone: '9999999999'
      }
    });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });
    state.tx.payment.update.mockRejectedValue(new Error('transient db error'));

    await expect(
      state.processor?.({
        name: 'payment-webhook',
        data: { providerOrderId: 'order_1', providerPaymentId: 'pay_1', event: 'payment.failed', payload: '{}' }
      })
    ).rejects.toThrow('transient db error');
  });

  it('routes deduct-inventory jobs to process-order-update enqueue', async () => {
    boot();
    state.paymentFindFirst.mockResolvedValue({
      id: 'payment_1',
      orderId: 'order_1'
    });

    await state.processor?.({
      name: 'deduct-inventory',
      data: { providerOrderId: 'order_1', providerPaymentId: 'pay_1', event: 'payment.captured', payload: '{}' }
    });

    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'process-order-update',
      expect.objectContaining({
        orderId: 'order_1',
        toStatus: 'CONFIRMED',
        triggeredBy: 'PAYMENT_WEBHOOK',
        providerPaymentId: 'pay_1',
        providerOrderId: 'order_1'
      }),
      expect.objectContaining({
        jobId: 'process-order-update-confirmed-order_1'
      })
    );
    expect(state.tx.order.updateMany).not.toHaveBeenCalled();
    expect(state.tx.inventory.updateMany).not.toHaveBeenCalled();
  });

  it('fans out AdminNewOrder to opted-in admins on their selected channels only', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      orderNumber: 'ORD-2026-00001',
      userId: 'user_1',
      status: 'PENDING_PAYMENT',
      discountAmount: 0,
      coupons: [],
      total: 45000,
      paymentMode: 'PREPAID',
      shippingAddress: { fullName: 'Dhanush Ram' },
      user: { firstName: 'Dhanush', lastName: 'Ram', email: 'customer@example.com', phone: '9999999999' },
      items: [{ variantId: 'variant_1', quantity: 1 }],
      payment: { id: 'payment_1', status: 'CREATED' }
    });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });
    state.tx.inventory.updateMany.mockResolvedValue({ count: 1 });
    state.tx.payment.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);
    // Two opted-in admins with different channels; a third opted out is not returned.
    state.adminFindMany.mockResolvedValue([
      { id: 'admin_1', email: 'a1@example.com', phone: '9888800001', orderNotificationChannels: ['EMAIL', 'WHATSAPP'] },
      { id: 'admin_2', email: 'a2@example.com', phone: null, orderNotificationChannels: ['WHATSAPP', 'SMS'] }
    ]);

    await state.processor?.({
      name: 'process-order-update',
      data: { orderId: 'order_1', toStatus: 'CONFIRMED', triggeredBy: 'PAYMENT_WEBHOOK', providerPaymentId: 'pay_1', providerOrderId: 'order_1' }
    });

    expect(state.adminFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { role: 'ADMIN', isBanned: false, orderNotificationsEnabled: true }
      })
    );
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-email',
      expect.objectContaining({
        to: 'a1@example.com',
        template: 'AdminNewOrder',
        data: expect.objectContaining({ orderNumber: 'ORD-2026-00001', customerName: 'Dhanush Ram', paymentMode: 'PREPAID' })
      }),
      expect.objectContaining({ jobId: 'admin-new-order-email-order_1-admin_1' })
    );
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-whatsapp',
      expect.objectContaining({ phone: '9888800001', template: 'AdminNewOrder' }),
      expect.objectContaining({ jobId: 'admin-new-order-whatsapp-order_1-admin_1' })
    );
    // admin_2 has no phone → WHATSAPP/SMS silently skipped, and no email selected.
    const admin2Calls = state.notificationsAdd.mock.calls.filter(
      (call) => JSON.stringify(call).includes('admin_2')
    );
    expect(admin2Calls).toHaveLength(0);
  });

  it('process-order-update confirms order, deducts inventory and enqueues side effects', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      userId: 'user_1',
      status: 'PENDING_PAYMENT',
      discountAmount: 500,
      coupons: [],
      user: { email: 'customer@example.com', phone: '9999999999' },
      items: [{ variantId: 'variant_1', quantity: 2 }],
      payment: { id: 'payment_1', status: 'CREATED' }
    });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });
    state.tx.inventory.updateMany.mockResolvedValue({ count: 1 });
    state.tx.payment.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'process-order-update',
      data: { orderId: 'order_1', toStatus: 'CONFIRMED', triggeredBy: 'PAYMENT_WEBHOOK', providerPaymentId: 'pay_1', providerOrderId: 'order_1' }
    });

    expect(state.tx.order.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'order_1',
        status: {
          in: ['PENDING_PAYMENT', 'PAYMENT_FAILED']
        }
      },
      data: { status: 'CONFIRMED' }
    });
    expect(state.tx.inventory.updateMany).toHaveBeenCalledWith({
      where: { variantId: 'variant_1', quantity: { gte: 2 } },
      data: { quantity: { decrement: 2 } }
    });
    expect(state.tx.payment.update).toHaveBeenCalled();
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'generate-invoice',
      expect.objectContaining({ orderId: 'order_1' }),
      expect.objectContaining({ jobId: 'generate-invoice-order_1' })
    );
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'record-event',
      expect.objectContaining({
        sessionId: 'order-order_1',
        eventType: 'PURCHASE'
      }),
      expect.objectContaining({ jobId: 'analytics-PURCHASE-order-order_1' })
    );
  });

  // Regression: the sale used to change Inventory.quantity with no movement row, so a
  // committed deduction had nothing explaining it. It now writes a SALE ledger row keyed
  // `sale:<orderId>:<variantId>`, which is also what makes a redelivered job a no-op.
  it('process-order-update writes a SALE ledger row for every deducted line', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_led',
      orderNumber: 'ORD-LED-1',
      userId: 'user_1',
      status: 'PENDING_PAYMENT',
      discountAmount: 0,
      coupons: [],
      user: { email: 'customer@example.com', phone: null },
      items: [
        { variantId: 'variant_b', quantity: 1 },
        { variantId: 'variant_a', quantity: 2 }
      ],
      payment: { id: 'payment_1', status: 'CREATED' }
    });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });
    state.tx.inventory.updateMany.mockResolvedValue({ count: 1 });
    state.tx.payment.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'process-order-update',
      data: { orderId: 'order_led', toStatus: 'CONFIRMED', triggeredBy: 'PAYMENT_WEBHOOK' }
    });

    const ledgerRows = state.tx.inventoryAdjustment.create.mock.calls.map(
      ([args]) => (args as { data: { variantId: string; type: string; delta: number; idempotencyKey: string } }).data
    );
    expect(ledgerRows).toEqual([
      expect.objectContaining({
        variantId: 'variant_a',
        type: 'SALE',
        delta: -2,
        actorType: 'SYSTEM',
        orderId: 'order_led',
        idempotencyKey: 'sale:order_led:variant_a'
      }),
      // Movements are applied in variantId order so concurrent multi-line orders cannot
      // deadlock against each other.
      expect.objectContaining({
        variantId: 'variant_b',
        type: 'SALE',
        delta: -1,
        idempotencyKey: 'sale:order_led:variant_b'
      })
    ]);
  });

  // Regression: the oversell guard must still refuse, and must refuse BEFORE any ledger
  // row is written, so the rolled-back transaction leaves no phantom movement.
  it('process-order-update refuses an oversell and writes no ledger row', async () => {
    boot();
    state.tx.orderStatusHistory.findFirst.mockResolvedValue(null);
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_short',
      orderNumber: 'ORD-SHORT-1',
      userId: 'user_1',
      status: 'CONFIRMED',
      discountAmount: 0,
      coupons: [],
      user: { email: 'customer@example.com', phone: null },
      items: [{ variantId: 'variant_1', quantity: 4 }],
      payment: { id: 'payment_cod_1', status: 'CREATED' }
    });
    state.tx.inventory.updateMany.mockResolvedValue({ count: 0 });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });

    await state.processor?.({
      name: 'process-order-update',
      data: { orderId: 'order_short', toStatus: 'CONFIRMED', triggeredBy: 'COD_ORDER_CREATED' }
    });

    expect(state.tx.inventoryAdjustment.create).not.toHaveBeenCalled();
    // The shortfall still auto-cancels the COD order without capturing payment.
    expect(state.tx.payment.update).not.toHaveBeenCalled();
    expect(state.tx.order.updateMany).toHaveBeenCalledWith({
      where: { id: 'order_short', status: 'CONFIRMED' },
      data: { status: 'CANCELLED' }
    });
  });

  it('process-order-update confirms order from PAYMENT_FAILED when payment succeeds', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      userId: 'user_1',
      status: 'PAYMENT_FAILED',
      discountAmount: 0,
      coupons: [],
      user: { email: 'customer@example.com', phone: '9999999999' },
      items: [{ variantId: 'variant_1', quantity: 1 }],
      payment: { id: 'payment_1', status: 'FAILED' }
    });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });
    state.tx.inventory.updateMany.mockResolvedValue({ count: 1 });
    state.tx.payment.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'process-order-update',
      data: { orderId: 'order_1', toStatus: 'CONFIRMED', triggeredBy: 'PAYMENT_WEBHOOK', providerPaymentId: 'pay_1' }
    });

    expect(state.tx.order.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'order_1',
        status: {
          in: ['PENDING_PAYMENT', 'PAYMENT_FAILED']
        }
      },
      data: { status: 'CONFIRMED' }
    });
  });

  it('process-order-update marks coupon usage only after successful payment confirmation', async () => {
    boot();
    state.tx.orderStatusHistory.findFirst.mockResolvedValue(null);
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      userId: 'user_1',
      status: 'PENDING_PAYMENT',
      discountAmount: 500,
      coupons: [{ id: 'coupon_1', usesCount: 2 }],
      user: { email: 'customer@example.com', phone: '9999999999' },
      items: [{ variantId: 'variant_1', quantity: 1 }],
      payment: { id: 'payment_1', status: 'CREATED' }
    });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });
    state.tx.inventory.updateMany.mockResolvedValue({ count: 1 });
    state.tx.payment.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'process-order-update',
      data: { orderId: 'order_1', toStatus: 'CONFIRMED', triggeredBy: 'PAYMENT_WEBHOOK', providerPaymentId: 'pay_1' }
    });

    expect(state.tx.coupon.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'coupon_1', usesCount: 2 },
      data: { usesCount: { increment: 1 } }
    });
    expect(state.tx.couponUsage.create).toHaveBeenCalledWith({
      data: {
        couponId: 'coupon_1',
        orderId: 'order_1',
        userId: 'user_1',
        discountAmount: 500
      }
    });
  });

  it('process-order-update is idempotent when prepaid order is already CONFIRMED', async () => {
    boot();
    state.tx.orderStatusHistory.findFirst.mockResolvedValue(null);
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      userId: 'user_1',
      status: 'CONFIRMED',
      coupons: [],
      user: { email: 'customer@example.com', phone: null },
      items: [{ variantId: 'variant_1', quantity: 1 }],
      payment: { id: 'payment_1', status: 'CAPTURED' }
    });

    await state.processor?.({
      name: 'process-order-update',
      data: { orderId: 'order_1', toStatus: 'CONFIRMED', triggeredBy: 'PAYMENT_WEBHOOK' }
    });

    expect(state.tx.order.updateMany).not.toHaveBeenCalled();
    expect(state.tx.inventory.updateMany).not.toHaveBeenCalled();
    expect(state.notificationsAdd).not.toHaveBeenCalledWith('generate-invoice', expect.anything(), expect.anything());
  });

  it('process-order-update runs side effects for COD orders already at CONFIRMED', async () => {
    boot();
    state.tx.orderStatusHistory.findFirst.mockResolvedValue(null);
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_cod_1',
      userId: 'user_1',
      status: 'CONFIRMED',
      coupons: [],
      user: { email: 'customer@example.com', phone: '9999999999' },
      items: [{ variantId: 'variant_1', quantity: 1 }],
      payment: { id: 'payment_cod_1', status: 'CREATED' }
    });
    state.tx.inventory.updateMany.mockResolvedValue({ count: 1 });
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'process-order-update',
      data: {
        orderId: 'order_cod_1',
        toStatus: 'CONFIRMED',
        triggeredBy: 'COD_ORDER_CREATED',
        note: 'COD order placed'
      }
    });

    expect(state.tx.order.updateMany).not.toHaveBeenCalled();
    expect(state.tx.inventory.updateMany).toHaveBeenCalledWith({
      where: { variantId: 'variant_1', quantity: { gte: 1 } },
      data: { quantity: { decrement: 1 } }
    });
    expect(state.tx.orderStatusHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderId: 'order_cod_1',
        triggeredBy: 'COD_ORDER_CREATED'
      })
    });
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'generate-invoice',
      expect.objectContaining({ orderId: 'order_cod_1' }),
      expect.objectContaining({ jobId: 'generate-invoice-order_cod_1' })
    );
  });

  it('process-order-update skips duplicate COD side-effect jobs', async () => {
    boot();
    state.tx.orderStatusHistory.findFirst.mockResolvedValue({ id: 'history_1' });
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_cod_1',
      userId: 'user_1',
      status: 'CONFIRMED',
      coupons: [],
      user: { email: 'customer@example.com', phone: null },
      items: [{ variantId: 'variant_1', quantity: 1 }],
      payment: { id: 'payment_cod_1', status: 'CREATED' }
    });

    await state.processor?.({
      name: 'process-order-update',
      data: {
        orderId: 'order_cod_1',
        toStatus: 'CONFIRMED',
        triggeredBy: 'COD_ORDER_CREATED'
      }
    });

    expect(state.tx.inventory.updateMany).not.toHaveBeenCalled();
    expect(state.notificationsAdd).not.toHaveBeenCalledWith('generate-invoice', expect.anything(), expect.anything());
  });

  // Queued after the commit, a crash in between lost them for good: the marker row was
  // already there, so every retry said "done".
  describe('the queued side effects belong to the stock transaction', () => {
    type OutboxRow = { queueName: string; jobName: string; jobId: string };
    const txWithOutbox = state.tx as typeof state.tx & { outboxMessage?: { create: ReturnType<typeof vi.fn> } };
    const useOutbox = () => {
      const create = vi.fn(async (_args: { data: OutboxRow }) => ({ id: 'outbox_1' }));
      txWithOutbox.outboxMessage = { create };
      return create;
    };
    const useOrder = (paymentMode: 'COD' | 'PREPAID', inStock = true) => {
      const payment = { id: 'payment_o', orderId: 'order_o', status: paymentMode === 'COD' ? 'CREATED' : 'CAPTURED' };
      state.tx.order.findUnique.mockResolvedValue({
        id: 'order_o',
        orderNumber: 'ORD-O',
        userId: 'user_1',
        status: 'CONFIRMED',
        discountAmount: 0,
        coupons: [],
        total: 10000,
        paymentMode,
        shippingAddress: {},
        user: { email: 'customer@example.com', phone: null },
        items: [{ variantId: 'variant_1', quantity: 1 }],
        payment
      });
      state.tx.payment.findFirst.mockResolvedValue(payment);
      state.tx.order.updateMany.mockResolvedValue({ count: 1 });
      state.tx.orderStatusHistory.findFirst.mockResolvedValue(null);
      state.tx.inventory.updateMany.mockResolvedValue({ count: inStock ? 1 : 0 });
      state.adminFindMany.mockResolvedValue([
        { id: 'admin_1', email: 'a1@example.com', phone: null, orderNotificationChannels: ['EMAIL'] }
      ]);
    };
    const run = (triggeredBy: string) =>
      state.processor?.({
        name: 'process-order-update',
        data: { orderId: 'order_o', toStatus: 'CONFIRMED', triggeredBy, providerPaymentId: 'pay_o' }
      });

    afterEach(() => {
      delete txWithOutbox.outboxMessage;
    });

    it('writes every job as an outbox row through the transaction client', async () => {
      boot();
      useOrder('COD');
      const create = useOutbox();
      await run('COD_ORDER_CREATED');
      expect(create.mock.calls.map(([{ data }]) => [data.queueName, data.jobName, data.jobId])).toEqual([
        ['notifications', 'send-primary', 'notifications-primary-order_o-OrderConfirmed'],
        ['notifications', 'send-email', 'admin-new-order-email-order_o-admin_1'],
        ['orderProcessing', 'generate-invoice', 'generate-invoice-order_o'],
        ['analytics', 'record-event', 'analytics-PURCHASE-order-order_o']
      ]);
      expect(state.notificationsAdd).not.toHaveBeenCalled();
    });

    it.each([
      [false, false],
      [true, undefined]
    ])('tells the confirmation message when the order has no delivery (deliveryEnabled %s)', async (deliveryEnabled, flag) => {
      boot();
      useOrder('PREPAID');
      const order = await state.tx.order.findUnique();
      state.tx.order.findUnique.mockResolvedValue({ ...order, deliveryEnabled });
      const create = useOutbox();
      await run('PREPAID_CONFIRMED');
      const message = create.mock.calls.map(([{ data }]) => data).find((row) => row.jobName === 'send-primary') as
        | { payload?: { data?: Record<string, unknown> } }
        | undefined;
      expect(message?.payload?.data).toMatchObject({ orderId: 'order_o' });
      expect(message?.payload?.data?.deliveryEnabled).toBe(flag);
    });

    it.each([
      ['COD', 'COD_ORDER_CREATED', [['notifications', 'send-primary']]],
      ['PREPAID', 'PREPAID_CONFIRMED', [['notifications', 'send-primary'], ['refunds', 'initiate-razorpay-refund']]]
    ] as const)('%s: an auto-cancel queues its message and refund with the cancellation', async (mode, trigger, jobs) => {
      boot();
      useOrder(mode, false);
      const create = useOutbox();
      await run(trigger);
      expect(create.mock.calls.map(([{ data }]) => [data.queueName, data.jobName])).toEqual(jobs);
      const message = create.mock.calls[0]?.[0].data as OutboxRow & { payload?: unknown };
      expect(message.payload).toMatchObject({
        template: 'OrderCancelled',
        data: { orderId: 'order_o', orderNumber: 'ORD-O' }
      });
      expect(state.notificationsAdd).not.toHaveBeenCalled();
    });

    it('fails the job when a row cannot be written, so the transaction rolls back and is retried', async () => {
      boot();
      useOrder('COD');
      useOutbox().mockRejectedValueOnce(new Error('connection lost'));
      await expect(run('COD_ORDER_CREATED')).rejects.toThrow('connection lost');
    });

    it('an admin alert that cannot be built does not stop the sale', async () => {
      boot();
      useOrder('COD');
      const create = useOutbox();
      state.adminFindMany.mockResolvedValue([{ id: 'admin_1', email: 'a1@example.com', orderNotificationChannels: 5 }]);
      await run('COD_ORDER_CREATED');
      expect(create.mock.calls.map(([{ data }]) => data.jobName)).toEqual([
        'send-primary',
        'generate-invoice',
        'record-event'
      ]);
    });
  });

  describe('born-confirmed order that moved on before its side effects ran', () => {
    type Row = { triggeredBy: string; fromStatus: string | null; toStatus: string; note?: string };
    const db = { status: 'CONFIRMED', stock: 5, history: [] as Row[] };

    /** One order over mutable state, so replays and cancels see what earlier jobs wrote. */
    const useOrder = (paymentMode: 'COD' | 'PREPAID', status: string, stock = 5) => {
      db.status = status;
      db.stock = stock;
      db.history = [{ triggeredBy: 'SYSTEM', fromStatus: null, toStatus: 'CONFIRMED' }];
      const payment = { id: 'payment_m', orderId: 'order_m', status: paymentMode === 'COD' ? 'CREATED' : 'CAPTURED' };
      const read = async () => ({
        id: 'order_m',
        orderNumber: 'ORD-M',
        userId: 'user_1',
        status: db.status,
        discountAmount: 0,
        coupons: [],
        user: { email: 'customer@example.com', phone: null },
        items: [{ variantId: 'variant_1', quantity: 2 }],
        payment
      });
      state.tx.order.findUnique.mockImplementation(read);
      state.topOrderFindUnique.mockImplementation(read);
      state.tx.payment.findFirst.mockResolvedValue(payment);
      state.tx.order.updateMany.mockImplementation(
        async (args: { where: { status: string }; data: { status: string } }) => {
          if (args.where.status !== db.status) return { count: 0 };
          db.status = args.data.status;
          return { count: 1 };
        }
      );
      state.tx.orderStatusHistory.findFirst.mockImplementation(
        async (args: { where: { triggeredBy: string } }) =>
          db.history.find((row) => row.triggeredBy === args.where.triggeredBy) ?? null
      );
      state.tx.orderStatusHistory.create.mockImplementation(async (args: { data: Row }) => {
        db.history.push(args.data);
      });
      state.tx.inventory.updateMany.mockImplementation(
        async (args: { where: { quantity?: { gte: number } }; data: { quantity: { decrement: number } } }) => {
          if (args.where.quantity && db.stock < args.where.quantity.gte) return { count: 0 };
          db.stock -= args.data.quantity.decrement;
          return { count: 1 };
        }
      );
      reconciliationIssue.findFirst.mockReset().mockResolvedValue(null);
      reconciliationIssue.create.mockReset().mockResolvedValue({ id: 'issue_1' });
    };
    const run = (triggeredBy: string) =>
      state.processor?.({
        name: 'process-order-update',
        data: { orderId: 'order_m', toStatus: 'CONFIRMED', triggeredBy, note: 'placed' }
      });
    const queued = () => state.notificationsAdd.mock.calls.map(([name]) => name as string);

    it.each([
      ['COD', 'COD_ORDER_CREATED', 'PROCESSING'],
      ['PREPAID', 'PREPAID_CONFIRMED', 'PROCESSING'],
      ['COD', 'COD_ORDER_CREATED', 'SHIPPED'],
      ['PREPAID', 'PREPAID_CONFIRMED', 'OUT_FOR_DELIVERY'],
      ['COD', 'COD_ORDER_CREATED', 'DELIVERED']
    ] as const)('%s (%s) moved to %s: runs once, also when replayed, and keeps the status', async (mode, trigger, status) => {
      boot();
      useOrder(mode, status);

      await run(trigger);
      await run(trigger);

      expect(db.stock).toBe(3);
      expect(state.tx.inventoryAdjustment.create).toHaveBeenCalledTimes(1);
      expect(state.tx.inventoryAdjustment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ type: 'SALE', delta: -2, idempotencyKey: 'sale:order_m:variant_1' })
      });
      expect(queued()).toEqual(['send-primary', 'generate-invoice', 'record-event']);
      expect(db.status).toBe(status);
      // An event at the current status: no invented step back to CONFIRMED.
      expect(db.history.slice(1)).toEqual([
        expect.objectContaining({
          fromStatus: status,
          toStatus: status,
          triggeredBy: trigger,
          note: `placed (stock recorded after the order had moved to ${status})`
        })
      ]);
    });

    it.each(['CANCELLED', 'REFUNDED'])('does nothing for an order that is %s when the job runs', async (status) => {
      boot();
      for (const [mode, trigger] of [['COD', 'COD_ORDER_CREATED'], ['PREPAID', 'PREPAID_CONFIRMED']] as const) {
        useOrder(mode, status);
        await run(trigger);
        expect(db).toMatchObject({ status, stock: 5 });
        expect(db.history).toHaveLength(1);
      }
      expect(queued()).toEqual([]);
    });

    it('locks the order row before it reads the order', async () => {
      boot();
      useOrder('COD', 'PROCESSING');
      await run('COD_ORDER_CREATED');
      const [sql, orderId] = state.tx.$queryRaw.mock.calls[0] as [string[], string];
      expect(sql.join('?')).toContain('FOR NO KEY UPDATE');
      expect(orderId).toBe('order_m');
      expect(state.tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        state.tx.order.findUnique.mock.invocationCallOrder[0] as number
      );
    });

    it.each([
      ['COD', 'COD_ORDER_CREATED', ['send-primary']],
      ['PREPAID', 'PREPAID_CONFIRMED', ['send-primary', 'initiate-razorpay-refund']]
    ] as const)('%s: stock too low while PROCESSING cancels the order like a CONFIRMED one', async (mode, trigger, jobs) => {
      boot();
      useOrder(mode, 'PROCESSING', 1);
      await run(trigger);
      expect(db).toMatchObject({ status: 'CANCELLED', stock: 1 });
      expect(db.history.at(-1)).toMatchObject({ fromStatus: 'PROCESSING', toStatus: 'CANCELLED', triggeredBy: 'SYSTEM' });
      expect(queued()).toEqual(jobs);
      expect(reconciliationIssue.create).not.toHaveBeenCalled();
    });

    it.each([
      ['COD', 'COD_ORDER_CREATED'],
      ['PREPAID', 'PREPAID_CONFIRMED']
    ] as const)('%s: stock too low after SHIPPED keeps the order, reports it once, and finishes once the count is corrected', async (mode, trigger) => {
      boot();
      useOrder(mode, 'SHIPPED', 1);

      await run(trigger);
      expect(db).toMatchObject({ status: 'SHIPPED', stock: 1 });
      expect(db.history).toHaveLength(1);
      expect(queued()).toEqual([]);
      expect(reconciliationIssue.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          aggregateRef: 'order_m:SOLD_STOCK_NOT_DEDUCTED',
          issueType: 'SOLD_STOCK_NOT_DEDUCTED'
        })
      });

      reconciliationIssue.findFirst.mockResolvedValue({ id: 'issue_1' });
      await run(trigger);
      expect(reconciliationIssue.create).toHaveBeenCalledTimes(1);
      expect(sendTechnicalFailureAlert).toHaveBeenCalledTimes(1);

      db.stock = 4;
      await run(trigger);
      expect(db).toMatchObject({ status: 'SHIPPED', stock: 2 });
      expect(queued()).toEqual(['send-primary', 'generate-invoice', 'record-event']);
    });

    it('does not cancel when another copy of the job succeeded after this one ran out of stock', async () => {
      boot();
      useOrder('PREPAID', 'CONFIRMED', 1);
      state.tx.payment.findFirst.mockImplementation(async () => {
        // The other copy commits between our rollback and our recovery.
        db.history.push({ triggeredBy: 'PREPAID_CONFIRMED', fromStatus: 'CONFIRMED', toStatus: 'CONFIRMED' });
        return { id: 'payment_m', orderId: 'order_m', status: 'CAPTURED' };
      });
      await run('PREPAID_CONFIRMED');
      expect(db.status).toBe('CONFIRMED');
      expect(queued()).toEqual([]);
    });
  });

  it('cancels COD order without capturing payment when inventory deduction fails', async () => {
    boot();
    state.tx.orderStatusHistory.findFirst.mockResolvedValue(null);
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_cod_1',
      userId: 'user_1',
      status: 'CONFIRMED',
      discountAmount: 500,
      coupons: [{ id: 'coupon_1', usesCount: 1 }],
      user: { email: 'customer@example.com', phone: null },
      items: [{ variantId: 'variant_1', quantity: 1 }],
      payment: { id: 'payment_cod_1', status: 'CREATED' }
    });
    state.tx.inventory.updateMany.mockResolvedValue({ count: 0 });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });
    state.tx.couponUsage.findMany.mockResolvedValue([
      { id: 'usage_1', couponId: 'coupon_1', orderId: 'order_cod_1', userId: 'user_1' }
    ]);

    await state.processor?.({
      name: 'process-order-update',
      data: {
        orderId: 'order_cod_1',
        toStatus: 'CONFIRMED',
        triggeredBy: 'COD_ORDER_CREATED'
      }
    });

    expect(state.tx.payment.update).not.toHaveBeenCalled();
    expect(state.tx.order.updateMany).toHaveBeenCalledWith({
      where: { id: 'order_cod_1', status: 'CONFIRMED' },
      data: { status: 'CANCELLED' }
    });
    expect(state.notificationsAdd).not.toHaveBeenCalledWith(
      'initiate-razorpay-refund',
      expect.anything(),
      expect.anything()
    );
    expect(state.tx.couponUsage.delete).toHaveBeenCalled();
  });

  it('skips deduct-inventory when no payment record is found for providerOrderId', async () => {
    boot();
    state.paymentFindFirst.mockResolvedValue(null);

    await state.processor?.({
      name: 'deduct-inventory',
      data: { providerOrderId: 'order_unknown', providerPaymentId: 'pay_1', event: 'payment.captured', payload: '{}' }
    });

    expect(state.notificationsAdd).not.toHaveBeenCalledWith('process-order-update', expect.anything(), expect.anything());
    expect(state.tx.inventory.updateMany).not.toHaveBeenCalled();
  });

  it('refund.processed for a CAPTURED payment is applied (was silently dropped by the duplicate-capture guard)', async () => {
    boot();
    const payment = usePaymentRow({ amount: 108572, refundPendingAmountPaise: 108572 });
    state.tx.order.findUnique.mockResolvedValue({ id: 'order_1', status: 'CANCELLED', user: { email: null, phone: null } });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'payment-webhook',
      data: {
        providerOrderId: 'order_rzp_1',
        providerPaymentId: 'pay_1',
        providerRefundId: 'rfnd_1',
        refundAmountPaise: 108572,
        event: 'refund.processed',
        payload: '{}'
      }
    });

    expect(payment.current).toMatchObject({
      status: 'REFUNDED',
      refundedAmountPaise: 108572,
      refundPendingAmountPaise: 0
    });
    expect(state.tx.orderStatusHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ fromStatus: 'CANCELLED', toStatus: 'REFUNDED' })
    });
  });

  it.each([
    ['in full', 100000, 0, 'REFUNDED', 'Refund processed (100000 paise)'],
    ['the rest of it', 70000, 30000, 'REFUNDED', 'Refund processed (70000 paise)'],
    ['in part', 30000, 0, 'PARTIALLY_REFUNDED', 'Partial refund processed (30000 paise)']
  ])('a refund of a shipped order %s is written down as what it was', async (_label, refundAmountPaise, refundedAmountPaise, status, note) => {
    boot();
    const payment = usePaymentRow({ refundedAmountPaise });
    state.tx.order.findUnique.mockResolvedValue({ id: 'order_1', status: 'SHIPPED', user: { email: null, phone: null } });
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'payment-webhook',
      data: {
        providerOrderId: 'order_rzp_1',
        providerPaymentId: 'pay_1',
        providerRefundId: 'rfnd_1',
        refundAmountPaise,
        event: 'refund.processed',
        payload: '{}'
      }
    });

    expect(payment.current.status).toBe(status);
    expect(state.tx.orderStatusHistory.create.mock.calls).toEqual([
      [{ data: { orderId: 'order_1', fromStatus: 'SHIPPED', toStatus: 'SHIPPED', triggeredBy: 'PAYMENT_WEBHOOK', note } }]
    ]);
  });

  it.each([
    ['CONFIRMED', undefined, true],
    ['PROCESSING', true, true],
    ['CONFIRMED', false, false],
    ['DELIVERED', true, false]
  ])('a full refund of a %s order (deliveryEnabled=%s) restocks: %s', async (status, deliveryEnabled, restocks) => {
    boot();
    usePaymentRow({ refundPendingAmountPaise: 100000, refundOwedPaise: 100000 });
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      status,
      paymentMode: 'PREPAID',
      deliveryEnabled,
      items: [{ variantId: 'v1', quantity: 2 }],
      shipment: null,
      user: { email: null, phone: null }
    });
    state.tx.orderStatusHistory.findFirst.mockResolvedValue({ id: 'deducted' });
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);
    state.tx.inventory.updateMany.mockResolvedValue({ count: 1 });
    state.tx.inventory.findUnique.mockResolvedValue({ quantity: 10, lowStockThreshold: 0, lowStockAlerted: false });

    await state.processor?.({
      name: 'payment-webhook',
      data: {
        providerOrderId: 'order_rzp_1',
        providerPaymentId: 'pay_1',
        providerRefundId: 'rfnd_1',
        refundAmountPaise: 100000,
        event: 'refund.processed',
        payload: '{}'
      }
    });

    const keys = state.tx.inventoryAdjustment.create.mock.calls.map(
      ([args]) => (args as { data: { idempotencyKey: string } }).data.idempotencyKey
    );
    expect(keys).toEqual(restocks ? ['cancel:order_1:v1'] : []);
  });

  describe('a refund of the OTHER capture on the same Razorpay order', () => {
    const duplicate = {
      providerOrderId: 'order_rzp_1',
      providerPaymentId: 'pay_duplicate',
      providerRefundId: 'rfnd_dup',
      refundAmountPaise: 100000,
      payload: '{}'
    };
    beforeEach(() => {
      boot();
      reconciliationIssue.updateMany.mockReset().mockResolvedValue({ count: 1 });
      reconciliationIssue.findFirst.mockReset();
      reconciliationIssue.create.mockReset();
      reconciliationIssue.update.mockReset();
      Object.assign(state.tx, { reconciliationIssue });
      state.tx.order.findUnique.mockResolvedValue({
        id: 'order_1',
        status: 'CONFIRMED',
        paymentMode: 'PREPAID',
        items: [],
        statusHistory: [],
        user: { email: null, phone: null }
      });
      state.tx.order.updateMany.mockResolvedValue({ count: 1 });
      state.tx.orderStatusHistory.create.mockResolvedValue(undefined);
    });
    afterEach(() => {
      delete (state.tx as { reconciliationIssue?: unknown }).reconciliationIssue;
    });

    it.each(['refund.processed', 'refund.failed'])('%s leaves the order, its money and its debt alone', async (event) => {
      const payment = usePaymentRow({ refundPendingAmountPaise: 4000, refundOwedPaise: 4000 });
      const before = { ...payment.current };

      await state.processor?.({ name: 'payment-webhook', data: { ...duplicate, event } });

      expect(payment.current).toEqual(before);
      expect(state.tx.order.update).not.toHaveBeenCalled();
      expect(state.tx.order.updateMany).not.toHaveBeenCalled();
      // No credit note, no refund retry against the good payment.
      expect(state.notificationsAdd).not.toHaveBeenCalled();
      expect(state.tx.orderStatusHistory.create).toHaveBeenCalledTimes(1);
      expect(state.tx.orderStatusHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          fromStatus: 'CONFIRMED',
          toStatus: 'CONFIRMED',
          note: expect.stringMatching(/^Duplicate payment refund .*pay_duplicate.*rfnd_dup/)
        })
      });
    });

    it('closes the duplicate/orphan issue only when the whole extra payment went back', async () => {
      usePaymentRow();
      await state.processor?.({ name: 'payment-webhook', data: { ...duplicate, event: 'refund.processed' } });
      expect(reconciliationIssue.updateMany).not.toHaveBeenCalled();

      await state.processor?.({
        name: 'payment-webhook',
        data: { ...duplicate, event: 'refund.processed', paymentFullyRefunded: true }
      });
      expect(reconciliationIssue.updateMany).toHaveBeenCalledWith({
        where: {
          issueType: { in: ['RAZORPAY_ORPHAN_CAPTURE', 'RAZORPAY_DUPLICATE_CAPTURE'] },
          isResolved: false,
          aggregateRef: { in: ['pay_duplicate:RAZORPAY_ORPHAN_CAPTURE', 'pay_duplicate:RAZORPAY_DUPLICATE_CAPTURE'] }
        },
        data: { isResolved: true, resolvedAt: expect.any(Date) }
      });
    });

    describe('a failed refund of a payment that no order carries', () => {
      const failed = { ...duplicate, event: 'refund.failed' };
      const alerts = () =>
        sendTechnicalFailureAlert.mock.calls.filter(([input]) => input.template === 'CaptureRefundFailedAtProvider');

      it.each([
        ['RAZORPAY_DUPLICATE_CAPTURE', 'an extra payment on a paid order', true],
        ['RAZORPAY_ORPHAN_CAPTURE', 'a payment without an order', false]
      ])('opens %s for %s and alerts', async (issueType, _label, hasOrder) => {
        if (hasOrder) usePaymentRow();
        else state.tx.payment.findFirst.mockResolvedValue(null);

        await state.processor?.({ name: 'payment-webhook', data: failed });

        expect(reconciliationIssue.create).toHaveBeenCalledTimes(1);
        expect(reconciliationIssue.create).toHaveBeenCalledWith({
          data: {
            issueType,
            aggregateRef: `pay_duplicate:${issueType}`,
            details: expect.objectContaining({
              providerPaymentId: 'pay_duplicate',
              failedProviderRefundId: 'rfnd_dup',
              healPolicy: 'manual_review'
            })
          }
        });
        expect(alerts()).toHaveLength(1);
        expect(state.notificationsAdd).not.toHaveBeenCalled();
      });

      it('keeps an issue that is already open, and does nothing when the same failure comes again', async () => {
        usePaymentRow();
        reconciliationIssue.findFirst.mockResolvedValue({ id: 'issue_1', details: { providerCreatedAt: 'then' } });
        await state.processor?.({ name: 'payment-webhook', data: failed });

        expect(reconciliationIssue.create).not.toHaveBeenCalled();
        const [{ where, data }] = reconciliationIssue.update.mock.calls[0] as [{ where: unknown; data: { details: unknown } }];
        expect(where).toEqual({ id: 'issue_1' });
        expect(data.details).toMatchObject({ providerCreatedAt: 'then', failedProviderRefundId: 'rfnd_dup' });

        reconciliationIssue.findFirst.mockResolvedValue({ id: 'issue_1', details: data.details });
        await state.processor?.({ name: 'payment-webhook', data: failed });

        expect(reconciliationIssue.update).toHaveBeenCalledTimes(1);
        expect(state.tx.orderStatusHistory.create).toHaveBeenCalledTimes(1);
        expect(alerts()).toHaveLength(1);
      });
    });

    it('closes the orphan issue of a capture no order has', async () => {
      state.tx.payment.findFirst.mockResolvedValue(null);
      await state.processor?.({
        name: 'payment-webhook',
        data: { ...duplicate, event: 'refund.processed', paymentFullyRefunded: true }
      });
      expect(reconciliationIssue.updateMany).toHaveBeenCalledTimes(1);
      expect(state.tx.orderStatusHistory.create).not.toHaveBeenCalled();
    });
  });

  it('refund.processed settles the recorded debt of a live order, and only by what was paid', async () => {
    boot();
    const payment = usePaymentRow({
      refundPendingAmountPaise: 9000,
      refundOwedPaise: 9000,
      refundOwedSince: new Date(0)
    });
    state.tx.order.findUnique.mockResolvedValue({ id: 'order_1', status: 'DELIVERED', user: { email: null, phone: null } });
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);
    const paid = (providerRefundId: string, refundAmountPaise: number) =>
      state.processor?.({
        name: 'payment-webhook',
        data: { providerOrderId: 'order_rzp_1', providerPaymentId: 'pay_1', providerRefundId, refundAmountPaise, event: 'refund.processed', payload: '{}' }
      });

    await paid('rfnd_1', 4000);
    expect(payment.current).toMatchObject({ refundOwedPaise: 5000, refundOwedSince: new Date(0) });
    await paid('rfnd_2', 5000);
    expect(payment.current).toMatchObject({ refundOwedPaise: 0, refundOwedSince: null, refundedAmountPaise: 9000 });
    // A refund nobody recorded as owed must not turn the debt negative.
    await paid('rfnd_3', 1000);
    expect(payment.current.refundOwedPaise).toBe(0);
  });

  it.each([
    ['DELIVERED', true],
    ['CANCELLED', undefined]
  ])('refund.failed on a %s order re-queues with recordedOwed=%s and keeps the debt', async (status, recordedOwed) => {
    boot();
    const payment = usePaymentRow({ refundPendingAmountPaise: 9000, refundOwedPaise: 9000 });
    state.tx.order.findUnique.mockResolvedValue({ id: 'order_1', status, user: { email: null, phone: null } });
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);
    await state.processor?.({
      name: 'payment-webhook',
      data: { providerOrderId: 'order_rzp_1', providerPaymentId: 'pay_1', providerRefundId: 'rfnd_1', refundAmountPaise: 9000, event: 'refund.failed', payload: '{}' }
    });
    expect(payment.current).toMatchObject({ refundOwedPaise: 9000, refundPendingAmountPaise: 0 });
    const call = state.notificationsAdd.mock.calls.find(([name]) => name === 'initiate-razorpay-refund');
    expect((call?.[1] as { recordedOwed?: boolean }).recordedOwed).toBe(recordedOwed);
  });

  it.each([
    ['0b0c7c1e-6f5d-4a53-9a5e-0d1f2a3b4c5d', 'Refund for approved return request 0b0c7c1e-6f5d-4a53-9a5e-0d1f2a3b4c5d'],
    [undefined, 'Retry after the provider failed a refund']
  ])('refund.failed for return %s re-queues with the reason "%s"', async (returnRequestId, reason) => {
    boot();
    usePaymentRow({ refundPendingAmountPaise: 9000, refundOwedPaise: 9000 });
    state.tx.order.findUnique.mockResolvedValue({ id: 'order_1', status: 'DELIVERED', user: { email: null, phone: null } });
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);
    await state.processor?.({
      name: 'payment-webhook',
      data: {
        providerOrderId: 'order_rzp_1',
        providerPaymentId: 'pay_1',
        providerRefundId: 'rfnd_1',
        refundAmountPaise: 9000,
        ...(returnRequestId ? { returnRequestId } : {}),
        event: 'refund.failed',
        payload: '{}'
      }
    });
    const call = state.notificationsAdd.mock.calls.find(([name]) => name === 'initiate-razorpay-refund');
    expect(call?.[1]).toMatchObject({ refundAmountPaise: 9000, reason });
  });

  it('refund.failed releases the reservation, notes it under the current status and re-queues the refund', async () => {
    boot();
    const payment = usePaymentRow({ amount: 108572, refundPendingAmountPaise: 108572 });
    state.tx.order.findUnique.mockResolvedValue({ id: 'order_1', status: 'CANCELLED', user: { email: null, phone: null } });
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'payment-webhook',
      data: {
        providerOrderId: 'order_rzp_1',
        providerPaymentId: 'pay_1',
        providerRefundId: 'rfnd_1',
        refundAmountPaise: 108572,
        event: 'refund.failed',
        payload: '{}'
      }
    });

    expect(payment.current.refundPendingAmountPaise).toBe(0);
    expect(state.tx.payment.update).toHaveBeenCalledWith({
      where: { id: 'payment_1' },
      data: { refundPendingAmountPaise: { decrement: 108572 } }
    });
    expect(state.tx.orderStatusHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        fromStatus: 'CANCELLED',
        toStatus: 'CANCELLED',
        note: expect.stringMatching(/^Refund failed at provider \(108572 paise\) — ref rfnd_1/)
      })
    });
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'initiate-razorpay-refund',
      expect.objectContaining({ orderId: 'order_1', refundAmountPaise: 108572, initiatedBy: 'PAYMENT_WEBHOOK' }),
      { jobId: 'initiate-razorpay-refund-order_1-provider-failed-rfnd_1' }
    );
  });

  it('enqueues payment failed primary notification on failed payment webhook', async () => {
    boot();
    state.tx.payment.findFirst.mockResolvedValue({
      id: 'payment_1',
      orderId: 'order_1',
      providerPaymentId: null,
      status: 'CREATED'
    });
    state.tx.order.findUnique
      .mockResolvedValueOnce({
        id: 'order_1',
        status: 'PENDING_PAYMENT',
        user: {
          email: 'customer@example.com',
          phone: '9999999999'
        }
      })
      .mockResolvedValueOnce({
        userId: 'user_1',
        items: [{ variantId: 'variant_1' }]
      });
    state.tx.payment.update.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'payment-webhook',
      data: { providerOrderId: 'order_1', providerPaymentId: 'pay_1', event: 'payment.failed', payload: '{}' }
    });

    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-primary',
      expect.objectContaining({
        email: 'customer@example.com',
        phone: '9999999999',
        template: 'PaymentFailed'
      })
    );
    expect(state.tx.cartReservation.deleteMany).toHaveBeenCalled();
  });

  it.each([true, false])('the payment failed message carries the order number (outbox: %s)', async (viaOutbox) => {
    boot();
    const create = vi.fn(async (_args: { data: { payload: unknown } }) => ({ id: 'outbox_1' }));
    const txWithOutbox = state.tx as typeof state.tx & { outboxMessage?: { create: typeof create } };
    if (viaOutbox) txWithOutbox.outboxMessage = { create };
    state.tx.payment.findFirst.mockResolvedValue({
      id: 'payment_1',
      orderId: 'order_1',
      providerPaymentId: null,
      status: 'CREATED'
    });
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      orderNumber: 'ORD-F1',
      status: 'PAYMENT_FAILED',
      userId: 'user_1',
      items: [],
      user: { email: 'customer@example.com', phone: null }
    });
    try {
      await state.processor?.({
        name: 'payment-webhook',
        data: { providerOrderId: 'order_rzp_1', providerPaymentId: 'pay_1', event: 'payment.failed', payload: '{}' }
      });
    } finally {
      delete txWithOutbox.outboxMessage;
    }

    const payload = viaOutbox ? create.mock.calls[0]?.[0].data.payload : state.notificationsAdd.mock.calls[0]?.[1];
    expect(payload).toMatchObject({
      template: 'PaymentFailed',
      data: { orderId: 'order_1', orderNumber: 'ORD-F1' }
    });
  });

  it('releases reservations on payment failure for phone-only customers', async () => {
    boot();
    state.tx.payment.findFirst.mockResolvedValue({
      id: 'payment_1',
      orderId: 'order_1',
      providerPaymentId: null,
      status: 'CREATED'
    });
    state.tx.order.findUnique
      .mockResolvedValueOnce({
        id: 'order_1',
        status: 'PENDING_PAYMENT',
        user: {
          email: null,
          phone: '9999999999'
        }
      })
      .mockResolvedValueOnce({
        userId: 'user_1',
        items: [{ variantId: 'variant_1' }]
      });
    state.tx.payment.update.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'payment-webhook',
      data: { providerOrderId: 'order_1', providerPaymentId: 'pay_1', event: 'payment.failed', payload: '{}' }
    });

    expect(state.tx.cartReservation.deleteMany).toHaveBeenCalled();
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-primary',
      expect.objectContaining({
        phone: '9999999999',
        template: 'PaymentFailed'
      })
    );
  });

  it('confirm-order delegates to process-order-update enqueue', async () => {
    boot();
    state.paymentFindFirst.mockResolvedValue({
      id: 'payment_1',
      orderId: 'order_1'
    });

    await state.processor?.({
      name: 'confirm-order',
      data: { providerOrderId: 'order_1', providerPaymentId: 'pay_1', event: 'payment.captured', payload: '{}' }
    });

    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'process-order-update',
      expect.objectContaining({
        orderId: 'order_1',
        toStatus: 'CONFIRMED',
        triggeredBy: 'PAYMENT_WEBHOOK'
      }),
      expect.objectContaining({
        jobId: 'process-order-update-confirmed-order_1'
      })
    );
    expect(state.tx.order.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    [false, false],
    [true, undefined]
  ])('tells the confirmation message whether the order has delivery (%s)', async (deliveryEnabled, expected) => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      status: 'PENDING_PAYMENT',
      userId: 'user_1',
      deliveryEnabled,
      coupons: [],
      user: { email: 'c@example.com', phone: null },
      items: [{ variantId: 'variant_1', quantity: 2 }],
      payment: { id: 'payment_1', status: 'CREATED' }
    });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });
    state.tx.inventory.updateMany.mockResolvedValue({ count: 1 });

    await state.processor?.({
      name: 'process-order-update',
      data: { orderId: 'order_1', toStatus: 'CONFIRMED', triggeredBy: 'PAYMENT_WEBHOOK', providerPaymentId: 'pay_1', providerOrderId: 'order_1' }
    });

    const call = state.notificationsAdd.mock.calls.find((args) => args[0] === 'send-primary');
    const payload = call?.[1] as { template: string; data: Record<string, unknown> };
    expect(payload.template).toBe('OrderConfirmed');
    expect(payload.data['deliveryEnabled']).toBe(expected);
  });

  it('process-order-update enqueues invoice and uses send-primary for OrderConfirmed', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      status: 'PENDING_PAYMENT',
      userId: 'user_1',
      coupons: [],
      user: { email: null, phone: '9999999999' },
      items: [{ variantId: 'variant_1', quantity: 2 }],
      payment: { id: 'payment_1', status: 'CREATED' }
    });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });
    state.tx.inventory.updateMany.mockResolvedValue({ count: 1 });
    state.tx.payment.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'process-order-update',
      data: { orderId: 'order_1', toStatus: 'CONFIRMED', triggeredBy: 'PAYMENT_WEBHOOK', providerPaymentId: 'pay_1', providerOrderId: 'order_1' }
    });

    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-primary',
      expect.objectContaining({
        email: null,
        phone: '9999999999',
        template: 'OrderConfirmed'
      }),
      expect.objectContaining({ jobId: 'notifications-primary-order_1-OrderConfirmed' })
    );
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'generate-invoice',
      expect.objectContaining({ orderId: 'order_1' }),
      expect.objectContaining({ jobId: 'generate-invoice-order_1' })
    );
  });

  it('skips generate-invoice when GST invoicing feature flag is disabled', async () => {
    featureFlags.gstInvoicing = false;
    boot();
    await state.processor?.({
      name: 'generate-invoice',
      data: { orderId: 'order_1' }
    });
    expect(state.tx.invoice.create).not.toHaveBeenCalled();
  });

  it('creates invoice record for generate-invoice job', async () => {
    const invoiceStorageAdapter = {
      uploadInvoicePdf: vi.fn().mockResolvedValue({
        storageReference: 'client/invoices/order_1/invoice.pdf',
        providerPayload: {}
      }),
      readInvoicePdf: vi.fn()
    };
    boot(invoiceStorageAdapter);
    state.tx.invoice.findUnique.mockResolvedValue(null);
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      orderNumber: 'ORD-2026-00001',
      shippingAddress: {
        fullName: 'Test Customer',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      subtotal: 1000,
      shippingCharge: 0,
      discountAmount: 0,
      total: 1000,
      user: { email: 'customer@example.com' },
      items: [
        {
          id: 'item_1',
          productName: 'Sample Product',
          quantity: 1,
          unitPrice: 1000,
          totalPrice: 1000,
          variant: {
            product: {
              attributes: {
                gstRate: 12,
                hsnCode: '1001'
              }
            }
          }
        }
      ]
    });
    state.tx.invoice.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'generate-invoice',
      data: { orderId: 'order_1' }
    });

    // Invoice number is SEQUENTIAL per year: an empty scan (findMany → []) means
    // this is the year's first invoice → INV-<year>-00001.
    const expectedNumber = `INV-${new Date().getFullYear()}-00001`;
    expect(invoiceStorageAdapter.uploadInvoicePdf).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 'order_1',
        invoiceNumber: expectedNumber
      })
    );
    expect(state.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          orderId: 'order_1',
          invoiceNumber: expectedNumber,
          pdfUrl: 'client/invoices/order_1/invoice.pdf'
        })
      })
    );
  });

  it('generates the invoice with fallback HSN when items omit an explicit code (HSN optional)', async () => {
    const invoiceStorageAdapter = {
      uploadInvoicePdf: vi.fn().mockResolvedValue({
        storageReference: 'client/invoices/order_missing_hsn/invoice.pdf',
        providerPayload: {}
      }),
      readInvoicePdf: vi.fn()
    };
    boot(invoiceStorageAdapter);
    state.tx.invoice.findUnique.mockResolvedValue(null);
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_missing_hsn',
      orderNumber: 'ORD-2026-00009',
      shippingAddress: {
        fullName: 'Test Customer',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      subtotal: 1000,
      shippingCharge: 0,
      discountAmount: 0,
      total: 1000,
      user: { email: 'customer@example.com' },
      items: [
        {
          id: 'item_missing_hsn',
          productName: 'No HSN Product',
          quantity: 1,
          unitPrice: 1000,
          totalPrice: 1000,
          variant: {
            hsnCode: null,
            gstRatePercent: 0,
            product: {
              attributes: {}
            }
          }
        }
      ]
    });

    // A missing HSN must NEVER block invoice generation (the old hard throw left
    // orders permanently invoice-less) — the line renders with the "N/A" label instead.
    await expect(
      state.processor?.({
        name: 'generate-invoice',
        data: { orderId: 'order_missing_hsn' }
      })
    ).resolves.toBeUndefined();
    expect(invoiceStorageAdapter.uploadInvoicePdf).toHaveBeenCalledTimes(1);
  });

  it('does not regenerate invoice after worker restart when invoice already exists', async () => {
    const invoiceStorageAdapter = {
      uploadInvoicePdf: vi.fn().mockResolvedValue({
        storageReference: 'client/invoices/order_1/invoice.pdf',
        providerPayload: {}
      }),
      readInvoicePdf: vi.fn()
    };

    // Args-aware stub: the generator looks up by orderId (existence check) AND by
    // invoiceNumber (derived-number collision check) — route each `where` correctly
    // and flip to "exists" once created, like the real unique row would.
    let storedInvoice: { id: string; orderId: string } | null = null;
    state.tx.invoice.findUnique.mockImplementation(
      async (args: { where: { orderId?: string; invoiceNumber?: string } }) => {
        if (args.where.orderId) {
          return storedInvoice && storedInvoice.orderId === args.where.orderId ? storedInvoice : null;
        }
        return null; // no derived-number collision in this scenario
      }
    );
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      orderNumber: 'ORD-2026-00001',
      shippingAddress: {
        fullName: 'Test Customer',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      subtotal: 1000,
      shippingCharge: 0,
      discountAmount: 0,
      total: 1000,
      user: { email: 'customer@example.com' },
      items: [
        {
          id: 'item_1',
          productName: 'Sample Product',
          quantity: 1,
          unitPrice: 1000,
          totalPrice: 1000,
          variant: {
            product: {
              attributes: {
                gstRate: 12,
                hsnCode: '1001'
              }
            }
          }
        }
      ]
    });
    state.tx.invoice.create.mockImplementation(async () => {
      storedInvoice = { id: 'invoice_1', orderId: 'order_1' };
      return undefined;
    });

    boot(invoiceStorageAdapter);
    await state.processor?.({
      name: 'generate-invoice',
      data: { orderId: 'order_1' }
    });

    boot(invoiceStorageAdapter);
    await state.processor?.({
      name: 'generate-invoice',
      data: { orderId: 'order_1' }
    });

    expect(invoiceStorageAdapter.uploadInvoicePdf).toHaveBeenCalledTimes(1);
    expect(state.tx.invoice.create).toHaveBeenCalledTimes(1);
  });

  it('throws when invoice upload fails so BullMQ can retry', async () => {
    const invoiceStorageAdapter = {
      uploadInvoicePdf: vi.fn().mockRejectedValue(new Error('local invoice storage failure')),
      readInvoicePdf: vi.fn()
    };

    boot(invoiceStorageAdapter);
    state.tx.invoice.findUnique.mockResolvedValue(null);
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      orderNumber: 'ORD-2026-00001',
      shippingAddress: {
        fullName: 'Test Customer',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      subtotal: 1000,
      shippingCharge: 0,
      discountAmount: 0,
      total: 1000,
      user: { email: 'customer@example.com' },
      items: [
        {
          id: 'item_1',
          productName: 'Sample Product',
          quantity: 1,
          unitPrice: 1000,
          totalPrice: 1000,
          variant: {
            product: {
              attributes: {
                gstRate: 12,
                hsnCode: '1001'
              }
            }
          }
        }
      ]
    });

    await expect(
      state.processor?.({
        name: 'generate-invoice',
        data: { orderId: 'order_1' }
      })
    ).rejects.toThrow('local invoice storage failure');

    expect(state.tx.invoice.create).not.toHaveBeenCalled();
  });

  it('new-flow PREPAID: insufficient stock after capture cancels the CONFIRMED order and queues the refund', async () => {
    boot();
    state.tx.orderStatusHistory.findFirst.mockResolvedValue(null);
    const confirmedOrder = {
      id: 'order_new_1',
      orderNumber: 'ORD-NEW1',
      userId: 'user_1',
      status: 'CONFIRMED',
      discountAmount: 0,
      coupons: [],
      user: { email: 'customer@example.com', phone: null },
      items: [{ variantId: 'variant_1', quantity: 1 }],
      payment: { id: 'payment_new_1', status: 'CAPTURED' }
    };
    state.tx.order.findUnique.mockResolvedValue(confirmedOrder);
    state.tx.inventory.updateMany.mockResolvedValue({ count: 0 });
    state.tx.payment.findFirst.mockResolvedValue({ id: 'payment_new_1', orderId: 'order_new_1', status: 'CAPTURED' });
    state.tx.order.updateMany.mockResolvedValue({ count: 1 });

    await state.processor?.({
      name: 'process-order-update',
      data: {
        orderId: 'order_new_1',
        toStatus: 'CONFIRMED',
        triggeredBy: 'PREPAID_CONFIRMED',
        providerOrderId: 'order_rzp_new_1',
        providerPaymentId: 'pay_new_1'
      }
    });

    expect(state.tx.order.updateMany).toHaveBeenCalledWith({
      where: { id: 'order_new_1', status: 'CONFIRMED' },
      data: { status: 'CANCELLED' }
    });
    expect(state.tx.orderStatusHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ fromStatus: 'CONFIRMED', toStatus: 'CANCELLED', triggeredBy: 'SYSTEM' })
    });
    // Captured payment untouched; full auto-refund queued; customer told.
    expect(state.tx.payment.update).not.toHaveBeenCalled();
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'initiate-razorpay-refund',
      expect.objectContaining({ orderId: 'order_new_1', initiatedBy: 'SYSTEM' }),
      { jobId: 'auto-refund-pay_new_1' }
    );
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-primary',
      expect.objectContaining({ template: 'OrderCancelled' }),
      expect.anything()
    );
  });

  it.each(['PENDING_PAYMENT', 'PAYMENT_FAILED'])(
    'old-flow PREPAID: insufficient stock after capture cancels a %s order and queues one refund',
    async (status) => {
      boot();
      const db = { status };
      state.tx.orderStatusHistory.findFirst.mockResolvedValue(null);
      state.tx.order.findUnique.mockImplementation(async () => ({
        id: 'order_old_1',
        orderNumber: 'ORD-OLD1',
        userId: 'user_1',
        status: db.status,
        discountAmount: 0,
        coupons: [],
        user: { email: 'customer@example.com', phone: null },
        items: [{ variantId: 'variant_1', quantity: 1 }],
        payment: { id: 'payment_old_1', status: 'FAILED' }
      }));
      state.tx.order.updateMany.mockImplementation(
        async ({ where, data }: { where: { status: string | { in: string[] } }; data: { status: string } }) => {
          const allowed = typeof where.status === 'string' ? [where.status] : where.status.in;
          if (!allowed.includes(db.status)) return { count: 0 };
          // The confirmation is rolled back with the short stock, so only the cancellation stays.
          if (data.status === 'CANCELLED') db.status = 'CANCELLED';
          return { count: 1 };
        }
      );
      state.tx.inventory.updateMany.mockResolvedValue({ count: 0 });
      state.tx.payment.findFirst.mockResolvedValue({ id: 'payment_old_1', orderId: 'order_old_1', status: 'FAILED' });

      await state.processor?.({
        name: 'process-order-update',
        data: {
          orderId: 'order_old_1',
          toStatus: 'CONFIRMED',
          triggeredBy: 'PAYMENT_WEBHOOK',
          providerOrderId: 'order_rzp_old_1',
          providerPaymentId: 'pay_old_1'
        }
      });

      expect(db.status).toBe('CANCELLED');
      expect(state.tx.orderStatusHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ fromStatus: status, toStatus: 'CANCELLED', triggeredBy: 'SYSTEM' })
      });
      const refunds = state.notificationsAdd.mock.calls.filter(([name]) => name === 'initiate-razorpay-refund');
      expect(refunds).toEqual([
        [
          'initiate-razorpay-refund',
          expect.objectContaining({ orderId: 'order_old_1', initiatedBy: 'SYSTEM' }),
          { jobId: 'auto-refund-pay_old_1' }
        ]
      ]);
    }
  );

  it.each(['PARTIALLY_REFUNDED', 'REFUNDED'])(
    'a capture that is processed after its refund leaves the payment %s',
    async (paymentStatus) => {
      boot();
      const db = { status: 'PENDING_PAYMENT' };
      state.tx.orderStatusHistory.findFirst.mockResolvedValue(null);
      state.tx.order.findUnique.mockImplementation(async () => ({
        id: 'order_1',
        orderNumber: 'ORD-1',
        userId: 'user_1',
        status: db.status,
        discountAmount: 0,
        coupons: [],
        user: { email: null, phone: null },
        items: [{ variantId: 'variant_1', quantity: 1 }],
        payment: { id: 'payment_1', status: paymentStatus }
      }));
      state.tx.order.updateMany.mockResolvedValue({ count: 1 });
      state.tx.payment.findFirst.mockResolvedValue({ id: 'payment_1', orderId: 'order_1', status: paymentStatus });
      const job = {
        name: 'process-order-update',
        data: {
          orderId: 'order_1',
          toStatus: 'CONFIRMED',
          triggeredBy: 'PAYMENT_WEBHOOK',
          providerOrderId: 'order_rzp_1',
          providerPaymentId: 'pay_1'
        }
      };

      state.tx.inventory.updateMany.mockResolvedValue({ count: 1 });
      await state.processor?.(job);
      // The same with too little stock: the order is cancelled instead.
      state.tx.inventory.updateMany.mockResolvedValue({ count: 0 });
      await state.processor?.(job);

      const { calls } = state.tx.orderStatusHistory.create.mock;
      expect(calls.map(([args]) => (args as { data: { toStatus: string } }).data.toStatus)).toEqual(['CONFIRMED', 'CANCELLED']);
      expect(state.tx.payment.update).not.toHaveBeenCalled();
    }
  );

  it('a late payment.failed for an earlier attempt never overwrites a captured payment', async () => {
    boot();
    state.tx.payment.findFirst.mockResolvedValue({
      id: 'payment_1',
      orderId: 'order_1',
      providerPaymentId: 'pay_B',
      status: 'CAPTURED'
    });
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      orderNumber: 'ORD-1',
      status: 'CONFIRMED',
      user: { email: 'customer@example.com', phone: null }
    });

    await state.processor?.({
      name: 'payment-webhook',
      data: { providerOrderId: 'order_rzp_1', providerPaymentId: 'pay_A', event: 'payment.failed', payload: '{}' }
    });

    expect(state.tx.payment.update).not.toHaveBeenCalled();
    expect(state.notificationsAdd).not.toHaveBeenCalled();
  });

  it('payment.captured with no local payment schedules a delayed orphan-capture check', async () => {
    boot();
    state.paymentFindFirst.mockResolvedValue(null);

    await state.processor?.({
      name: 'payment-webhook',
      data: { providerOrderId: 'order_rzp_orphan', providerPaymentId: 'pay_orphan', event: 'payment.captured', payload: '{}' }
    });

    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'orphan-capture-check',
      { providerOrderId: 'order_rzp_orphan', providerPaymentId: 'pay_orphan' },
      { jobId: 'orphan-capture-check-pay_orphan', delay: 45 * 60 * 1000 }
    );
  });

  it('live payment.captured (deduct-inventory alias) with no local payment also schedules the orphan check', async () => {
    boot();
    state.paymentFindFirst.mockResolvedValue(null);

    await state.processor?.({
      name: 'deduct-inventory',
      data: { providerOrderId: 'order_rzp_orphan', providerPaymentId: 'pay_orphan', event: 'payment.captured', payload: '{}' }
    });

    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'orphan-capture-check',
      { providerOrderId: 'order_rzp_orphan', providerPaymentId: 'pay_orphan' },
      { jobId: 'orphan-capture-check-pay_orphan', delay: 45 * 60 * 1000 }
    );
  });

  it('orphan-capture check queues the refund when still no order exists', async () => {
    boot();
    state.paymentFindFirst.mockResolvedValue(null);

    await state.processor?.({
      name: 'orphan-capture-check',
      data: { providerOrderId: 'order_rzp_orphan', providerPaymentId: 'pay_orphan' }
    });

    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'refund-orphan-capture',
      expect.objectContaining({ providerPaymentId: 'pay_orphan', providerOrderId: 'order_rzp_orphan' }),
      { jobId: 'refund-orphan-capture-pay_orphan' }
    );
  });

  it('orphan-capture check does nothing once confirm-prepaid recorded the payment', async () => {
    boot();
    state.paymentFindFirst.mockResolvedValue({ id: 'payment_late' });

    await state.processor?.({
      name: 'orphan-capture-check',
      data: { providerOrderId: 'order_rzp_late', providerPaymentId: 'pay_late' }
    });

    expect(state.notificationsAdd).not.toHaveBeenCalled();
    expect(sendTechnicalFailureAlert).not.toHaveBeenCalled();
  });

  describe('captured amount check', () => {
    const paid = { orderId: 'order_1', amount: 9000, currency: 'INR', order: { total: 9000 } };
    const captured = {
      event: 'payment.captured',
      providerOrderId: 'order_rzp_1',
      providerPaymentId: 'pay_1',
      capturedAmountPaise: 100,
      capturedCurrency: 'INR'
    };

    beforeEach(() => {
      reconciliationIssue.findFirst.mockReset().mockResolvedValue(null);
      reconciliationIssue.create.mockReset().mockResolvedValue({ id: 'issue_1' });
    });

    it.each(['deduct-inventory', 'payment-webhook'])(
      '%s: a wrong captured amount raises an issue and the order is still processed',
      async (name) => {
        boot();
        state.paymentFindFirst.mockResolvedValue(paid);

        await state.processor?.({ name, data: captured });

        expect(state.notificationsAdd).toHaveBeenCalledWith(
          'process-order-update',
          expect.objectContaining({ orderId: 'order_1', toStatus: 'CONFIRMED' }),
          expect.anything()
        );
        expect(reconciliationIssue.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            issueType: 'CAPTURED_AMOUNT_MISMATCH',
            details: expect.objectContaining({ orderId: 'order_1', capturedPaise: 100, orderTotalPaise: 9000 })
          })
        });
        expect(sendTechnicalFailureAlert).toHaveBeenCalledWith(
          expect.objectContaining({ template: 'CapturedAmountMismatch' })
        );
      }
    );

    it('stays quiet when the amounts agree', async () => {
      boot();
      state.paymentFindFirst.mockResolvedValue(paid);
      await state.processor?.({ name: 'deduct-inventory', data: { ...captured, capturedAmountPaise: 9000 } });
      expect(reconciliationIssue.create).not.toHaveBeenCalled();
    });

    it('a failing check never blocks the paid order', async () => {
      boot();
      state.paymentFindFirst.mockResolvedValue(paid);
      reconciliationIssue.findFirst.mockRejectedValue(new Error('db blip'));
      await expect(state.processor?.({ name: 'deduct-inventory', data: captured })).resolves.toBeUndefined();
      expect(state.notificationsAdd).toHaveBeenCalledWith('process-order-update', expect.anything(), expect.anything());
    });

    it('carries the amount through the orphan check, so a webhook that beat confirm-prepaid is still compared', async () => {
      boot();
      state.paymentFindFirst.mockResolvedValue(null);
      await state.processor?.({ name: 'deduct-inventory', data: captured });
      const orphan = state.notificationsAdd.mock.calls.find(([name]) => name === 'orphan-capture-check');
      expect(orphan?.[1]).toMatchObject({ capturedAmountPaise: 100, capturedCurrency: 'INR' });

      state.paymentFindFirst.mockResolvedValue({ id: 'payment_late', ...paid });
      await state.processor?.({ name: 'orphan-capture-check', data: orphan?.[1] });
      expect(reconciliationIssue.create).toHaveBeenCalledTimes(1);
    });
  });

  it('two concurrent refund.processed events for distinct refund ids add up instead of overwriting each other', async () => {
    boot();
    const payment = usePaymentRow({ amount: 100000, refundPendingAmountPaise: 100000 });
    // Simulate the race: BOTH transactions read the row before either writes.
    const preState = { ...payment.current };
    let reads = 0;
    state.tx.payment.findFirst.mockImplementation(async () => {
      reads += 1;
      return reads <= 2 ? { ...preState } : { ...payment.current };
    });
    state.tx.order.findUnique.mockResolvedValue({ id: 'order_1', status: 'DELIVERED', user: { email: null, phone: null } });
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    const event = (providerRefundId: string) => ({
      name: 'payment-webhook',
      data: {
        providerOrderId: 'order_rzp_1',
        providerPaymentId: 'pay_1',
        providerRefundId,
        refundAmountPaise: 50000,
        event: 'refund.processed',
        payload: '{}'
      }
    });

    await state.processor?.(event('rfnd_A'));
    await state.processor?.(event('rfnd_B'));

    // The property: the two 50000-paise refunds sum. An absolute write computed
    // from the stale pre-read would leave this at 50000 and under-report the
    // refund, which makes the admin "Retry refund" path pay the rest a 2nd time.
    expect(payment.current.refundedAmountPaise).toBe(100000);
    expect(payment.current.refundPendingAmountPaise).toBe(0);
    expect(payment.current.status).toBe('REFUNDED');
  });

  it('never leaves refundPendingAmountPaise negative when the release exceeds the reservation', async () => {
    boot();
    // Reservation already released elsewhere (0 pending) while a refund.processed
    // for the full amount still arrives.
    const payment = usePaymentRow({ amount: 100000, refundPendingAmountPaise: 0 });
    state.tx.order.findUnique.mockResolvedValue({ id: 'order_1', status: 'DELIVERED', user: { email: null, phone: null } });
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'payment-webhook',
      data: {
        providerOrderId: 'order_rzp_1',
        providerPaymentId: 'pay_1',
        providerRefundId: 'rfnd_A',
        refundAmountPaise: 100000,
        event: 'refund.processed',
        payload: '{}'
      }
    });

    expect(payment.current.refundedAmountPaise).toBe(100000);
    expect(payment.current.refundPendingAmountPaise).toBe(0);
  });

  it('keys the credit-note job by provider refund id so equal partial refunds each get one', async () => {
    boot();
    usePaymentRow({ amount: 100000, refundPendingAmountPaise: 20000 });
    state.tx.order.findUnique.mockResolvedValue({ id: 'order_1', status: 'DELIVERED', user: { email: null, phone: null } });

    await state.processor?.({
      name: 'payment-webhook',
      data: {
        providerOrderId: 'order_rzp_1',
        providerPaymentId: 'pay_1',
        providerRefundId: 'rfnd_A',
        refundAmountPaise: 20000,
        event: 'refund.processed',
        payload: '{}'
      }
    });

    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'generate-credit-note',
      expect.objectContaining({ orderId: 'order_1', refundAmountPaise: 20000, providerRefundId: 'rfnd_A' }),
      { jobId: 'generate-credit-note-order_1-rfnd_A' }
    );
  });

  it('leaves the mail about a lost job to the handler that covers every queue', () => {
    boot();
    expect(failedHandler).toBeUndefined();
  });

  it('throws in production when the seller identity (name/address/state) is missing — GSTIN and FSSAI are optional and never block', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';

    const invoiceStorageAdapter = {
      uploadInvoicePdf: vi.fn().mockResolvedValue({
        storageReference: 'client/invoices/order_1/invoice.pdf',
        providerPayload: {}
      }),
      readInvoicePdf: vi.fn()
    };

    boot(invoiceStorageAdapter);
    state.tx.invoice.findUnique.mockResolvedValue(null);
    // Simulate missing DB-backed StoreSettings by making delegate undefined or return empty values
    // @ts-expect-error test double
    state.tx.storeSettings = undefined;

    try {
      await expect(
        state.processor?.({
          name: 'generate-invoice',
          data: { orderId: 'order_1' }
        })
      ).rejects.toThrow('Invoice generation is not configured: missing store/seller name, seller address, seller state');
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });
});

