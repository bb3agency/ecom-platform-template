import { Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { OrdersService } from './orders.service';

const trackShipment = vi.fn();
vi.mock('@modules/shipping/shipping-provider', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createShippingAdapterForProvider: () => ({ trackShipment })
  };
});

/**
 * Transaction double for the delegates `applyStockMovement` touches, plus a shared ledger
 * so a replay raises the same Prisma unique violation Postgres would raise.
 */
function makeStockTx(extra: Record<string, unknown>) {
  const ledger = new Set<string>();
  const quantities = new Map<string, number>();
  const inventory = {
    updateMany: vi.fn(
      async (args: {
        where: { variantId: string };
        data: { quantity: { increment?: number; decrement?: number } };
      }) => {
        const current = quantities.get(args.where.variantId) ?? 0;
        quantities.set(
          args.where.variantId,
          current + (args.data.quantity.increment ?? 0) - (args.data.quantity.decrement ?? 0)
        );
        return { count: 1 };
      }
    ),
    findUnique: vi.fn(async (args: { where: { variantId: string } }) => ({
      quantity: quantities.get(args.where.variantId) ?? 0,
      lowStockThreshold: 0,
      lowStockAlerted: false
    }))
  };
  const inventoryAdjustment = {
    findUnique: async ({ where }: { where: { idempotencyKey: string } }) => (ledger.has(where.idempotencyKey) ? { id: 'adj' } : null),
    create: vi.fn(async (args: { data: { idempotencyKey: string } }) => {
      if (ledger.has(args.data.idempotencyKey)) {
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test'
        });
      }
      ledger.add(args.data.idempotencyKey);
      return { id: `adj_${ledger.size}` };
    })
  };
  return { tx: { inventory, inventoryAdjustment, ...extra }, inventory, inventoryAdjustment, ledger, quantities };
}

describe('OrdersService return restock', () => {
  function buildReturnHarness(status: string) {
    const returnRow = {
      id: 'rr_1',
      orderId: 'order_1',
      status,
      items: [
        { orderItemId: 'oi_1', quantity: 2 },
        // Two lines on the SAME variant: they must collapse into one movement, otherwise
        // the second would collide on the per-variant ledger key and be dropped.
        { orderItemId: 'oi_2', quantity: 1 }
      ]
    };
    const returnRequestUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const stock = makeStockTx({
      outboxMessage: { create: vi.fn().mockResolvedValue(undefined) },
      returnRequest: {
        updateMany: returnRequestUpdateMany,
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: 'rr_1',
          orderId: 'order_1',
          status: 'REFUNDED',
          adminNote: 'done [admin:admin_1]',
          updatedAt: new Date()
        })
      },
      orderItem: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'oi_1', variantId: 'variant_1', quantity: 5 },
          { id: 'oi_2', variantId: 'variant_1', quantity: 5 }
        ])
      }
    });

    const fastify = {
      prisma: {
        returnRequest: {
          findUnique: vi.fn().mockResolvedValue(returnRow),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: 'rr_1',
            orderId: 'order_1',
            status,
            adminNote: null,
            updatedAt: new Date()
          })
        },
        order: {
          findUnique: vi.fn().mockResolvedValue({
            orderNumber: 'ORD-1',
            items: [],
            user: { email: 'c@example.com', phone: null }
          })
        },
        user: { findUnique: vi.fn().mockResolvedValue({ email: 'ops@example.com' }) },
        $transaction: vi.fn(async (fn: (arg: unknown) => Promise<unknown>) => fn(stock.tx))
      },
      log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
      queues: { notifications: { add: vi.fn().mockResolvedValue(undefined) } },
      redis: null
    } as unknown as FastifyInstance;

    return { fastify, service: new OrdersService(fastify), stock, returnRequestUpdateMany };
  }

  // Regression: the return lifecycle never touched inventory at all, so returned goods
  // stayed "sold" forever and the variant never came back in stock.
  it('restocks the returned quantities when the return reaches REFUNDED', async () => {
    const { service, stock } = buildReturnHarness('PICKED_UP');

    const result = await service.adminUpdateReturnRequest('admin_1', 'rr_1', {
      status: 'REFUNDED',
      adminNote: 'done'
    });

    expect(result.status).toBe('REFUNDED');
    expect(stock.inventoryAdjustment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        variantId: 'variant_1',
        type: 'RETURN',
        // 2 + 1, summed across the two returned lines of the same variant.
        delta: 3,
        actorType: 'ADMIN',
        adminUserId: 'admin_1',
        actorLabel: 'ops@example.com',
        returnRequestId: 'rr_1',
        idempotencyKey: 'return:rr_1:variant_1'
      })
    });
    expect(stock.quantities.get('variant_1')).toBe(3);
  });

  it('does not restock on APPROVED or PICKED_UP — the goods are not back and checked yet', async () => {
    for (const status of ['APPROVED', 'PICKED_UP'] as const) {
      const { service, stock } = buildReturnHarness(status === 'APPROVED' ? 'REQUESTED' : 'APPROVED');
      await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status });
      expect(stock.inventory.updateMany).not.toHaveBeenCalled();
      expect(stock.inventoryAdjustment.create).not.toHaveBeenCalled();
    }
  });

  it('restocks exactly once when the same return is pushed to REFUNDED twice', async () => {
    const { service, stock } = buildReturnHarness('PICKED_UP');

    await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });
    expect(stock.quantities.get('variant_1')).toBe(3);

    // A second REFUNDED write (operator double-click, client retry). The movement key is
    // already in the ledger, so the increment is reversed and stock is unchanged.
    await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' });
    expect(stock.quantities.get('variant_1')).toBe(3);
    expect(stock.ledger.size).toBe(1);
  });

  it('refuses the restock transition when another actor already moved the return', async () => {
    const { service, returnRequestUpdateMany } = buildReturnHarness('PICKED_UP');
    returnRequestUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'REFUNDED' })
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });
});

