import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { OrdersService } from './orders.service';

/**
 * `stockDeducted`: the side-effect job of this order has run (its history marker exists).
 * `lockedOrder`: what the order looks like once the edit holds its row lock.
 */
function makeFastify(
  order: Record<string, unknown> | null,
  {
    stockDeducted = true,
    lockedOrder = order,
    shelf = 9
  }: { stockDeducted?: boolean; lockedOrder?: Record<string, unknown> | null; shelf?: number } = {}
) {
  const lock = vi.fn().mockResolvedValue([]);
  const lockedFindUnique = vi.fn().mockResolvedValue(lockedOrder);
  const historyFindFirst = vi.fn(async (args: { where: { triggeredBy?: string } }) =>
    args.where.triggeredBy === 'COD_ORDER_CREATED' || args.where.triggeredBy === 'PREPAID_CONFIRMED'
      ? stockDeducted
        ? { id: 'hist_deducted' }
        : null
      : { id: 'hist_born_confirmed' }
  );
  const inventoryUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
  // Stock now moves through the movement ledger, so the double needs the read-back and the
  // ledger insert as well as the guarded updateMany.
  const inventoryFindUnique = vi
    .fn()
    .mockResolvedValue({ quantity: shelf, lowStockThreshold: 0, lowStockAlerted: false });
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
  const outboxCreate = vi.fn().mockResolvedValue({});

  return {
    lock,
    lockedFindUnique,
    outboxCreate,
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
      inventoryAdjustment: { findUnique: async ({ where }: { where: { idempotencyKey: string } }) => (ledgerKeys.has(where.idempotencyKey) ? { id: 'adj' } : null), create: inventoryAdjustmentCreate },
      user: { findUnique: vi.fn().mockResolvedValue({ email: 'ops@example.com' }) },
      orderStatusHistory: {
        create: historyCreate
      },
      $transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          inventory: { updateMany: inventoryUpdateMany, findUnique: inventoryFindUnique },
          inventoryAdjustment: { findUnique: async ({ where }: { where: { idempotencyKey: string } }) => (ledgerKeys.has(where.idempotencyKey) ? { id: 'adj' } : null), create: inventoryAdjustmentCreate },
          $queryRaw: lock,
          orderItem: { update: orderItemUpdate },
          order: { findUnique: lockedFindUnique, update: orderUpdate },
          orderStatusHistory: { create: historyCreate, findFirst: historyFindFirst },
          // Only reachable through the transaction: the invoice job commits with the edit.
          outboxMessage: { create: outboxCreate }
        })
      )
    },
    config: {},
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance & {
    lock: typeof lock;
    lockedFindUnique: typeof lockedFindUnique;
    outboxCreate: typeof outboxCreate;
    prisma: {
      order: { update: typeof orderUpdate };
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

  it('writes the edit as made by ADMIN, with the admin id only in the internal part of the note', async () => {
    const fastify = makeFastify({
      id: 'order_1',
      status: 'CONFIRMED',
      subtotal: 10000,
      shippingCharge: 0,
      discountAmount: 0,
      total: 10000,
      items: [{ id: 'item_1', variantId: 'variant_1', quantity: 1, unitPrice: 10000, totalPrice: 10000 }]
    });
    await new OrdersService(fastify).adminUpdateOrderItems('admin_1', 'order_1', [
      { orderItemId: 'item_1', quantity: 2 }
    ]);
    const { create } = (fastify.prisma as unknown as { orderStatusHistory: { create: ReturnType<typeof vi.fn> } })
      .orderStatusHistory;
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        triggeredBy: 'ADMIN',
        note: 'Items updated by admin — order total ₹100 → ₹200 [admin:admin_1]'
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

  describe('before the side-effect job has deducted the stock', () => {
    const codOrder = (quantity: number) => ({
      id: 'order_1',
      status: 'CONFIRMED',
      paymentMode: 'COD',
      subtotal: 10000 * quantity,
      shippingCharge: 0,
      discountAmount: 0,
      payment: { id: 'pay_1', status: 'CREATED', amount: 10000 * quantity },
      items: [
        { id: 'item_1', variantId: 'variant_1', quantity, unitPrice: 10000, totalPrice: 10000 * quantity }
      ]
    });

    // The job deducts the quantities it finds. Moving stock here as well counted the change twice.
    it.each([
      [2, 1],
      [1, 2]
    ])('changes %i to %i without moving stock', async (from, to) => {
      const fastify = makeFastify(codOrder(from), { stockDeducted: false });
      const result = await new OrdersService(fastify).adminUpdateOrderItems('admin_1', 'order_1', [
        { orderItemId: 'item_1', quantity: to }
      ]);
      expect(result.total).toBe(10000 * to);
      expect(fastify.prisma.inventory.updateMany).not.toHaveBeenCalled();
      expect(fastify.prisma.inventoryAdjustment.create).not.toHaveBeenCalled();
    });

    it('refuses an increase the job could not deduct', async () => {
      const fastify = makeFastify(codOrder(1), { stockDeducted: false, shelf: 1 });
      await expect(
        new OrdersService(fastify).adminUpdateOrderItems('admin_1', 'order_1', [
          { orderItemId: 'item_1', quantity: 2 }
        ])
      ).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK', statusCode: 422 });
      expect(fastify.prisma.order.update).not.toHaveBeenCalled();
    });

    it('locks the order before it reads the state it decides on', async () => {
      const fastify = makeFastify(codOrder(2));
      await new OrdersService(fastify).adminUpdateOrderItems('admin_1', 'order_1', [
        { orderItemId: 'item_1', quantity: 1 }
      ]);
      expect((fastify.lock.mock.calls[0] as [string[]])[0].join('?')).toContain('FOR NO KEY UPDATE');
      expect(fastify.lock.mock.invocationCallOrder[0]).toBeLessThan(
        fastify.lockedFindUnique.mock.invocationCallOrder[0] as number
      );
    });

    it.each([
      ['another edit changed a quantity', { ...codOrder(3) }],
      ['the order was cancelled', { ...codOrder(2), status: 'CANCELLED' }],
      ['the payment was captured', { ...codOrder(2), payment: { id: 'pay_1', status: 'CAPTURED', amount: 20000 } }]
    ])('refuses the edit when %s in the meantime', async (_label, lockedOrder) => {
      const fastify = makeFastify(codOrder(2), { lockedOrder });
      await expect(
        new OrdersService(fastify).adminUpdateOrderItems('admin_1', 'order_1', [
          { orderItemId: 'item_1', quantity: 1 }
        ])
      ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
      expect(fastify.prisma.inventory.updateMany).not.toHaveBeenCalled();
      expect(fastify.prisma.order.update).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['CONFIRMED', 1, true],
    ['CONFIRMED', 2, false], // nothing changed
    ['PENDING_PAYMENT', 1, false] // not invoiced yet
  ])('queues the invoice replacement with the edit (%s, 2 to %i: %s)', async (status, quantity, queued) => {
    const fastify = makeFastify({
      id: 'order_1',
      status,
      subtotal: 20000,
      shippingCharge: 0,
      discountAmount: 0,
      items: [{ id: 'item_1', variantId: 'variant_1', quantity: 2, unitPrice: 10000, totalPrice: 20000 }]
    });
    await new OrdersService(fastify).adminUpdateOrderItems('admin_1', 'order_1', [{ orderItemId: 'item_1', quantity }]);

    expect(fastify.outboxCreate.mock.calls).toEqual(
      queued
        ? [[{ data: { queueName: 'orderProcessing', jobName: 'generate-invoice', payload: { orderId: 'order_1', orderEdited: true, editedAt: expect.any(String) } } }]]
        : []
    );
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

  describe('once a courier shipment exists', () => {
    const cod = {
      id: 'order_1',
      status: 'CONFIRMED',
      paymentMode: 'COD',
      total: 10000,
      subtotal: 10000,
      shippingCharge: 0,
      discountAmount: 0,
      items: [{ id: 'item_1', variantId: 'variant_1', quantity: 1, unitPrice: 10000, totalPrice: 10000 }],
      payment: { id: 'pay_1', status: 'CREATED', amount: 10000 }
    };
    const edit = (shipment: { status: string } | null) => {
      // The booking is seen under the row lock only: it was recorded after the first read.
      const fastify = makeFastify(cod, { lockedOrder: { ...cod, shipment } });
      const result = new OrdersService(fastify).adminUpdateOrderItems('admin_1', 'order_1', [
        { orderItemId: 'item_1', quantity: 2 }
      ]);
      return { fastify, result };
    };

    it.each(['PENDING', 'BOOKED'])('refuses the edit while the shipment is %s', async (status) => {
      const { fastify, result } = edit({ status });
      await expect(result).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining('courier shipment has already been started')
      });
      expect(fastify.prisma.order.update).not.toHaveBeenCalled();
    });

    it.each([null, { status: 'CANCELLED' }])('allows it when nothing is booked (%o)', async (shipment) => {
      await expect(edit(shipment).result).resolves.toMatchObject({ total: 20000 });
    });
  });
});
