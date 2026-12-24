import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import type { Prisma as PrismaTypes } from '@prisma/client';
import {
  applyStockMovement,
  applyStockMovements,
  buildStockIdempotencyKey,
  InsufficientStockError,
  MissingInventoryRowError
} from './apply-stock-movement';

/**
 * A fake transaction client that keeps real state.
 *
 * Asserting on call arguments would only prove we called Prisma a certain way; tracking the
 * quantity and the unique index lets the tests prove the properties we actually care about —
 * that the guard refuses an oversell and that a replayed movement leaves the shelf untouched.
 */
type LedgerRow = {
  variantId: string;
  delta: number;
  quantityBefore: number | null;
  quantityAfter: number;
  type: string;
  reason: string | null;
  actorType: string;
  adminUserId: string | null;
  actorLabel: string | null;
  orderId: string | null;
  returnRequestId: string | null;
  batchId: string | null;
  idempotencyKey: string | null;
};

type InventoryRow = { quantity: number; lowStockThreshold: number; lowStockAlerted: boolean };

function createFakeTx(initial: Record<string, InventoryRow>) {
  const inventory = new Map<string, InventoryRow>(Object.entries(initial).map(([k, v]) => [k, { ...v }]));
  const ledger: LedgerRow[] = [];
  const keys = new Set<string>();

  const tx = {
    inventory: {
      updateMany: async (args: {
        where: { variantId: string; quantity?: { gte: number }; lowStockAlerted?: boolean };
        data: { quantity?: { decrement?: number; increment?: number }; lowStockAlerted?: boolean };
      }) => {
        const row = inventory.get(args.where.variantId);
        if (!row) return { count: 0 };
        if (args.where.quantity?.gte !== undefined && row.quantity < args.where.quantity.gte) {
          return { count: 0 };
        }
        if (args.where.lowStockAlerted !== undefined && row.lowStockAlerted !== args.where.lowStockAlerted) {
          return { count: 0 };
        }
        if (args.data.quantity?.decrement !== undefined) row.quantity -= args.data.quantity.decrement;
        if (args.data.quantity?.increment !== undefined) row.quantity += args.data.quantity.increment;
        if (args.data.lowStockAlerted !== undefined) row.lowStockAlerted = args.data.lowStockAlerted;
        return { count: 1 };
      },
      findUnique: async (args: { where: { variantId: string } }) => {
        const row = inventory.get(args.where.variantId);
        return row ? { ...row } : null;
      }
    },
    inventoryAdjustment: {
      findUnique: async ({ where }: { where: { idempotencyKey: string } }) => (keys.has(where.idempotencyKey) ? { id: 'adj' } : null),
      create: async (args: { data: LedgerRow }) => {
        const key = args.data.idempotencyKey;
        if (key && keys.has(key)) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: 'test',
            meta: { target: ['idempotencyKey'] }
          });
        }
        if (key) keys.add(key);
        ledger.push({ ...args.data });
        return args.data;
      }
    }
  };

  return {
    tx: tx as unknown as PrismaTypes.TransactionClient,
    quantityOf: (variantId: string) => inventory.get(variantId)?.quantity,
    rowOf: (variantId: string) => inventory.get(variantId),
    ledger
  };
}

const SYSTEM = { type: 'SYSTEM' as const };

describe('buildStockIdempotencyKey', () => {
  it('is deterministic, so a retry recomputes the same key', () => {
    const a = buildStockIdempotencyKey('sale', 'order-1', 'variant-1');
    const b = buildStockIdempotencyKey('sale', 'order-1', 'variant-1');
    expect(a).toBe(b);
    expect(a).toBe('sale:order-1:variant-1');
  });

  it('separates causes for the same reference, so a release and a cancel are independent', () => {
    expect(buildStockIdempotencyKey('cancel', 'order-1', 'v1')).not.toBe(
      buildStockIdempotencyKey('return', 'order-1', 'v1')
    );
  });
});

