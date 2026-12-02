import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { OrdersService } from './orders.service';

function makeFastify(order: Record<string, unknown> | null) {
  const inventoryUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
  // Stock now moves through the movement ledger, so the double needs the read-back and the
  // ledger insert as well as the guarded updateMany.
  const inventoryFindUnique = vi
    .fn()
    .mockResolvedValue({ quantity: 9, lowStockThreshold: 0, lowStockAlerted: false });
  const ledgerKeys = new Set<string>();
  const inventoryAdjustmentCreate = vi.fn(async (args: { data: { idempotencyKey: string } }) => {
    if (ledgerKeys.has(args.data.idempotencyKey)) {
      throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test'
      });
    }
    ledgerKeys.add(args.data.idempotencyKey);
    return { id: `adj_${ledgerKeys.size}` };
  });
  const orderItemUpdate = vi
    .fn()
    .mockImplementation(async ({ where, data }: { where: { id: string }; data: { quantity: number; totalPrice: number } }) =>
      Promise.resolve({
        id: where.id,
        quantity: data.quantity,
        unitPrice: 10000,
        totalPrice: data.totalPrice
      })
    );
  const orderUpdate = vi.fn().mockResolvedValue(order);
  const historyCreate = vi.fn().mockResolvedValue({});

  return {
    prisma: {
      order: {
        findUnique: vi.fn().mockResolvedValue(order),
        update: orderUpdate
      },
      orderItem: {
        update: orderItemUpdate
      },
      inventory: {
        updateMany: inventoryUpdateMany,
        findUnique: inventoryFindUnique
      },
      inventoryAdjustment: { create: inventoryAdjustmentCreate },
      user: { findUnique: vi.fn().mockResolvedValue({ email: 'ops@example.com' }) },
      orderStatusHistory: {
        create: historyCreate
      },
      $transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          inventory: { updateMany: inventoryUpdateMany, findUnique: inventoryFindUnique },
          inventoryAdjustment: { create: inventoryAdjustmentCreate },
          orderItem: { update: orderItemUpdate },
          order: { update: orderUpdate },
          orderStatusHistory: { create: historyCreate }
        })
      )
    },
    config: {},
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance & {
    prisma: {
      inventory: { updateMany: typeof inventoryUpdateMany };
      inventoryAdjustment: { create: typeof inventoryAdjustmentCreate };
    };
  };
}

