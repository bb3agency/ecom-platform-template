import { OrderStatus, PaymentStatus } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { OrdersService } from './orders.service';

/**
 * An item edit (3 → 1, returning 2 units) commits while a cancel is starting. The cancel has
 * to wait for the edit's row lock BEFORE it reads the lines, or it returns 3 units again.
 */
function build(change: { quantity: number }) {
  const row = {
    id: 'order_1',
    orderNumber: 'ORD-1',
    userId: 'user_1',
    status: OrderStatus.CONFIRMED as OrderStatus,
    paymentMode: 'PREPAID',
    createdAt: new Date(),
    updatedAt: new Date(),
    user: { email: null, phone: null },
    items: [{ id: 'oi_1', variantId: 'v1', quantity: 3 }],
    statusHistory: [
      { triggeredBy: 'PREPAID_CONFIRMED', fromStatus: null, toStatus: 'CONFIRMED', note: null, createdAt: new Date() }
    ],
    payment: {
      id: 'p1',
      status: PaymentStatus.CAPTURED,
      providerPaymentId: 'pay_1',
      amount: 30000,
      refundedAmountPaise: 0,
      refundPendingAmountPaise: 0,
      refundOwedPaise: 0,
      refundOwedSince: null
    },
    invoice: null,
    shipment: null,
    creditNotes: []
  };
  const read = async () => structuredClone(row);
  const restored: number[] = [];
  const tx = {
    $queryRaw: async () => {
      row.items[0]!.quantity = change.quantity;
      return [];
    },
    order: {
      findUnique: read,
      findFirst: read,
      findUniqueOrThrow: read,
      updateMany: async ({ where, data }: { where: { status: OrderStatus }; data: { status: OrderStatus } }) => {
        if (row.status !== where.status) return { count: 0 };
        row.status = data.status;
        return { count: 1 };
      }
    },
    orderStatusHistory: { create: async () => undefined, findFirst: async () => ({ id: 'h1' }) },
    inventory: {
      updateMany: async ({ data }: { data: { quantity: { increment: number } } }) => {
        restored.push(data.quantity.increment);
        return { count: 1 };
      },
      findUnique: async () => ({ quantity: 10, lowStockThreshold: 0, lowStockAlerted: false })
    },
    inventoryAdjustment: { findUnique: async () => null, create: async () => ({ id: 'adj' }) },
    couponUsage: { findMany: async () => [] },
    storeSettings: { findUnique: async () => ({ cancellationWindowHours: 24 }) },
    outboxMessage: { create: async () => undefined }
  };
  const service = new OrdersService({
    prisma: { ...tx, $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx) },
    queues: { notifications: { add: vi.fn() }, orderProcessing: { add: vi.fn() }, refunds: { add: vi.fn() } },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    redis: null
  } as unknown as FastifyInstance);
  return { service, restored, row };
}

const paths: Array<[string, (service: OrdersService) => Promise<unknown>]> = [
  ['the customer cancels', (s) => s.cancelMyOrder('user_1', 'order_1')],
  ['the admin cancels', (s) => s.adminCancelOrder('order_1')],
  ['the admin sets the status to cancelled', (s) => s.adminUpdateOrderStatus('order_1', { status: OrderStatus.CANCELLED })]
];

describe('a cancel racing an item edit', () => {
  it.each(paths)('returns the edited quantity when %s', async (_label, cancel) => {
    const { service, restored, row } = build({ quantity: 1 });
    await cancel(service);
    expect(row.status).toBe(OrderStatus.CANCELLED);
    expect(restored).toEqual([1]);
  });
});