describe('applyStockMovement — taking stock off the shelf', () => {
  it('deducts and records the movement with an exact before/after snapshot', async () => {
    const f = createFakeTx({ v1: { quantity: 10, lowStockThreshold: 5, lowStockAlerted: false } });

    const result = await applyStockMovement(f.tx, {
      variantId: 'v1',
      delta: -3,
      type: 'SALE',
      idempotencyKey: 'sale:o1:v1',
      orderId: 'o1',
      actor: SYSTEM
    });

    expect(result).toEqual({ applied: true, quantityBefore: 10, quantityAfter: 7 });
    expect(f.quantityOf('v1')).toBe(7);
    expect(f.ledger).toHaveLength(1);
    expect(f.ledger[0]).toMatchObject({
      variantId: 'v1',
      delta: -3,
      quantityBefore: 10,
      quantityAfter: 7,
      type: 'SALE',
      orderId: 'o1'
    });
  });

  it('refuses to oversell and writes no ledger row', async () => {
    const f = createFakeTx({ v1: { quantity: 2, lowStockThreshold: 5, lowStockAlerted: false } });

    await expect(
      applyStockMovement(f.tx, {
        variantId: 'v1',
        delta: -3,
        type: 'SALE',
        idempotencyKey: 'sale:o1:v1',
        actor: SYSTEM
      })
    ).rejects.toBeInstanceOf(InsufficientStockError);

    expect(f.quantityOf('v1')).toBe(2);
    expect(f.ledger).toHaveLength(0);
  });

  it('allows a deduction down to exactly zero', async () => {
    const f = createFakeTx({ v1: { quantity: 3, lowStockThreshold: 5, lowStockAlerted: false } });

    const result = await applyStockMovement(f.tx, {
      variantId: 'v1',
      delta: -3,
      type: 'SALE',
      idempotencyKey: 'sale:o1:v1',
      actor: SYSTEM
    });

    expect(result).toEqual({ applied: true, quantityBefore: 3, quantityAfter: 0 });
    expect(f.quantityOf('v1')).toBe(0);
  });
});

describe('applyStockMovement — idempotency', () => {
  it('a replayed movement leaves the shelf untouched and reports applied: false', async () => {
    const f = createFakeTx({ v1: { quantity: 10, lowStockThreshold: 5, lowStockAlerted: false } });
    const movement = {
      variantId: 'v1',
      delta: +4,
      type: 'CANCELLATION' as const,
      idempotencyKey: 'cancel:o1:v1',
      orderId: 'o1',
      actor: SYSTEM
    };

    const first = await applyStockMovement(f.tx, movement);
    const second = await applyStockMovement(f.tx, movement);
    const third = await applyStockMovement(f.tx, movement);

    expect(first).toEqual({ applied: true, quantityBefore: 10, quantityAfter: 14 });
    expect(second).toEqual({ applied: false, quantityBefore: null, quantityAfter: null });
    expect(third).toEqual({ applied: false, quantityBefore: null, quantityAfter: null });

    // The whole point: three cancel restores, one restore's worth of stock.
    expect(f.quantityOf('v1')).toBe(14);
    expect(f.ledger).toHaveLength(1);
  });

  it('reverses its own deduction on a duplicate, so a replayed sale does not double-deduct', async () => {
    const f = createFakeTx({ v1: { quantity: 10, lowStockThreshold: 5, lowStockAlerted: false } });
    const movement = {
      variantId: 'v1',
      delta: -2,
      type: 'SALE' as const,
      idempotencyKey: 'sale:o1:v1',
      actor: SYSTEM
    };

    await applyStockMovement(f.tx, movement);
    await applyStockMovement(f.tx, movement);

    expect(f.quantityOf('v1')).toBe(8);
    expect(f.ledger).toHaveLength(1);
  });

  it('reports a repeat of the sale that emptied the shelf as done, not as out of stock', async () => {
    const f = createFakeTx({ v1: { quantity: 2, lowStockThreshold: 5, lowStockAlerted: false } });
    const movement = {
      variantId: 'v1',
      delta: -2,
      type: 'SALE' as const,
      idempotencyKey: 'sale:o1:v1',
      actor: SYSTEM
    };

    await applyStockMovement(f.tx, movement);

    await expect(applyStockMovement(f.tx, movement)).resolves.toMatchObject({ applied: false });
    expect(f.quantityOf('v1')).toBe(0);
  });

  it('never lets the ledger insert fail on a repeat, which would end the shared transaction', async () => {
    const f = createFakeTx({ v1: { quantity: 10, lowStockThreshold: 5, lowStockAlerted: false } });
    const create = vi.spyOn(f.tx.inventoryAdjustment, 'create');
    const movement = {
      variantId: 'v1',
      delta: -2,
      type: 'SALE' as const,
      idempotencyKey: 'sale:o1:v1',
      actor: SYSTEM
    };

    await applyStockMovement(f.tx, movement);
    await applyStockMovement(f.tx, movement);

    expect(create).toHaveBeenCalledTimes(1);
  });

  it('distinguishes two different causes against the same order', async () => {
    const f = createFakeTx({ v1: { quantity: 10, lowStockThreshold: 5, lowStockAlerted: false } });

    await applyStockMovement(f.tx, {
      variantId: 'v1',
      delta: +1,
      type: 'CANCELLATION',
      idempotencyKey: buildStockIdempotencyKey('cancel', 'o1', 'v1'),
      actor: SYSTEM
    });
    await applyStockMovement(f.tx, {
      variantId: 'v1',
      delta: +1,
      type: 'RETURN',
      idempotencyKey: buildStockIdempotencyKey('return', 'o1', 'v1'),
      actor: SYSTEM
    });

    expect(f.quantityOf('v1')).toBe(12);
    expect(f.ledger).toHaveLength(2);
  });
});