describe('OrdersService adminSyncShipmentStatus cancel race', () => {
  function buildSyncHarness(casWins: boolean) {
    const transaction = vi.fn(async (fn: (arg: unknown) => Promise<unknown>) => fn(stock.tx));
    const orderUpdateMany = vi.fn().mockResolvedValue({ count: casWins ? 1 : 0 });
    const historyCreate = vi.fn().mockResolvedValue(undefined);
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const stock = makeStockTx({
      outboxMessage: { create: enqueue },
      orderStatusHistory: {
        create: historyCreate,
        findFirst: vi.fn().mockResolvedValue(null)
      },
      shipment: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      shipmentEvent: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
      order: { updateMany: orderUpdateMany },
      payment: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      couponUsage: {
        findMany: vi.fn().mockResolvedValue([]),
        delete: vi.fn().mockResolvedValue(undefined)
      }
    });

    const fastify = {
      prisma: {
        shipment: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'ship_1',
            provider: 'DELHIVERY',
            awbNumber: 'AWB1',
            status: 'IN_TRANSIT',
            order: {
              id: 'order_1',
              orderNumber: 'ORD-1',
              status: 'SHIPPED',
              paymentMode: 'PREPAID',
              user: { email: 'c@example.com', phone: null },
              payment: null,
              items: [{ variantId: 'variant_1', quantity: 2 }],
              statusHistory: [{ triggeredBy: 'PAYMENT_WEBHOOK' }]
            }
          })
        },
        $transaction: transaction
      },
      log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
      queues: { notifications: { add: vi.fn() }, refunds: { add: vi.fn() } },
      redis: null
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    return { service, stock, orderUpdateMany, historyCreate, transaction, enqueue };
  }

  // Regression: this path used a plain `tx.order.update`, so two concurrent manual syncs
  // both read SHIPPED and both ran the cancel side-effects.
  it('claims the cancel with a compare-and-set and restores stock when it wins', async () => {
    trackShipment.mockResolvedValue({ status: 'CANCELLED', events: [] });
    const { service, stock, orderUpdateMany } = buildSyncHarness(true);

    await service.adminSyncShipmentStatus('ship_1');

    expect(orderUpdateMany).toHaveBeenCalledWith({
      where: { id: 'order_1', status: 'SHIPPED' },
      data: { status: 'CANCELLED' }
    });
    expect(stock.inventoryAdjustment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'CANCELLATION',
        delta: 2,
        idempotencyKey: 'cancel:order_1:variant_1'
      })
    });
  });

  it('runs no cancel side-effects for the sync that loses the race', async () => {
    trackShipment.mockResolvedValue({ status: 'CANCELLED', events: [] });
    const { service, stock, historyCreate } = buildSyncHarness(false);

    await service.adminSyncShipmentStatus('ship_1');

    expect(stock.inventory.updateMany).not.toHaveBeenCalled();
    expect(stock.inventoryAdjustment.create).not.toHaveBeenCalled();
    expect(historyCreate).not.toHaveBeenCalled();
  });

  it('undoes the shipment change and tells the customer nothing when the order was cancelled meanwhile (S5-2)', async () => {
    trackShipment.mockResolvedValue({ status: 'DELIVERED', events: [] });
    const { service, transaction, enqueue } = buildSyncHarness(false);

    const result = await service.adminSyncShipmentStatus('ship_1');

    await expect(transaction.mock.results[0]!.value).rejects.toThrow('order moved');
    expect(result).toMatchObject({ synced: false, message: expect.stringContaining('updated at the same moment') });
    expect(enqueue).not.toHaveBeenCalled();
  });
});
