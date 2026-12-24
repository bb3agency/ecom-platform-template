/** Reservation-aware stock-status filter for the admin inventory list. */
export type InventoryStockFilter = 'out' | 'low';

export type InventoryListQuery = {
  page?: number;
  limit?: number;
  /** `out`: available <= 0. `low`: 0 < available <= lowStockThreshold. Omitted: no filter. */
  stock?: InventoryStockFilter;
};

export type UpdateInventoryInput = {
  quantity?: number;
  /** On-hand quantity the operator was looking at. When it is no longer current: 409. */
  expectedQuantity?: number;
  lowStockThreshold?: number;
  /** Operator-supplied note stored on the movement ledger row. Optional. */
  reason?: string;
};

/** Names its variant by ID or by SKU. */
export type BulkUpdateInventoryItem = ({ variantId: string; sku?: undefined } | { sku: string; variantId?: undefined }) & {
  quantity?: number;
  lowStockThreshold?: number;
};

export type BulkUpdateInventoryInput = {
  updates: BulkUpdateInventoryItem[];
  /** Operator-supplied note stored on every movement of the batch. Optional. */
  reason?: string;
};

export type InventoryHistoryQuery = {
  page?: number;
  limit?: number;
};

/**
 * The admin whose request is changing stock. Threaded from the route so every ledger row
 * can answer "who changed this". `label` is denormalised into the row on purpose.
 */
export type InventoryAdminActor = {
  adminUserId?: string | null;
  label?: string | null;
};