describe('applyStockMovement — low-stock re-arming', () => {
  it('clears lowStockAlerted when a restock clears the threshold', async () => {
    const f = createFakeTx({ v1: { quantity: 1, lowStockThreshold: 5, lowStockAlerted: true } });

    await applyStockMovement(f.tx, {
      variantId: 'v1',
      delta: +20,
      type: 'MANUAL_ADJUST',
      idempotencyKey: 'adjust:k1:v1',
      actor: { type: 'ADMIN', adminUserId: 'admin-1', label: 'ops@example.com' }
    });

    expect(f.rowOf('v1')).toMatchObject({ quantity: 21, lowStockAlerted: false });
  });

  it('leaves the flag set when the restock stays at or below the threshold', async () => {
    const f = createFakeTx({ v1: { quantity: 1, lowStockThreshold: 5, lowStockAlerted: true } });

    await applyStockMovement(f.tx, {
      variantId: 'v1',
      delta: +4,
      type: 'CANCELLATION',
      idempotencyKey: 'cancel:o1:v1',
      actor: SYSTEM
    });

    expect(f.rowOf('v1')).toMatchObject({ quantity: 5, lowStockAlerted: true });
  });

  it('records the acting admin so history can answer "who changed this"', async () => {
    const f = createFakeTx({ v1: { quantity: 4, lowStockThreshold: 5, lowStockAlerted: false } });

    await applyStockMovement(f.tx, {
      variantId: 'v1',
      delta: -1,
      type: 'MANUAL_ADJUST',
      idempotencyKey: 'adjust:k1:v1',
      reason: 'Damaged in transit',
      actor: { type: 'ADMIN', adminUserId: 'admin-7', label: 'priya@example.com' }
    });

    expect(f.ledger[0]).toMatchObject({
      actorType: 'ADMIN',
      adminUserId: 'admin-7',
      actorLabel: 'priya@example.com',
      reason: 'Damaged in transit'
    });
  });
});

