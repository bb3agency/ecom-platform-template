"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { AdminPagination } from "@/components/admin/AdminPagination";
import { AdminTableScroll } from "@/components/admin/AdminTableScroll";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useRequestSequence } from "@/hooks/use-request-sequence";
import { useAdminDataRefreshEffect } from "@/hooks/use-admin-data-refresh-effect";
import {
  buildAdminQuery,
  buildInventoryUpdate,
  coercePaginatedResponse,
  type AdminInventoryListItem,
  type AdminInventoryStockFilter,
  readPaginatedItems,
  type PaginatedResponse,
} from "@/lib/admin-api";
import { pageToReturnTo } from "@/lib/admin-list";
import { getApiErrorMessage, isApiErrorWithCode } from "@/lib/error-messages";
import { extractAdminValidationFields } from "@/lib/admin-form-validation";
import { createIdempotencyKey } from "@/lib/idempotency";
import { createMutationGate } from "@/lib/mutation-gate";
import { notifyAdminDataChanged } from "@/lib/admin-data-refresh";
import {
  composeStockReason,
  deriveInventoryStock,
  INVENTORY_STATUS_BADGE,
  INVENTORY_STATUS_LABEL,
  INVENTORY_STATUS_TEXT_CLASS,
  parseStockInteger,
  STOCK_REASON_CODES,
  STOCK_REASON_NOTE_MAX,
} from "@/lib/inventory-status";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { AlertCircle, Boxes, History, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AdminLoadError } from "@/components/admin/ui/admin-ui";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";

const PAGE_SIZE = 20;

const inputClass =
  "h-8 w-24 rounded-lg border border-input bg-background px-2 text-right text-sm tabular-nums focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary";
const inputErrorClass = "!border-destructive ring-2 ring-destructive/25";
const reasonControlClass =
  "h-9 min-w-0 rounded-lg border border-input bg-background px-2 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary";

const STOCK_FILTER_LABEL: Record<AdminInventoryStockFilter, string> = {
  out: "Out of stock",
  low: "Running low",
};

interface AdminInventoryListProps {
  onViewHistory?: (variantId: string) => void;
  /** Server-side `?stock=` filter (reservation-aware, matches the dashboard tiles). */
  stockFilter?: AdminInventoryStockFilter | null;
  onStockFilterChange?: (next: AdminInventoryStockFilter | null) => void;
}

interface RowFieldErrors {
  quantity?: string;
  lowStockThreshold?: string;
}

