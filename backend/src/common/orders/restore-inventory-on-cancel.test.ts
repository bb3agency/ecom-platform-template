import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  restoreOrderInventoryOnCancel,
  shouldRestoreInventoryOnCancel
} from './restore-inventory-on-cancel';

/**
 * Minimal transaction double covering the delegates `applyStockMovement` touches.
 * The ledger set records deterministic keys, so a replayed restore is simulated by
 * raising the same Prisma unique violation Postgres would raise.
 */
function makeTx(options?: { quantity?: number }) {
  const ledger = new Set<string>();
  const quantities = new Map<string, number>();
  const start = options?.quantity ?? 10;
  const tx = {
    orderStatusHistory: { findFirst: vi.fn() },
    inventory: {
      updateMany: vi.fn(
        async (args: {
          where: { variantId: string };
          data: { quantity: { increment?: number; decrement?: number } };
        }) => {
          const current = quantities.get(args.where.variantId) ?? start;
          quantities.set(
            args.where.variantId,
            current + (args.data.quantity.increment ?? 0) - (args.data.quantity.decrement ?? 0)
          );
          return { count: 1 };
        }
      ),
      findUnique: vi.fn(async (args: { where: { variantId: string } }) => ({
        quantity: quantities.get(args.where.variantId) ?? start,
        lowStockThreshold: 0,
        lowStockAlerted: false
      }))
    },
    inventoryAdjustment: {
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
    }
  };
  return { tx, ledger, quantities };
}