describe('applyStockMovement — guards', () => {
  it('rejects a zero delta rather than writing a meaningless ledger row', async () => {
    const f = createFakeTx({ v1: { quantity: 5, lowStockThreshold: 5, lowStockAlerted: false } });

    await expect(
      applyStockMovement(f.tx, {
        variantId: 'v1',
        delta: 0,
        type: 'MANUAL_ADJUST',
        idempotencyKey: 'adjust:k1:v1',
        actor: SYSTEM
      })
    ).rejects.toBeInstanceOf(TypeError);
    expect(f.ledger).toHaveLength(0);
  });

  it('rejects a missing idempotency key', async () => {
    const f = createFakeTx({ v1: { quantity: 5, lowStockThreshold: 5, lowStockAlerted: false } });

    await expect(
      applyStockMovement(f.tx, {
        variantId: 'v1',
        delta: -1,
        type: 'SALE',
        idempotencyKey: '',
        actor: SYSTEM
      })
    ).rejects.toBeInstanceOf(TypeError);
  });

  it('reports a missing inventory row rather than silently doing nothing', async () => {
    const f = createFakeTx({});

    await expect(
      applyStockMovement(f.tx, {
        variantId: 'ghost',
        delta: +1,
        type: 'RETURN',
        idempotencyKey: 'return:r1:ghost',
        actor: SYSTEM
      })
    ).rejects.toBeInstanceOf(MissingInventoryRowError);
  });

  it('truncates a fractional delta instead of corrupting the count', async () => {
    const f = createFakeTx({ v1: { quantity: 10, lowStockThreshold: 5, lowStockAlerted: false } });

    const result = await applyStockMovement(f.tx, {
      variantId: 'v1',
      delta: -2.7,
      type: 'SALE',
      idempotencyKey: 'sale:o1:v1',
      actor: SYSTEM
    });

    expect(result).toEqual({ applied: true, quantityBefore: 10, quantityAfter: 8 });
    expect(f.quantityOf('v1')).toBe(8);
  });
});

describe('applyStockMovements', () => {
  it('touches variants in a deterministic order so concurrent multi-line orders cannot deadlock', async () => {
    const f = createFakeTx({
      'v-b': { quantity: 5, lowStockThreshold: 5, lowStockAlerted: false },
      'v-a': { quantity: 5, lowStockThreshold: 5, lowStockAlerted: false }
    });

    await applyStockMovements(f.tx, [
      { variantId: 'v-b', delta: -1, type: 'SALE', idempotencyKey: 'sale:o1:v-b', actor: SYSTEM },
      { variantId: 'v-a', delta: -1, type: 'SALE', idempotencyKey: 'sale:o1:v-a', actor: SYSTEM }
    ]);

    expect(f.ledger.map((row) => row.variantId)).toEqual(['v-a', 'v-b']);
  });

  it('returns results in the caller’s input order, not the internal lock order', async () => {
    const f = createFakeTx({
      'v-b': { quantity: 5, lowStockThreshold: 5, lowStockAlerted: false },
      'v-a': { quantity: 5, lowStockThreshold: 5, lowStockAlerted: false }
    });

    // 'v-b' is first for the caller but second in lock order, so a results array that
    // followed the lock order would silently mis-pair every caller that zips the two.
    const results = await applyStockMovements(f.tx, [
      { variantId: 'v-b', delta: -2, type: 'SALE', idempotencyKey: 'sale:o1:v-b', actor: SYSTEM },
      { variantId: 'v-a', delta: -1, type: 'SALE', idempotencyKey: 'sale:o1:v-a', actor: SYSTEM }
    ]);

    expect(results[0]).toEqual({ applied: true, quantityBefore: 5, quantityAfter: 3 });
    expect(results[1]).toEqual({ applied: true, quantityBefore: 5, quantityAfter: 4 });
  });

  it('propagates a shortfall on any line so the caller can abort the whole order', async () => {
    const f = createFakeTx({
      'v-a': { quantity: 5, lowStockThreshold: 5, lowStockAlerted: false },
      'v-b': { quantity: 0, lowStockThreshold: 5, lowStockAlerted: false }
    });

    await expect(
      applyStockMovements(f.tx, [
        { variantId: 'v-a', delta: -1, type: 'SALE', idempotencyKey: 'sale:o1:v-a', actor: SYSTEM },
        { variantId: 'v-b', delta: -1, type: 'SALE', idempotencyKey: 'sale:o1:v-b', actor: SYSTEM }
      ])
    ).rejects.toBeInstanceOf(InsufficientStockError);
  });
});