export function AdminInventoryList({
  onViewHistory,
  stockFilter = null,
  onStockFilterChange,
}: AdminInventoryListProps) {
  const api = useAuthenticatedApi();
  const { adminUser } = useAdminAuth();
  const canWrite = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.inventoryWrite);

  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<PaginatedResponse<AdminInventoryListItem> | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [quantity, setQuantity] = useState("");
  /** Quantity on screen when editing began; a background refresh must not move it. */
  const [loadedQuantity, setLoadedQuantity] = useState(0);
  const [threshold, setThreshold] = useState("");
  const [reasonCode, setReasonCode] = useState("");
  const [reasonNote, setReasonNote] = useState("");
  const [saving, setSaving] = useState(false);
  /** Variant whose last save failed — marks the row instead of only a banner above a stale table. */
  const [failedVariantId, setFailedVariantId] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<RowFieldErrors>({});
  const [gate] = useState(() => createMutationGate());
  /** Same idempotency key while variant + payload are unchanged (retry safety). */
  const pendingKeyRef = useRef<{ signature: string; key: string } | null>(null);

  // A new filter is a new result set — never keep the old page number.
  useEffect(() => {
    setPage(1);
  }, [stockFilter]);

  const listRequests = useRequestSequence();
  const load = useCallback(async () => {
    const ticket = listRequests.begin();
    setLoading(true);
    setError(null);
    try {
      const response = await api<PaginatedResponse<AdminInventoryListItem>>(
        `/admin/inventory${buildAdminQuery({
          page,
          limit: PAGE_SIZE,
          ...(stockFilter ? { stock: stockFilter } : {}),
        })}`,
      );
      if (!listRequests.isLatest(ticket)) return;
      const answer = coercePaginatedResponse<AdminInventoryListItem>(response);
      const back = pageToReturnTo(page, answer);
      if (back === null) setData(answer);
      else setPage(back);
    } catch (err) {
      if (!listRequests.isLatest(ticket)) return;
      setError(getApiErrorMessage(err));
      setData(null);
    } finally {
      if (listRequests.isLatest(ticket)) setLoading(false);
    }
  }, [api, listRequests, page, stockFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  useAdminDataRefreshEffect(load, ["inventory", "products"]);

  function startEdit(row: AdminInventoryListItem) {
    setEditingId(row.variantId);
    setQuantity(String(row.quantity));
    setLoadedQuantity(row.quantity);
    setThreshold(String(row.lowStockThreshold));
    setReasonCode("");
    setReasonNote("");
    setFieldErrors({});
    setFailedVariantId(null);
  }

  function cancelEdit() {
    setEditingId(null);
    setFieldErrors({});
  }

  async function saveEdit(variantId: string) {
    const nextErrors: RowFieldErrors = {};
    const entered: { quantity?: number; lowStockThreshold?: number } = {};

    if (quantity.trim()) {
      const parsed = parseStockInteger(quantity, { label: "On-hand quantity", min: 0 });
      if (parsed.ok) entered.quantity = parsed.value;
      else nextErrors.quantity = parsed.message;
    }
    if (threshold.trim()) {
      const parsed = parseStockInteger(threshold, { label: "Low-stock threshold", min: 0 });
      if (parsed.ok) entered.lowStockThreshold = parsed.value;
      else nextErrors.lowStockThreshold = parsed.message;
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      setFailedVariantId(variantId);
      setError("Check the highlighted field: stock values must be whole numbers.");
      return;
    }
    const payload = buildInventoryUpdate({ loadedQuantity, ...entered });
    if (payload.quantity === undefined && payload.lowStockThreshold === undefined) {
      setFieldErrors({ quantity: "Enter a new quantity or a threshold." });
      setFailedVariantId(variantId);
      setError("Enter a new on-hand quantity or a low-stock threshold before saving.");
      return;
    }

    // Recorded on the movement ledger row and rendered in the adjustment history.
    const reason = composeStockReason(reasonCode, reasonNote);
    if (reason) payload.reason = reason;

    const body = JSON.stringify(payload);
    const signature = `${variantId}:${body}`;
    if (pendingKeyRef.current?.signature !== signature) {
      pendingKeyRef.current = { signature, key: createIdempotencyKey() };
    }
    const idempotencyKey = pendingKeyRef.current.key;

    setFieldErrors({});
    setSaving(true);
    setError(null);
    const result = await gate.run(`inventory:${variantId}`, () =>
      api(`/admin/inventory/${variantId}`, {
        method: "PATCH",
        idempotencyKey,
        body,
      }),
    );
    setSaving(false);

    if (result.ok) {
      pendingKeyRef.current = null;
      setEditingId(null);
      setFailedVariantId(null);
      setReasonCode("");
      setReasonNote("");
      await load();
      notifyAdminDataChanged(["inventory", "products", "dashboard"]);
      return;
    }
    if (result.reason === "busy") return;

    setFailedVariantId(variantId);
    if (isApiErrorWithCode(result.error, "CONFLICT")) {
      // Close the edit: its starting quantity is out of date, so saving it again would only
      // conflict again. A re-entered change is a new action with its own idempotency key.
      pendingKeyRef.current = null;
      setEditingId(null);
      await load();
      // After the reload, which clears the message when it starts.
      setError(
        "Stock for this variant changed after you opened it. The row has been refreshed — re-enter your change and try again.",
      );
      return;
    }
    if (isApiErrorWithCode(result.error, "VALIDATION_ERROR")) {
      const fields = extractAdminValidationFields(result.error);
      const mapped: RowFieldErrors = {};
      for (const entry of fields) {
        if (entry.field === "quantity") mapped.quantity = entry.message;
        if (entry.field === "lowStockThreshold") mapped.lowStockThreshold = entry.message;
      }
      setFieldErrors(mapped);
      setError(
        Object.keys(mapped).length > 0
          ? "Check the highlighted field and try again."
          : getApiErrorMessage(result.error),
      );
      return;
    }
    setError(getApiErrorMessage(result.error));
  }

  const items = readPaginatedItems(data);
  const total = data?.meta.total;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {/* Visible, clearable stock filter — the dashboard tiles link straight into it. */}
      {onStockFilterChange ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label="Stock filter">
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Stock
          </span>
          {([null, "out", "low"] as Array<AdminInventoryStockFilter | null>).map((option) => {
            const active = stockFilter === option;
            return (
              <Button
                key={option ?? "all"}
                type="button"
                size="sm"
                variant={active ? "default" : "outline"}
                aria-pressed={active}
                onClick={() => onStockFilterChange(option)}
              >
                {option === null ? "All" : STOCK_FILTER_LABEL[option]}
              </Button>
            );
          })}
          {stockFilter ? (
            <>
              <Badge variant={INVENTORY_STATUS_BADGE[stockFilter === "out" ? "out" : "low"]} dot>
                {STOCK_FILTER_LABEL[stockFilter]}
                {typeof total === "number" ? ` · ${total}` : ""}
              </Badge>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label="Clear stock filter"
                onClick={() => onStockFilterChange(null)}
              >
                <X aria-hidden />
                Clear filter
              </Button>
            </>
          ) : null}
        </div>
      ) : null}

      {error && !data && !loading ? (
        <AdminLoadError message={error} onRetry={() => void load()} />
      ) : error ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/5 px-4 py-3 text-sm text-destructive"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          {error}
        </div>
      ) : null}

      <div className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        {loading && items.length === 0 ? (
          <div className="flex flex-col gap-3 p-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="flex items-center gap-4">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-4 w-24" />
                <Skeleton className="h-4 w-16" />
                <Skeleton className="h-4 w-16" />
                <Skeleton className="ml-auto h-4 w-20" />
              </div>
            ))}
          </div>
        ) : !data ? null : items.length === 0 ? (
          <EmptyState
            icon={Boxes}
            headline={stockFilter ? "No variants match this filter" : "No inventory rows found"}
            description={
              stockFilter
                ? `Nothing is currently ${stockFilter === "out" ? "out of stock" : "at or below its low-stock threshold"}.`
                : "Inventory rows appear here once products with variants exist."
            }
            className="m-4"
            action={
              stockFilter && onStockFilterChange ? (
                <Button type="button" variant="outline" onClick={() => onStockFilterChange(null)}>
                  Show all variants
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            <AdminTableScroll>
              <table className="w-full min-w-[760px] text-left text-sm">
                <thead className="sticky top-0 z-10 border-b border-border bg-card text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3 font-medium">Product</th>
                    <th className="px-4 py-3 font-medium">SKU</th>
                    <th className="px-4 py-3 text-right font-medium">On Hand</th>
                    <th className="px-4 py-3 text-right font-medium">Available</th>
                    <th className="px-4 py-3 text-right font-medium">Threshold</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    <th className="px-4 py-3 text-center font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {items.map((row) => {
                    // One shared derivation (lib/inventory-status.ts) so this table and
                    // the low-stock panel can never disagree. `lowStockAlerted` is a
                    // notification-sent marker, not a stock level — never a status input.
                    const stock = deriveInventoryStock(row);
                    const isEditing = editingId === row.variantId;
                    const rowFailed = failedVariantId === row.variantId;

                    return (
                      <Fragment key={row.id}>
                      <tr
                        className={cn(
                          "group transition-colors hover:bg-muted/50",
                          rowFailed && "bg-destructive/5",
                        )}
                      >
                        <td className="px-4 py-3">
                          <p className="font-semibold text-foreground">{row.variant.product.name}</p>
                          <p className="text-xs text-muted-foreground">{row.variant.name}</p>
                          {rowFailed ? (
                            <p className="mt-1 flex items-center gap-1 text-xs text-destructive">
                              <AlertCircle className="h-3 w-3 shrink-0" aria-hidden />
                              Last save failed for this row
                            </p>
                          ) : null}
                        </td>
                        <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                          {row.variant.sku}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums">
                          {isEditing ? (
                            <>
                              <input
                                className={cn(inputClass, fieldErrors.quantity && inputErrorClass)}
                                value={quantity}
                                type="text"
                                inputMode="numeric"
                                aria-label="On-hand quantity"
                                aria-invalid={fieldErrors.quantity ? true : undefined}
                                onChange={(e) => setQuantity(e.target.value)}
                              />
                              {fieldErrors.quantity ? (
                                <span className="mt-1 block text-right text-xs text-destructive">
                                  {fieldErrors.quantity}
                                </span>
                              ) : null}
                            </>
                          ) : (
                            <span
                              className={cn(
                                "font-medium",
                                INVENTORY_STATUS_TEXT_CLASS[stock.status],
                              )}
                            >
                              {stock.onHand}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right font-medium tabular-nums text-foreground">
                          <span
                            title={
                              stock.reservationsKnown
                                ? "On hand minus live cart holds"
                                : "Cart holds not reported — shows on-hand units"
                            }
                          >
                            {stock.available}
                            {stock.reservationsKnown ? "" : "*"}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums">
                          {isEditing ? (
                            <>
                              <input
                                className={cn(
                                  inputClass,
                                  fieldErrors.lowStockThreshold && inputErrorClass,
                                )}
                                value={threshold}
                                type="text"
                                inputMode="numeric"
                                aria-label="Low-stock threshold"
                                aria-invalid={fieldErrors.lowStockThreshold ? true : undefined}
                                onChange={(e) => setThreshold(e.target.value)}
                              />
                              {fieldErrors.lowStockThreshold ? (
                                <span className="mt-1 block text-right text-xs text-destructive">
                                  {fieldErrors.lowStockThreshold}
                                </span>
                              ) : null}
                            </>
                          ) : (
                            <span className="text-muted-foreground">{row.lowStockThreshold}</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <Badge variant={INVENTORY_STATUS_BADGE[stock.status]} dot>
                            {INVENTORY_STATUS_LABEL[stock.status]}
                          </Badge>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center justify-center gap-2">
                            {canWrite &&
                              (isEditing ? (
                                <>
                                  <Button
                                    type="button"
                                    size="sm"
                                    loading={saving}
                                    onClick={() => void saveEdit(row.variantId)}
                                  >
                                    Save
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    onClick={cancelEdit}
                                  >
                                    Cancel
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  aria-label={`Adjust stock for ${row.variant.sku}`}
                                  onClick={() => startEdit(row)}
                                >
                                  Adjust
                                </Button>
                              ))}
                            {/* Save and Cancel take its place, or the row would be cut off at 1280 px. */}
                            {onViewHistory && !isEditing && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                aria-label={`Show adjustment history for ${row.variant.sku}`}
                                onClick={() => onViewHistory(row.variantId)}
                              >
                                <History aria-hidden />
                                History
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isEditing ? (
                        // A line of its own: beside the stock fields there is no room to type a note.
                        <tr className={cn(rowFailed && "bg-destructive/5")}>
                          <td colSpan={7} className="px-4 pt-2 pb-3">
                            <div className="grid min-w-0 gap-2 sm:grid-cols-[auto_1fr]">
                              <label className="grid min-w-0 gap-1 text-xs font-medium text-muted-foreground">
                                Reason
                                <select
                                  className={reasonControlClass}
                                  value={reasonCode}
                                  aria-label="Adjustment reason"
                                  onChange={(event) => setReasonCode(event.target.value)}
                                >
                                  <option value="">No reason given</option>
                                  {STOCK_REASON_CODES.map((code) => (
                                    <option key={code} value={code}>
                                      {code}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label className="grid min-w-0 gap-1 text-xs font-medium text-muted-foreground">
                                Note (optional)
                                <input
                                  className={reasonControlClass}
                                  value={reasonNote}
                                  maxLength={STOCK_REASON_NOTE_MAX}
                                  placeholder="e.g. two cartons crushed in transit"
                                  aria-label="Adjustment note"
                                  onChange={(event) => setReasonNote(event.target.value)}
                                />
                              </label>
                            </div>
                          </td>
                        </tr>
                      ) : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </AdminTableScroll>

            <div className="border-t border-border p-4">
              {data && <AdminPagination meta={data.meta} onPageChange={setPage} />}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
