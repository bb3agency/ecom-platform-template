import { Prisma, StockActorType, StockMovementType } from '@prisma/client';

/**
 * Who caused a stock movement. `label` is denormalised into the ledger row on purpose so
 * the history stays readable after an admin user is deleted or offboarded.
 */
export type StockActor = {
  type: StockActorType;
  adminUserId?: string | null;
  label?: string | null;
};

export type StockMovementInput = {
  variantId: string;
  /** Signed, non-zero, integer. Negative takes stock off the shelf. */
  delta: number;
  type: StockMovementType;
  /**
   * DETERMINISTIC key derived from the cause and its reference — see buildStockIdempotencyKey.
   * Never a random UUID: the whole point is that a retry recomputes the same string.
   */
  idempotencyKey: string;
  reason?: string | null;
  actor: StockActor;
  orderId?: string | null;
  returnRequestId?: string | null;
  batchId?: string | null;
};

export type StockMovementResult =
  | { applied: true; quantityBefore: number; quantityAfter: number }
  /** This exact movement already happened. Stock was left untouched. */
  | { applied: false; quantityBefore: null; quantityAfter: null };

/** The guard refused: not enough on the shelf to take `delta` off it. */
export class InsufficientStockError extends Error {
  readonly code = 'INSUFFICIENT_STOCK';

  constructor(
    readonly variantId: string,
    readonly requested: number
  ) {
    super(`Insufficient stock for variant ${variantId}: ${requested} requested`);
    this.name = 'InsufficientStockError';
  }
}

/** No Inventory row exists for the variant, so there is nothing to move. */
export class MissingInventoryRowError extends Error {
  readonly code = 'INVENTORY_ROW_MISSING';

  constructor(readonly variantId: string) {
    super(`No inventory row for variant ${variantId}`);
    this.name = 'MissingInventoryRowError';
  }
}

/**
 * Build the deterministic ledger key for a movement.
 *
 * `cause` identifies the *reason class* and `reference` the document that caused it, so the
 * same physical event always produces the same key no matter which code path reaches it
 * first (HTTP handler, queue worker retry, redelivered webhook, expiry sweeper).
 */
