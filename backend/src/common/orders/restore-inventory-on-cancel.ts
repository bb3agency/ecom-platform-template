import type { Prisma } from '@prisma/client';
import {
  applyStockMovements,
  buildStockIdempotencyKey,
  type StockActor,
  type StockMovementInput
} from '@common/inventory/apply-stock-movement';

const COD_INVENTORY_DEDUCTED_TRIGGER = 'COD_ORDER_CREATED';
/** Written by the order-processing worker once the new-flow PREPAID deduction committed. */
const PREPAID_INVENTORY_DEDUCTED_TRIGGER = 'PREPAID_CONFIRMED';

type CancelInventoryOrder = {
  id: string;
  paymentMode: string | null;
  items: Array<{ variantId: string; quantity: number }>;
  /** Full rows (with from/to status) let the decision skip most DB lookups. */
  statusHistory?: Array<{ triggeredBy: string | null; fromStatus?: string | null; toStatus?: string | null }>;
};

function hasFullHistory(order: CancelInventoryOrder): order is CancelInventoryOrder & {
  statusHistory: Array<{ triggeredBy: string | null; fromStatus: string | null; toStatus: string }>;
} {
  return (
    Array.isArray(order.statusHistory) &&
    order.statusHistory.length > 0 &&
    order.statusHistory.every((entry) => 'toStatus' in entry && 'fromStatus' in entry)
  );
}

async function hasHistoryTrigger(
  tx: Prisma.TransactionClient,
  order: CancelInventoryOrder,
  trigger: string
): Promise<boolean> {
  if (order.statusHistory?.some((entry) => entry.triggeredBy === trigger)) {
    return true;
  }
  const row = await tx.orderStatusHistory.findFirst({
    where: { orderId: order.id, triggeredBy: trigger },
    select: { id: true }
  });
  return Boolean(row);
}

/**
 * Restore stock on cancel only when the order actually took it.
 *
 * - COD: deducted asynchronously by the worker (`COD_ORDER_CREATED` history row).
 * - New-flow PREPAID (confirmPrepaid): the order is BORN `CONFIRMED` (initial history row
 *   `fromStatus: null → CONFIRMED`) and stock is deducted asynchronously by the worker
 *   (`PREPAID_CONFIRMED` history row). Until that row exists nothing left the shelf, so
 *   restoring would mint phantom stock.
 * - Old-flow PREPAID: born `PENDING_PAYMENT` and confirmed by the worker in the same
 *   transaction that deducted stock — unchanged, always restored.
 */
export async function shouldRestoreInventoryOnCancel(
  tx: Prisma.TransactionClient,
  order: CancelInventoryOrder
): Promise<boolean> {
  if (order.paymentMode === 'COD') {
    return hasHistoryTrigger(tx, order, COD_INVENTORY_DEDUCTED_TRIGGER);
  }

  if (hasFullHistory(order)) {
    if (order.statusHistory.some((entry) => entry.triggeredBy === PREPAID_INVENTORY_DEDUCTED_TRIGGER)) {
      return true;
    }
    if (!order.statusHistory.some((entry) => entry.fromStatus === null && entry.toStatus === 'CONFIRMED')) {
      return true;
    }
    // Born CONFIRMED and no marker in the list. The caller read that list before its status
    // CAS, so the deduction may have committed in between: only the database can say no.
    return hasHistoryTrigger(tx, order, PREPAID_INVENTORY_DEDUCTED_TRIGGER);
  }

  if (await hasHistoryTrigger(tx, order, PREPAID_INVENTORY_DEDUCTED_TRIGGER)) {
    return true;
  }

  const bornConfirmed = await tx.orderStatusHistory.findFirst({
    where: { orderId: order.id, fromStatus: null, toStatus: 'CONFIRMED' },
    select: { id: true }
  });
  return !bornConfirmed;
}

/**
 * Has this order's stock been deducted yet? The same question a cancel asks. Call it under
 * the order's row lock (`lockOrderRow`), or the deduction can commit right after a "no".
 */
export async function hasOrderStockBeenDeducted(
  tx: Prisma.TransactionClient,
  order: { id: string; paymentMode: string | null }
): Promise<boolean> {
  return shouldRestoreInventoryOnCancel(tx, { ...order, items: [] });
}

/** What a cancel actually put back on the shelf. */
export type CancelInventoryRestoreSummary = {
  /** False when the order never took stock off the shelf, so nothing was restored. */
  eligible: boolean;
  /** Lines whose restore movement was written by this call. */
  restored: Array<{ variantId: string; quantity: number }>;
  /** Lines whose restore had already been recorded (replay / concurrent cancel). */
  alreadyRestored: Array<{ variantId: string; quantity: number }>;
};

/**
 * Put an order's stock back when it is cancelled.
 *
 * Every line is restored through the movement ledger under the deterministic key
 * `cancel:<orderId>:<variantId>`, so a replayed cancel — a retried queue job, or a second
 * actor racing the first on a path without a status CAS — restores exactly once. An
 * `applied: false` result is success: this order's restore is already on the shelf.
 *
 * @param tx - The caller's transaction. Never opens its own.
 * @param order - The cancelled order with its line items.
 * @param options - Who cancelled, and a human-readable reason for the ledger row.
 * @returns What this call restored, for the caller to log.
 */
export async function restoreOrderInventoryOnCancel(
  tx: Prisma.TransactionClient,
  order: CancelInventoryOrder,
  options?: { actor?: StockActor; reason?: string }
): Promise<CancelInventoryRestoreSummary> {
  if (!(await shouldRestoreInventoryOnCancel(tx, order))) {
    return { eligible: false, restored: [], alreadyRestored: [] };
  }

  const actor: StockActor = options?.actor ?? { type: 'SYSTEM' };
  const reason = options?.reason ?? `Restocked by cancellation of order ${order.id}`;

  const movements: StockMovementInput[] = order.items.map((item) => ({
    variantId: item.variantId,
    delta: item.quantity,
    type: 'CANCELLATION',
    idempotencyKey: buildStockIdempotencyKey('cancel', order.id, item.variantId),
    reason,
    actor,
    orderId: order.id
  }));

  const results = await applyStockMovements(tx, movements);

  const restored: Array<{ variantId: string; quantity: number }> = [];
  const alreadyRestored: Array<{ variantId: string; quantity: number }> = [];
  // `results[i]` describes `movements[i]`: applyStockMovements locks rows in variantId order
  // but reports in the caller's order. Never re-derive the pairing by sorting.
  movements.forEach((movement, index) => {
    const line = { variantId: movement.variantId, quantity: movement.delta };
    if (results[index]?.applied) {
      restored.push(line);
    } else {
      alreadyRestored.push(line);
    }
  });

  return { eligible: true, restored, alreadyRestored };
}
