"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Panel } from "@/components/ui/console";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import {
  ensureArray,
  type AdminOrderDetailFull,
  type AdminOrderLineItem,
} from "@/lib/admin-api";
import { formatPaise } from "@/lib/admin-format";
import { isSelfDeliveredOrder, showsDeliveryCharge } from "@/lib/delivery-mode";
import { getApiErrorMessage } from "@/lib/error-messages";
import { toast } from "@/lib/toast";
import { planOrderItemEdits } from "@/lib/order-item-edits";
import { createRetryableAction } from "@/lib/retryable-action";
import { notifyAdminDataChanged } from "@/lib/admin-data-refresh";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";

const EDITABLE_STATUSES = new Set(["PENDING_PAYMENT", "CONFIRMED"]);
/** The server refuses item changes once money was received. */
const PAID_STATUSES = new Set(["CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED"]);

interface AdminOrderItemsPanelProps {
  orderId: string;
  onUpdated?: () => void;
}

export function AdminOrderItemsPanel({ orderId, onUpdated }: AdminOrderItemsPanelProps) {
  const api = useAuthenticatedApi();
  const { adminUser } = useAdminAuth();
  const canWrite = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.ordersWrite);

  const [order, setOrder] = useState<AdminOrderDetailFull | null>(null);
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState<string | null>(null);
  const [saveAction] = useState(createRetryableAction);

  // Surface transient success as a global toast popup instead of a large in-panel banner.
  useEffect(() => {
    if (success) toast.success(success);
  }, [success]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const detail = await api<AdminOrderDetailFull>(`/admin/orders/${orderId}`);
      const normalized = {
        ...detail,
        items: ensureArray<AdminOrderLineItem>(detail.items),
      };
      setOrder(normalized);
      const next: Record<string, string> = {};
      for (const item of normalized.items) {
        next[item.id] = String(item.quantity);
      }
      setQuantities(next);
    } catch (err) {
      toast.error(getApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [api, orderId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Read-only admins still see the items; only editing needs orders:write.
  const inEditableStatus = canWrite && order ? EDITABLE_STATUSES.has(order.status) : false;
  const isPaid = PAID_STATUSES.has(order?.payment?.status ?? "");
  const canEditItems = inEditableStatus && !isPaid;

  async function saveItems() {
    if (!canWrite || !order || !canEditItems) return;
    const { updates, errors } = planOrderItemEdits(order.items, quantities);
    // Nothing is saved while any line is invalid; the messages are shown on the lines.
    if (Object.keys(errors).length > 0) return;

    if (updates.length === 0) {
      toast.error("Change at least one line item quantity before saving.");
      return;
    }

    setSaving(true);
    setSuccess(null);
    try {
      await saveAction.run({ orderId, updates }, (idempotencyKey) =>
        api(`/admin/orders/${orderId}/items`, {
          method: "PATCH",
          idempotencyKey,
          body: JSON.stringify({ updates }),
        }),
      );
      setSuccess("Line items updated.");
      await load();
      onUpdated?.();
      notifyAdminDataChanged(["orders", "dashboard", "payments", "inventory"]);
    } catch (err) {
      toast.error(getApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const itemErrors = canEditItems && order ? planOrderItemEdits(order.items, quantities).errors : {};
  const dirty = order ? order.items.some((item) => (quantities[item.id] ?? "") !== String(item.quantity)) : false;

  return (
    <Panel
      title="Items"
      description={
        canEditItems
          ? "You can change quantities until the order is being processed."
          : inEditableStatus
            ? "This order is already paid, so its quantities can't be changed. To correct it, cancel and refund it, then place a new order."
            : order
              ? `${order.items.length} ${order.items.length === 1 ? "item" : "items"}`
              : undefined
      }
      flush
      footer={
        canEditItems && dirty ? (
          <>
            <p className="text-sm text-muted-foreground">Totals and stock update when you save.</p>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                size="lg"
                disabled={saving}
                onClick={() =>
                  order &&
                  setQuantities(Object.fromEntries(order.items.map((i) => [i.id, String(i.quantity)])))
                }
              >
                Discard
              </Button>
              <Button
                type="button"
                size="lg"
                loading={saving}
                disabled={Object.keys(itemErrors).length > 0}
                onClick={() => void saveItems()}
              >
                Save changes
              </Button>
            </div>
          </>
        ) : undefined
      }
    >
      {loading && !order ? (
        <div className="space-y-3 p-4 sm:p-5">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : order && order.items.length > 0 ? (
        <>
          <ul className="divide-y divide-border">
            {order.items.map((item) => (
              <li key={item.id} className="flex min-w-0 items-center gap-3 px-4 py-3 sm:px-5">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-foreground">{item.productName}</p>
                  <p className="text-xs text-muted-foreground">
                    {item.variantName} · <span className="tabular">{item.sku}</span>
                  </p>
                  {itemErrors[item.id] ? (
                    <p id={`item-quantity-error-${item.id}`} role="alert" className="mt-1 text-xs text-destructive">
                      {itemErrors[item.id]}
                    </p>
                  ) : null}
                </div>
                <div className="shrink-0">
                  {canEditItems ? (
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      aria-label={`Quantity of ${item.productName} ${item.variantName}`}
                      aria-invalid={Boolean(itemErrors[item.id])}
                      aria-describedby={itemErrors[item.id] ? `item-quantity-error-${item.id}` : undefined}
                      className="h-9 w-16 rounded-lg border border-input bg-card px-2 text-center text-sm tabular outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 aria-invalid:border-destructive"
                      value={quantities[item.id] ?? ""}
                      onChange={(e) => setQuantities({ ...quantities, [item.id]: e.target.value.replace(/[^0-9]/g, "") })}
                    />
                  ) : (
                    <span className="text-sm text-muted-foreground tabular">× {item.quantity}</span>
                  )}
                </div>
                <div className="w-24 shrink-0 text-right">
                  <p className="font-medium text-foreground tabular">{formatPaise(item.totalPrice)}</p>
                  <p className="text-xs text-muted-foreground tabular">{formatPaise(item.unitPrice)} each</p>
                </div>
              </li>
            ))}
          </ul>
          <dl className="ml-auto grid w-full max-w-xs grid-cols-1 gap-1.5 border-t border-border px-4 py-4 text-sm sm:px-5">
            <div className="flex items-center justify-between">
              <dt className="text-muted-foreground">Subtotal</dt>
              <dd className="tabular">{formatPaise(order.subtotal)}</dd>
            </div>
            {order.discountAmount > 0 ? (
              <div className="flex items-center justify-between">
                <dt className="text-muted-foreground">Discount</dt>
                <dd className="tabular">−{formatPaise(order.discountAmount)}</dd>
              </div>
            ) : null}
            {/* Absent, not "Free", when this store does not deliver the order and charged nothing. */}
            {showsDeliveryCharge(order) ? (
              <div className="flex items-center justify-between">
                <dt className="text-muted-foreground">{isSelfDeliveredOrder(order) ? "Delivery charge" : "Shipping"}</dt>
                <dd className="tabular">{order.shippingCharge > 0 ? formatPaise(order.shippingCharge) : "Free"}</dd>
              </div>
            ) : null}
            <div className="mt-1 flex items-center justify-between border-t border-border pt-2 font-semibold">
              <dt>Total</dt>
              <dd className="tabular">{formatPaise(order.total)}</dd>
            </div>
          </dl>
        </>
      ) : (
        <p className="p-4 text-sm text-muted-foreground sm:p-5">No items on this order.</p>
      )}
    </Panel>
  );
}
