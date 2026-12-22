/**
 * Delivery on/off switch: durable state access layer.
 *
 * Set only from the ops console (`POST /api/v1/ops/delivery-mode`). While it is off a
 * checkout ends at payment + CONFIRMED: no courier, no serviceability gate, no delivery
 * fee, prepaid only.
 *
 * Two rules decide which value a caller must use:
 *   - NEW checkouts read this switch, once per request, with `fresh: true`.
 *   - Everything after the order exists reads `Order.deliveryEnabled`, the value stamped
 *     at checkout. The live switch must never decide what happens to an existing order.
 *
 * Postgres (`DeliveryModeState` singleton) is the only store. There is deliberately no
 * Redis copy: a second store that can go stale could outrank the durable row. The 5 second
 * in-process memo below only spares display reads (store config, cart) a query, and it
 * needs nothing but a Prisma client, so workers can use it too.
 *
 * Failure direction: no row means ENABLED. If the row cannot be read, delivery is ENABLED
 * (the platform's normal behaviour) and the failure is logged, never swallowed. A failed
 * read is not memoised, so the next call tries again.
 */

export const DELIVERY_MODE_SINGLETON_KEY = 'singleton';

const DELIVERY_MODE_MEMO_TTL_MS = 5_000;

export interface DeliveryModeRow {
  deliveryEnabled: boolean;
  reason: string | null;
  setByOpsUserId: string | null;
  setAt: Date;
}

export interface DeliveryModeRecord {
  deliveryEnabled: boolean;
  reason: string | null;
  setByOpsUserId: string | null;
  /** null until an operator has used the switch at least once. */
  setAt: Date | null;
}

export interface DeliveryModePrismaLike {
  deliveryModeState: {
    findUnique(args: {
      where: { singletonKey: string };
      select: { deliveryEnabled: true; reason: true; setByOpsUserId: true; setAt: true };
    }): PromiseLike<DeliveryModeRow | null>;
  };
}

export interface DeliveryModeWritePrismaLike {
  deliveryModeState: {
    upsert(args: {
      where: { singletonKey: string };
      create: DeliveryModeRow & { singletonKey: string };
      update: DeliveryModeRow;
    }): PromiseLike<unknown>;
  };
}

export interface DeliveryModeLogger {
  error(obj: Record<string, unknown>, msg: string): void;
}

/** Keyed by client so separate clients (tests, workers) never see each other's memo. */
const memoByClient = new WeakMap<object, { deliveryEnabled: boolean; storedAt: number }>();

/**
 * Reads the durable row. Throws when Postgres cannot answer: the ops console must show an
 * error rather than a guessed "enabled". Checkout code uses `isDeliveryEnabled` instead.
 */
export async function readDeliveryMode(prisma: DeliveryModePrismaLike): Promise<DeliveryModeRecord> {
  const row = await prisma.deliveryModeState.findUnique({
    where: { singletonKey: DELIVERY_MODE_SINGLETON_KEY },
    select: { deliveryEnabled: true, reason: true, setByOpsUserId: true, setAt: true }
  });
  return {
    deliveryEnabled: row?.deliveryEnabled !== false,
    reason: row?.reason ?? null,
    setByOpsUserId: row?.setByOpsUserId ?? null,
    setAt: row?.setAt ?? null
  };
}

/**
 * Whether a NEW checkout has a delivery layer. Never throws; see "Failure direction" above.
 * Pass `fresh` wherever the answer is about to be charged or stored.
 */
export async function isDeliveryEnabled(
  prisma: DeliveryModePrismaLike,
  logger?: DeliveryModeLogger,
  options?: { fresh?: boolean }
): Promise<boolean> {
  const memo = memoByClient.get(prisma);
  if (!options?.fresh && memo && Date.now() - memo.storedAt < DELIVERY_MODE_MEMO_TTL_MS) {
    return memo.deliveryEnabled;
  }
  try {
    const { deliveryEnabled } = await readDeliveryMode(prisma);
    memoByClient.set(prisma, { deliveryEnabled, storedAt: Date.now() });
    return deliveryEnabled;
  } catch (error) {
    logger?.error(
      { err: error },
      'Delivery mode could not be read from Postgres; treating delivery as ENABLED'
    );
    return true;
  }
}

/** Drops this process's memo. Call it once a new mode is committed; other processes follow within 5 s. */
export function forgetDeliveryModeMemo(prisma: object): void {
  memoByClient.delete(prisma);
}

/** Persists the switch. Inside a transaction, also call `forgetDeliveryModeMemo` after the commit. */
export async function writeDeliveryMode(
  prisma: DeliveryModeWritePrismaLike,
  row: DeliveryModeRow
): Promise<void> {
  await prisma.deliveryModeState.upsert({
    where: { singletonKey: DELIVERY_MODE_SINGLETON_KEY },
    create: { singletonKey: DELIVERY_MODE_SINGLETON_KEY, ...row },
    update: row
  });
  forgetDeliveryModeMemo(prisma);
}

/**
 * Whether an EXISTING order has a delivery layer. Only an explicit `false` switches it off,
 * so a caller that forgot to select the column gets the normal behaviour.
 */
export function orderHasDelivery(order: { deliveryEnabled?: boolean | null }): boolean {
  return order.deliveryEnabled !== false;
}