describe('OrdersService adminUpdateOrderItems', () => {
  it('throws 404 when order does not exist', async () => {
    const fastify = makeFastify(null);
    const service = new OrdersService(fastify);

    await expect(
      service.adminUpdateOrderItems('admin_1', 'nonexistent', [{ orderItemId: 'item_1', quantity: 2 }])
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('throws 409 when order status is not patchable (e.g. DELIVERED)', async () => {
    const order = {
      id: 'order_1',
      status: 'DELIVERED',
      subtotal: 10000,
      shippingCharge: 0,
      discountAmount: 0,
      items: [{ id: 'item_1', variantId: 'variant_1', quantity: 1, unitPrice: 10000, totalPrice: 10000 }]
    };
    const fastify = makeFastify(order);
    const service = new OrdersService(fastify);

    await expect(
      service.adminUpdateOrderItems('admin_1', 'order_1', [{ orderItemId: 'item_1', quantity: 2 }])
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('throws 400 when none of the provided item IDs match order items', async () => {
    const order = {
      id: 'order_1',
      status: 'CONFIRMED',
      subtotal: 10000,
      shippingCharge: 0,
      discountAmount: 0,
      items: [{ id: 'item_1', variantId: 'variant_1', quantity: 1, unitPrice: 10000, totalPrice: 10000 }]
    };
    const fastify = makeFastify(order);
    const service = new OrdersService(fastify);

    await expect(
      service.adminUpdateOrderItems('admin_1', 'order_1', [{ orderItemId: 'item_WRONG', quantity: 2 }])
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('recalculates subtotal and total correctly for CONFIRMED order', async () => {
    const order = {
      id: 'order_1',
      status: 'CONFIRMED',
      subtotal: 10000,
      shippingCharge: 5000,
      discountAmount: 1000,
      items: [{ id: 'item_1', variantId: 'variant_1', quantity: 1, unitPrice: 10000, totalPrice: 10000 }]
    };
    const fastify = makeFastify(order);
    const service = new OrdersService(fastify);
    const result = await service.adminUpdateOrderItems(
      'admin_1',
      'order_1',
      [{ orderItemId: 'item_1', quantity: 2 }],
      'key_edit_1'
    );

    expect(result.subtotal).toBe(20000);
    expect(result.total).toBe(24000);
    // The guarded decrement semantics are unchanged by the move to the ledger.
    expect(fastify.prisma.inventory.updateMany).toHaveBeenCalledWith({
      where: { variantId: 'variant_1', quantity: { gte: 1 } },
      data: { quantity: { decrement: 1 } }
    });
    // Regression: a line edit used to move stock with no audit row at all.
    expect(fastify.prisma.inventoryAdjustment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        variantId: 'variant_1',
        type: 'ORDER_ITEM_EDIT',
        delta: -1,
        actorType: 'ADMIN',
        adminUserId: 'admin_1',
        actorLabel: 'ops@example.com',
        orderId: 'order_1',
        idempotencyKey: 'order-item:order_1:key_edit_1:variant_1'
      })
    });
  });

  it('restores inventory when reducing quantity on CONFIRMED order', async () => {
    const order = {
      id: 'order_1',
      status: 'CONFIRMED',
      subtotal: 20000,
      shippingCharge: 0,
      discountAmount: 0,
      items: [{ id: 'item_1', variantId: 'variant_1', quantity: 2, unitPrice: 10000, totalPrice: 20000 }]
    };
    const fastify = makeFastify(order);
    const service = new OrdersService(fastify);

    await service.adminUpdateOrderItems('admin_1', 'order_1', [{ orderItemId: 'item_1', quantity: 1 }]);

    expect(fastify.prisma.inventory.updateMany).toHaveBeenCalledWith({
      where: { variantId: 'variant_1' },
      data: { quantity: { increment: 1 } }
    });
    expect(fastify.prisma.inventoryAdjustment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: 'ORDER_ITEM_EDIT', delta: 1 })
    });
  });

  // Regression: the movement key must absorb a retry of the SAME edit while still letting a
  // later, genuinely different edit of the same line move stock again.
  it('retrying the same edit with the same idempotency-key does not move stock twice', async () => {
    const order = {
      id: 'order_1',
      status: 'CONFIRMED',
      subtotal: 10000,
      shippingCharge: 0,
      discountAmount: 0,
      items: [{ id: 'item_1', variantId: 'variant_1', quantity: 1, unitPrice: 10000, totalPrice: 10000 }]
    };
    const fastify = makeFastify(order);
    const service = new OrdersService(fastify);

    await service.adminUpdateOrderItems('admin_1', 'order_1', [{ orderItemId: 'item_1', quantity: 2 }], 'key_retry');
    await service.adminUpdateOrderItems('admin_1', 'order_1', [{ orderItemId: 'item_1', quantity: 2 }], 'key_retry');

    // Both attempts reached the ledger with the SAME key, so the second was refused and
    // reversed its own decrement: two decrements, one compensating increment.
    const decrements = fastify.prisma.inventory.updateMany.mock.calls.filter(
      ([args]) => (args as { data: { quantity: { decrement?: number } } }).data.quantity.decrement === 1
    );
    const reversals = fastify.prisma.inventory.updateMany.mock.calls.filter(
      ([args]) => (args as { data: { quantity: { increment?: number } } }).data.quantity.increment === 1
    );
    expect(decrements).toHaveLength(2);
    expect(reversals).toHaveLength(1);
  });

  it('a second, different edit of the same line is not swallowed as a duplicate', async () => {
    const order = {
      id: 'order_1',
      status: 'CONFIRMED',
      subtotal: 10000,
      shippingCharge: 0,
      discountAmount: 0,
      items: [{ id: 'item_1', variantId: 'variant_1', quantity: 1, unitPrice: 10000, totalPrice: 10000 }]
    };
    const fastify = makeFastify(order);
    const service = new OrdersService(fastify);

    await service.adminUpdateOrderItems('admin_1', 'order_1', [{ orderItemId: 'item_1', quantity: 2 }], 'key_a');
    await service.adminUpdateOrderItems('admin_1', 'order_1', [{ orderItemId: 'item_1', quantity: 3 }], 'key_b');

    const keys = fastify.prisma.inventoryAdjustment.create.mock.calls.map(
      ([args]) => (args as { data: { idempotencyKey: string } }).data.idempotencyKey
    );
    expect(new Set(keys).size).toBe(2);
  });

  it('works with PENDING_PAYMENT status without inventory changes', async () => {
    const order = {
      id: 'order_2',
      status: 'PENDING_PAYMENT',
      subtotal: 5000,
      shippingCharge: 0,
      discountAmount: 0,
      items: [{ id: 'item_2', variantId: 'variant_2', quantity: 1, unitPrice: 5000, totalPrice: 5000 }]
    };
    const fastify = makeFastify(order);
    const service = new OrdersService(fastify);
    const result = await service.adminUpdateOrderItems('admin_1', 'order_2', [{ orderItemId: 'item_2', quantity: 3 }]);

    expect(result.subtotal).toBe(15000);
    expect(result.total).toBe(15000);
    expect(fastify.prisma.inventory.updateMany).not.toHaveBeenCalled();
  });
});
