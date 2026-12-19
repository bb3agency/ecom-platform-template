/**
 * Single source of truth for "is this variant in stock?" across every admin
 * surface (inventory table, low-stock panel, anywhere else a stock badge is
 * rendered).
 *
 * Two screens previously derived it differently — the inventory table used
 * `availableQuantity ?? quantity - reservedQuantity`, the low-stock panel used
 * `quantity <= 0` — so one variant (3 on hand, 3 reserved) read "Out of Stock"
 * in the table and "Low Stock" in the panel directly below it.
 *
 * `availableQuantity` / `reservedQuantity` are optional on the API type: an older
 * backend (or a trimmed serializer) can omit them. Falling back to bare on-hand
 * silently counts reserved units as sellable, so the fallback is explicit here and
 * reported via `reservationsKnown` — callers label the figure instead of implying
 * the reservations were checked.
 */

export type InventoryStockStatus = "out" | "low" | "in";

/** The shape this module needs — satisfied by `AdminInventoryListItem`. */
export interface InventoryStockSource {
  quantity: number;
  reservedQuantity?: number;
  availableQuantity?: number;
  lowStockThreshold: number;
}

export interface InventoryStockState {
  /** Physical units on hand. */
  onHand: number;
  /** Units held by live carts, or null when the backend did not report them. */
  reserved: number | null;
  /** Sellable units. Equals `onHand` when reservations are unknown. */
  available: number;
  /** False when `available` could not account for cart holds. */
  reservationsKnown: boolean;
  status: InventoryStockStatus;
}

export function deriveInventoryStock(row: InventoryStockSource): InventoryStockState {
  const onHand = Number.isFinite(row.quantity) ? row.quantity : 0;
  const reserved =
    typeof row.reservedQuantity === "number" && Number.isFinite(row.reservedQuantity)
      ? Math.max(0, row.reservedQuantity)
      : null;
  const reportedAvailable =
    typeof row.availableQuantity === "number" && Number.isFinite(row.availableQuantity)
      ? row.availableQuantity
      : null;

  // Prefer the backend's own figure; else subtract reservations; else on-hand only.
  const available =
    reportedAvailable !== null
      ? Math.max(0, reportedAvailable)
      : reserved !== null
        ? Math.max(0, onHand - reserved)
        : Math.max(0, onHand);

  const threshold = Number.isFinite(row.lowStockThreshold)
    ? Math.max(0, row.lowStockThreshold)
    : 0;

  const status: InventoryStockStatus =
    available <= 0 ? "out" : available <= threshold ? "low" : "in";

  return {
    onHand,
    reserved,
    available,
    reservationsKnown: reportedAvailable !== null || reserved !== null,
    status,
  };
}

export const INVENTORY_STATUS_LABEL: Record<InventoryStockStatus, string> = {
  out: "Out of Stock",
  low: "Low Stock",
  in: "In Stock",
};

/** Badge variant per status, so every surface renders the same colour. */
export const INVENTORY_STATUS_BADGE: Record<
  InventoryStockStatus,
  "destructive" | "warning" | "success"
> = {
  out: "destructive",
  low: "warning",
  in: "success",
};

/** Text tone for the numeric on-hand/available cells. */
export const INVENTORY_STATUS_TEXT_CLASS: Record<InventoryStockStatus, string> = {
  out: "text-destructive",
  low: "text-warning",
  in: "text-foreground",
};

/** Movement-type presentation for the adjustment history (Prisma `StockMovementType`). */
const STOCK_MOVEMENT_PRESENTATION: Record<
  string,
  { label: string; variant: "default" | "success" | "warning" | "destructive" | "info" | "outline" }
> = {
  SALE: { label: "Sale", variant: "destructive" },
  CANCELLATION: { label: "Cancellation", variant: "success" },
  RETURN: { label: "Return", variant: "success" },
  ORDER_ITEM_EDIT: { label: "Order edit", variant: "warning" },
  MANUAL_ADJUST: { label: "Manual adjustment", variant: "info" },
  BULK_ADJUST: { label: "Bulk update", variant: "info" },
  IMPORT: { label: "CSV import", variant: "info" },
  INITIAL: { label: "Opening stock", variant: "outline" },
  RECONCILIATION: { label: "Stock count", variant: "warning" },
};