describe('restore-inventory-on-cancel', () => {
  it('always restores prepaid order inventory on cancel', async () => {
    const { tx, ledger } = makeTx();
    const order = {
      id: 'order_1',
      paymentMode: 'PREPAID',
      items: [{ variantId: 'v1', quantity: 2 }]
    };

    expect(await shouldRestoreInventoryOnCancel(tx as never, order)).toBe(true);
    const summary = await restoreOrderInventoryOnCancel(tx as never, order);

    expect(summary.eligible).toBe(true);
    expect(summary.restored).toEqual([{ variantId: 'v1', quantity: 2 }]);
    expect([...ledger]).toEqual(['cancel:order_1:v1']);
  });

  it('skips COD inventory restore before worker side effects complete', async () => {
    const { tx } = makeTx();
    tx.orderStatusHistory.findFirst.mockResolvedValue(null);
    const order = {
      id: 'order_cod',
      paymentMode: 'COD',
      items: [{ variantId: 'v1', quantity: 1 }],
      statusHistory: [{ triggeredBy: 'SYSTEM' }]
    };

    expect(await shouldRestoreInventoryOnCancel(tx as never, order)).toBe(false);
    expect(await restoreOrderInventoryOnCancel(tx as never, order)).toEqual({
      eligible: false,
      restored: [],
      alreadyRestored: []
    });
    expect(tx.inventory.updateMany).not.toHaveBeenCalled();
  });

  it('restores COD inventory after COD_ORDER_CREATED worker history exists', async () => {
    const { tx } = makeTx();
    tx.orderStatusHistory.findFirst.mockResolvedValue({ id: 'hist_1' });
    const order = {
      id: 'order_cod',
      paymentMode: 'COD',
      items: [{ variantId: 'v1', quantity: 1 }],
      statusHistory: [{ triggeredBy: 'COD_ORDER_CREATED' }]
    };

    expect(await shouldRestoreInventoryOnCancel(tx as never, order)).toBe(true);
    const summary = await restoreOrderInventoryOnCancel(tx as never, order);
    expect(summary.restored).toEqual([{ variantId: 'v1', quantity: 1 }]);
    expect(tx.inventoryAdjustment.create).toHaveBeenCalledOnce();
  });

  it('skips new-flow PREPAID restore before the PREPAID_CONFIRMED deduction ran (no phantom stock)', async () => {
    const { tx } = makeTx();
    tx.orderStatusHistory.findFirst.mockImplementation(
      async (args: { where: { triggeredBy?: string; fromStatus?: null } }) =>
        args.where.fromStatus === null ? { id: 'hist_born_confirmed' } : null
    );
    const order = {
      id: 'order_new_flow',
      paymentMode: 'PREPAID',
      items: [{ variantId: 'v1', quantity: 3 }],
      statusHistory: [{ triggeredBy: 'SYSTEM' }]
    };

    expect(await shouldRestoreInventoryOnCancel(tx as never, order)).toBe(false);
    await restoreOrderInventoryOnCancel(tx as never, order);
    expect(tx.inventory.updateMany).not.toHaveBeenCalled();
  });

  it('restores new-flow PREPAID inventory once the PREPAID_CONFIRMED history row exists', async () => {
    const { tx } = makeTx();
    const order = {
      id: 'order_new_flow',
      paymentMode: 'PREPAID',
      items: [{ variantId: 'v1', quantity: 3 }],
      statusHistory: [{ triggeredBy: 'SYSTEM' }, { triggeredBy: 'PREPAID_CONFIRMED' }]
    };

    expect(await shouldRestoreInventoryOnCancel(tx as never, order)).toBe(true);
    expect(tx.orderStatusHistory.findFirst).not.toHaveBeenCalled();
  });

  // The cancel paths load the history first and claim the status after, so the deduction can
  // commit in between. Trusting the stale list left the sold units off the shelf for good.
  it('restores new-flow PREPAID inventory when the deduction committed after the history was read', async () => {
    const { tx } = makeTx();
    tx.orderStatusHistory.findFirst.mockImplementation(async (args: { where: { triggeredBy?: string } }) =>
      args.where.triggeredBy === 'PREPAID_CONFIRMED' ? { id: 'hist_marker' } : null
    );
    const staleHistory = [{ triggeredBy: 'SYSTEM', fromStatus: null, toStatus: 'CONFIRMED' }];
    const order = {
      id: 'order_new_flow',
      paymentMode: 'PREPAID',
      items: [{ variantId: 'v1', quantity: 3 }],
      statusHistory: staleHistory
    };

    expect(await shouldRestoreInventoryOnCancel(tx as never, order)).toBe(true);

    tx.orderStatusHistory.findFirst.mockResolvedValue(null);
    expect(await shouldRestoreInventoryOnCancel(tx as never, order)).toBe(false);
  });

  it('restores old-flow PREPAID inventory (born PENDING_PAYMENT, deducted at confirmation)', async () => {
    const { tx } = makeTx();
    tx.orderStatusHistory.findFirst.mockResolvedValue(null);

    expect(
      await shouldRestoreInventoryOnCancel(tx as never, {
        id: 'order_old_flow',
        paymentMode: 'PREPAID',
        items: [{ variantId: 'v1', quantity: 1 }],
        statusHistory: [{ triggeredBy: 'PAYMENT_WEBHOOK' }]
      })
    ).toBe(true);
  });

  // Regression: before deterministic ledger keys, a replayed cancel (retried queue job, or
  // a second actor on a cancel path without a status CAS) restored the same units twice.
  it('restores exactly once when the same cancel is replayed', async () => {
    const { tx, quantities } = makeTx({ quantity: 5 });
    const order = {
      id: 'order_replay',
      paymentMode: 'PREPAID',
      items: [{ variantId: 'v1', quantity: 2 }]
    };

    const first = await restoreOrderInventoryOnCancel(tx as never, order);
    expect(first.restored).toEqual([{ variantId: 'v1', quantity: 2 }]);
    expect(quantities.get('v1')).toBe(7);

    const second = await restoreOrderInventoryOnCancel(tx as never, order);
    expect(second.restored).toEqual([]);
    expect(second.alreadyRestored).toEqual([{ variantId: 'v1', quantity: 2 }]);
    // The duplicate movement reversed its own increment, so stock is unchanged.
    expect(quantities.get('v1')).toBe(7);
  });

  // Regression: the summary used to re-derive the result pairing by sorting its own inputs.
  // applyStockMovements locks in variantId order but reports in the CALLER's order, so any
  // multi-line order whose variantIds were not already sorted got its lines mislabelled.
  it('names the right variants when the order lines are not in sorted variantId order', async () => {
    const { tx, ledger } = makeTx();
    // v_zebra is restored for the first time; v_alpha's movement is already on the ledger.
    // The summary must put the unsorted-FIRST line in `restored` and the other in
    // `alreadyRestored` — swapping them is exactly what the old sort did.
    ledger.add('cancel:order_mixed:v_alpha');

    const summary = await restoreOrderInventoryOnCancel(tx as never, {
      id: 'order_mixed',
      paymentMode: 'PREPAID',
      items: [
        { variantId: 'v_zebra', quantity: 4 },
        { variantId: 'v_alpha', quantity: 7 }
      ]
    });

    expect(summary.restored).toEqual([{ variantId: 'v_zebra', quantity: 4 }]);
    expect(summary.alreadyRestored).toEqual([{ variantId: 'v_alpha', quantity: 7 }]);
  });

  it('records the acting actor and reason on the ledger row', async () => {
    const { tx } = makeTx();
    await restoreOrderInventoryOnCancel(
      tx as never,
      { id: 'order_actor', paymentMode: 'PREPAID', items: [{ variantId: 'v1', quantity: 1 }] },
      {
        actor: { type: 'ADMIN', adminUserId: 'admin_1', label: 'ops@example.com' },
        reason: 'cancelled by admin'
      }
    );

    expect(tx.inventoryAdjustment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        variantId: 'v1',
        type: 'CANCELLATION',
        delta: 1,
        actorType: 'ADMIN',
        adminUserId: 'admin_1',
        actorLabel: 'ops@example.com',
        orderId: 'order_actor',
        reason: 'cancelled by admin',
        idempotencyKey: 'cancel:order_actor:v1'
      })
    });
  });
});