export function buildStockIdempotencyKey(
  cause: 'sale' | 'cancel' | 'return' | 'order-item' | 'adjust' | 'bulk' | 'import' | 'initial' | 'reconcile',
  reference: string,
  variantId: string
): string {
  return `${cause}:${reference}:${variantId}`;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/**
 * The ONLY sanctioned way to change Inventory.quantity.
 *
 * Three properties, in the order they are established:
 *
 * 1. **No oversell.** A negative delta is applied as a single guarded statement
 *    (`UPDATE ... SET quantity = quantity - n WHERE variantId = ? AND quantity >= n`) and a
 *    row count of zero is an out-of-stock refusal. At Postgres READ COMMITTED the predicate
 *    and the arithmetic are evaluated together against the freshest committed row, so this is
 *    correct under concurrency without any lock, retry loop or raised isolation level. A
 *    read-then-write would lose updates here; `decrement` without the predicate would go
 *    negative.
 *
 * 2. **No double-apply.** The ledger insert carries a deterministic unique key. A duplicate
 *    means this movement already happened, so the stock change is reversed in-place and the
 *    call reports `applied: false`. The reversal is used rather than aborting the transaction
 *    because callers pass a SHARED `tx` that also writes the order — a unique-violation
 *    rollback there would undo unrelated work.
 *
 * 3. **No silent change.** Stock and its ledger row are written in the caller's transaction,
 *    so a committed quantity always has a movement explaining it. The nightly drift check
 *    relies on this holding for every path.
 *
 * Callers must pass the transaction they are already in; never open a nested one.
 */
export async function applyStockMovement(
  tx: Prisma.TransactionClient,
  input: StockMovementInput
): Promise<StockMovementResult> {
  const delta = Math.trunc(input.delta);
  if (delta === 0 || !Number.isFinite(delta)) {
    throw new TypeError(`applyStockMovement: delta must be a non-zero integer (got ${input.delta})`);
  }
  if (!input.idempotencyKey) {
    throw new TypeError('applyStockMovement: idempotencyKey is required');
  }

  const magnitude = Math.abs(delta);

  // (1) Guarded atomic change. The predicate is what prevents the oversell.
  if (delta < 0) {
    const { count } = await tx.inventory.updateMany({
      where: { variantId: input.variantId, quantity: { gte: magnitude } },
      data: { quantity: { decrement: magnitude } }
    });
    if (count === 0) {
      throw new InsufficientStockError(input.variantId, magnitude);
    }
  } else {
    const { count } = await tx.inventory.updateMany({
      where: { variantId: input.variantId },
      data: { quantity: { increment: magnitude } }
    });
    if (count === 0) {
      throw new MissingInventoryRowError(input.variantId);
    }
  }

  // Read the committed value back so the ledger snapshot is exact rather than derived from a
  // pre-update read (which a concurrent movement could have invalidated).
  const current = await tx.inventory.findUnique({
    where: { variantId: input.variantId },
    select: { quantity: true, lowStockThreshold: true, lowStockAlerted: true }
  });
  if (!current) {
    throw new MissingInventoryRowError(input.variantId);
  }

  const quantityAfter = current.quantity;
  const quantityBefore = quantityAfter - delta;

  // (2) Ledger row. A duplicate key means we just re-applied a movement that already
  // happened, so put the stock back and report it as a no-op.
  try {
    await tx.inventoryAdjustment.create({
      data: {
        variantId: input.variantId,
        type: input.type,
        delta,
        quantityBefore,
        quantityAfter,
        reason: input.reason ?? null,
        actorType: input.actor.type,
        adminUserId: input.actor.adminUserId ?? null,
        actorLabel: input.actor.label ?? null,
        orderId: input.orderId ?? null,
        returnRequestId: input.returnRequestId ?? null,
        batchId: input.batchId ?? null,
        idempotencyKey: input.idempotencyKey
      }
    });
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
    // Reverse step (1). Unguarded on purpose, and only safe BECAUSE it runs in the same
    // transaction that just made the change: that transaction still holds the row lock, so
    // the units it added cannot have been taken by anyone else, and the reversing decrement
    // cannot violate the `quantity >= 0` check constraint. Never move this reversal outside
    // the transaction, and never reorder it before the ledger insert.
    await tx.inventory.updateMany({
      where: { variantId: input.variantId },
      data: delta < 0 ? { quantity: { increment: magnitude } } : { quantity: { decrement: magnitude } }
    });
    return { applied: false, quantityBefore: null, quantityAfter: null };
  }

  // (3) A restock that clears the threshold re-arms low-stock alerting. Without this the
  // alerts worker — which filters on `lowStockAlerted: false` — would never warn about this
  // variant again for the lifetime of the row.
  if (current.lowStockAlerted && quantityAfter > current.lowStockThreshold) {
    await tx.inventory.updateMany({
      where: { variantId: input.variantId, lowStockAlerted: true },
      data: { lowStockAlerted: false }
    });
  }

  return { applied: true, quantityBefore, quantityAfter };
}

/**
 * Apply several movements in one transaction, touching variants in a deterministic order.
 *
 * Rows are LOCKED in `variantId` order, which removes the only remaining deadlock source:
 * two concurrent multi-line orders that touch the same variants in opposite orders.
 *
 * Results come back in the CALLER's original order, not the order the rows were touched in,
 * so `results[i]` always describes `inputs[i]`. Do not re-derive the pairing by sorting your
 * own inputs — that couples your code to this function's internal lock ordering.
 */
export async function applyStockMovements(
  tx: Prisma.TransactionClient,
  inputs: ReadonlyArray<StockMovementInput>
): Promise<StockMovementResult[]> {
  const lockOrder = inputs
    .map((input, index) => ({ input, index }))
    .sort((a, b) => a.input.variantId.localeCompare(b.input.variantId));

  const results = new Array<StockMovementResult>(inputs.length);
  for (const { input, index } of lockOrder) {
    results[index] = await applyStockMovement(tx, input);
  }
  return results;
}