/** Unknown enum members render verbatim rather than vanishing. */
export function stockMovementPresentation(type: string): {
  label: string;
  variant: "default" | "success" | "warning" | "destructive" | "info" | "outline";
} {
  return STOCK_MOVEMENT_PRESENTATION[type] ?? { label: type, variant: "default" };
}

const STOCK_ACTOR_LABEL: Record<string, string> = {
  ADMIN: "Admin",
  CUSTOMER: "Customer",
  OPS: "Ops",
  SYSTEM: "System",
};

/** Prefer the denormalised actor name; fall back to the actor type. */
export function stockActorDisplay(
  actorLabel: string | null,
  actorType: string,
): string {
  if (actorLabel && actorLabel.trim()) return actorLabel.trim();
  return STOCK_ACTOR_LABEL[actorType] ?? actorType;
}

/**
 * Reason codes offered on stock writes (`reason` on PATCH /admin/inventory/:variantId
 * and POST /admin/inventory/bulk-update). Free text is accepted by the backend, but a
 * code plus an optional note is what still makes sense in the ledger six months later.
 */
export const STOCK_REASON_CODES = [
  "Received",
  "Damaged",
  "Lost",
  "Found",
  "Correction",
] as const;

export type StockReasonCode = (typeof STOCK_REASON_CODES)[number];

/** Backend cap is 500 characters, so the note is bounded well inside it. */
export const STOCK_REASON_NOTE_MAX = 400;

/** `"Damaged: two cartons crushed in transit"`, or undefined when nothing was chosen. */
export function composeStockReason(
  code: string,
  note: string,
): string | undefined {
  const trimmedNote = note.trim().slice(0, STOCK_REASON_NOTE_MAX);
  if (!code) return trimmedNote ? trimmedNote : undefined;
  return trimmedNote ? `${code}: ${trimmedNote}` : code;
}

export type ThresholdDisplay =
  /** No variant has an inventory row yet (never stocked) — not the same as 0. */
  | { kind: "unstocked" }
  | { kind: "single"; value: number }
  | { kind: "mixed"; values: number[] };

/**
 * One product-level threshold box over per-variant thresholds: show the real value
 * when every stocked variant agrees, say "varies" when they differ.
 *
 * Fed straight from `GET /admin/products/:id`, where each variant carries
 * `inventory { quantity, lowStockThreshold } | null`.
 */
export function summarizeVariantThresholds(
  variants: ReadonlyArray<{ inventory?: { lowStockThreshold: number } | null }>,
): ThresholdDisplay {
  const values = variants
    .map((variant) => variant.inventory?.lowStockThreshold)
    .filter((value): value is number => typeof value === "number");
  if (values.length === 0) return { kind: "unstocked" };
  const unique = Array.from(new Set(values));
  return unique.length === 1
    ? { kind: "single", value: unique[0] }
    : { kind: "mixed", values: unique.sort((a, b) => a - b) };
}

/**
 * Whole-number stock/threshold input parser shared by every stock entry field.
 * Returns the integer, or a user-facing message naming what is wrong.
 */
export function parseStockInteger(
  raw: string,
  options: { label: string; min?: number },
): { ok: true; value: number } | { ok: false; message: string } {
  const min = options.min ?? 0;
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: `${options.label} is required.` };
  }
  if (!/^-?\d+$/.test(trimmed)) {
    return {
      ok: false,
      message: `${options.label} must be a whole number (no decimals or letters).`,
    };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    return { ok: false, message: `${options.label} is out of range.` };
  }
  if (value < min) {
    return { ok: false, message: `${options.label} must be ${min} or more.` };
  }
  return { ok: true, value };
}
