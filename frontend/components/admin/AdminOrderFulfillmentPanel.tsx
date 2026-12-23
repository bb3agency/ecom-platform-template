"use client";

import Link from "next/link";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Truck,
  Calendar,
  Printer,
  RefreshCw,
  Ban,
  Mail,
  FileDown,
  CheckCircle2,
  XCircle,
  Clock,
  Bike,
  MapPin,
} from "lucide-react";
import { useAuthenticatedApi, useFileDownloader } from "@/hooks/use-authenticated-api";
import { saveFile } from "@/lib/authenticated-download";
import { resolveDownloadFilename } from "@/lib/download-filename";
import { createRequestSequence, runLatest } from "@/lib/request-sequence";
import { createRetryableAction } from "@/lib/retryable-action";
import { notifyAdminDataChanged } from "@/lib/admin-data-refresh";
import { ApiError } from "@/lib/api";
import { getAdminOrderErrorMessage } from "@/lib/delivery-errors";
import { deliveryOffOrderNotice } from "@/lib/delivery-mode";
import {
  buildCancelReason,
  CANCEL_NOTE_MAX_LENGTH,
  CANCEL_REASONS,
  hasNewAwb,
  resolveOrderFulfilment,
} from "@/lib/order-fulfilment";
import { isInvoiceEligibleOrderStatus } from "@/lib/order-status-ui";
import { toast } from "@/lib/toast";
import { shippingProviderLabel } from "@/lib/shipping-provider-labels";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { useAuthStore } from "@/stores/auth";
import { cn } from "@/lib/utils";
import { formatAdminDate, orderStatusDisplay, paymentStatusDisplay, sentenceCaseEnum } from "@/lib/admin-format";
import { getPaginatedItems } from "@/lib/admin-api";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Notice } from "@/components/ui/console";
import { Textarea } from "@/components/ui/textarea";
import type {
  AdminOrderDetail,
  AdminOrdersListResponse,
  AdminPrintLabelResponse,
  AdminSchedulePickupResponse,
} from "@/types/admin-order";

interface AdminOrderFulfillmentPanelProps {
  initialOrderId?: string;
  hideOrderPicker?: boolean;
}

/** Couriers an AWB can be attached for. */
const ATTACH_COURIERS = ["DELHIVERY", "SHIPROCKET"] as const;
type AttachCourier = (typeof ATTACH_COURIERS)[number];

function codCollectionCopy(
  paymentMode: AdminOrderDetail["paymentMode"],
  paymentStatus: string | null | undefined,
  orderStatus: string,
  shippingProvider?: string | null,
  isLocalDelivery?: boolean,
): string {
  if (paymentMode !== "COD") {
    return "Prepaid — captured via Razorpay.";
  }
  if (paymentStatus === "REFUNDED") return "The cash has been refunded to the customer.";
  if (orderStatus === "CANCELLED") return "Nothing to collect — the order was cancelled.";
  // Money can only go back after it came in, so a partly refunded order was collected.
  const collected = paymentStatus === "CAPTURED" || paymentStatus === "PARTIALLY_REFUNDED";
  const refundedPart =
    paymentStatus === "PARTIALLY_REFUNDED" ? " Part of it has been refunded to the customer." : "";
  if (isLocalDelivery) {
    if (collected) {
      return `Cash collected when the order was marked delivered.${refundedPart}`;
    }
    return "You collect the cash. The order shows as paid when you mark it delivered.";
  }
  const providerLabel = shippingProvider
    ? (shippingProviderLabel(shippingProvider) === "—" ? "the courier" : shippingProviderLabel(shippingProvider))
    : "the courier";
  if (collected) {
    return `Cash collected by ${providerLabel}.${refundedPart}`;
  }
  if (orderStatus === "DELIVERED") {
    return "Delivered. Waiting for the cash to be confirmed.";
  }
  return `To be collected by ${providerLabel} on delivery.`;
}

export function AdminOrderFulfillmentPanel({
  initialOrderId,
  hideOrderPicker = false,
}: AdminOrderFulfillmentPanelProps) {
  const api = useAuthenticatedApi();
  const files = useFileDownloader();
  const { confirm, confirmDialog } = useConfirm();
  const user = useAuthStore((s) => s.user);
  const canWrite = hasAdminPermission(user, ADMIN_PERMISSIONS.ordersWrite);
  const canNotify = hasAdminPermission(user, ADMIN_PERMISSIONS.ordersNotify);

  const [orders, setOrders] = useState<AdminOrdersListResponse["items"]>([]);
  const [selectedOrderId, setSelectedOrderId] = useState(initialOrderId ?? "");
  const [detail, setDetail] = useState<AdminOrderDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Surface transient error/success as global toast popups instead of large in-panel banners.
  useEffect(() => {
    if (error) toast.error(error);
  }, [error]);
  useEffect(() => {
    if (success) toast.success(success);
  }, [success]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  // Linking a parcel that was booked outside the app (e.g. cloned and shipped from the
  // courier's own dashboard after the original reference was cancelled).
  const [attachAwbOpen, setAttachAwbOpen] = useState(false);
  const [attachAwbValue, setAttachAwbValue] = useState("");
  // Optional: Shiprocket's own Shipment ID. Resolved from the AWB automatically when the
  // courier recognises it; typed in from the dashboard when it does not. Label and pickup
  // are keyed by this id, not the AWB.
  const [attachShipmentId, setAttachShipmentId] = useState("");
  // Only once the merchant picks one; until then the server takes the order's own courier.
  const [attachCourier, setAttachCourier] = useState<AttachCourier | null>(null);
  // Cancel-order modal (reason + optional note per the design system's cancel flow).
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState<string>(CANCEL_REASONS[0]);
  const [cancelNote, setCancelNote] = useState("");
  const [pickupWasScheduled, setPickupWasScheduled] = useState(false);
  // A requested booking whose AWB has not arrived yet. Shipping stays off meanwhile.
  const [awaitingAwb, setAwaitingAwb] = useState(false);
  const pollCancelRef = useRef<(() => void) | null>(null);
  // A retry after a timeout replays the same action (booking, pickup, cancel) instead of
  // requesting it twice, and a double click sends one request.
  const [orderAction] = useState(createRetryableAction);
  const [detailSequence] = useState(createRequestSequence);
  // Leaving the page or switching order ends the AWB poll.
  useEffect(() => () => pollCancelRef.current?.(), [selectedOrderId]);

  const loadOrders = useCallback(async () => {
    try {
      const data = await api<AdminOrdersListResponse>("/admin/orders?page=1&limit=30");
      setOrders(getPaginatedItems(data));
    } catch (err) {
      setError(getAdminOrderErrorMessage(err));
    }
  }, [api]);

  const loadDetail = useCallback(
    async (orderId: string) => {
      if (!orderId) { setDetail(null); return; }
      setLoadingDetail(true);
      setError(null);
      await runLatest(detailSequence, () => api<AdminOrderDetail>(`/admin/orders/${orderId}`), {
        success: setDetail,
        error: (err) => {
          setDetail(null);
          setError(getAdminOrderErrorMessage(err));
        },
        settled: () => setLoadingDetail(false),
      });
    },
    [api, detailSequence],
  );

  useEffect(() => {
    if (hideOrderPicker || initialOrderId) return;
    let cancelled = false;
    void (async () => {
      try {
        const data = await api<AdminOrdersListResponse>("/admin/orders?page=1&limit=30");
        if (!cancelled) setOrders(getPaginatedItems(data));
      } catch (err) {
        if (!cancelled) setError(getAdminOrderErrorMessage(err));
      }
    })();
    return () => { cancelled = true; };
  }, [api, hideOrderPicker, initialOrderId]);

  useEffect(() => {
    if (initialOrderId) setSelectedOrderId(initialOrderId);
  }, [initialOrderId]);

  useEffect(() => { setPickupWasScheduled(false); setAttachCourier(null); }, [selectedOrderId]);

  useEffect(() => {
    if (!selectedOrderId) return;
    let cancelled = false;
    setLoadingDetail(true);
    setError(null);
    void (async () => {
      try {
        const data = await api<AdminOrderDetail>(`/admin/orders/${selectedOrderId}`);
        if (!cancelled) setDetail(data);
      } catch (err) {
        if (!cancelled) { setDetail(null); setError(getAdminOrderErrorMessage(err)); }
      } finally {
        if (!cancelled) setLoadingDetail(false);
      }
    })();
    return () => { cancelled = true; };
  }, [api, selectedOrderId]);

  // The invoice is generated asynchronously (a few seconds after the order is
  // confirmed/paid). Without this, the panel showed a permanently-disabled
  // "Print invoice" button reading "still being generated" until the admin manually
  // refreshed. Poll a handful of times so the button self-enables the moment the PDF
  // lands. Each detail fetch also triggers the backend's invoice self-heal re-enqueue,
  // so orders whose generation job previously failed regenerate automatically. A stuck
  // invoice after that means the seller identity (store/seller name, address, state) is
  // incomplete — GSTIN, HSN and FSSAI are all optional and never block generation.
  useEffect(() => {
    if (!detail || detail.id !== selectedOrderId) return;
    if (detail.invoice?.hasPdf) return;
    // Only invoice-eligible orders can gain an invoice (matches the backend's
    // generation + self-heal gate) — polling any other status never resolves.
    if (!isInvoiceEligibleOrderStatus(detail.status)) return;
    let cancelled = false;
    let attempts = 0;
    const timer = setInterval(() => {
      if (cancelled) return;
      attempts += 1;
      if (attempts > 12) {
        clearInterval(timer);
        return;
      }
      void (async () => {
        try {
          const fresh = await api<AdminOrderDetail>(`/admin/orders/${selectedOrderId}`);
          if (cancelled) return;
          setDetail(fresh);
          if (fresh.invoice?.hasPdf) clearInterval(timer);
        } catch {
          /* transient — keep polling */
        }
      })();
    }, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [api, selectedOrderId, detail?.id, detail?.invoice?.hasPdf, detail?.status]);

  const pollUntilShipped = useCallback(
    (orderId: string, previousAwb: string | null, previousFailedAt: string | null) => {
      let cancelled = false;
      pollCancelRef.current?.();
      pollCancelRef.current = () => {
        cancelled = true;
        setAwaitingAwb(false);
      };
      setAwaitingAwb(true);
      // This is a failure, not a success: show the courier's reason, which the worker records on
      // the order, instead of a green banner.
      const reportFailure = (reason: string | null) => {
        setAwaitingAwb(false);
        setSuccess(null);
        setError(
          reason
            ? `The parcel was not booked. ${reason}`
            : "The courier has not returned an AWB yet. Refresh in a minute — if it stays empty, the booking failed and the reason will appear here.",
        );
      };
      void (async () => {
        const maxAttempts = 12;
        for (let i = 0; i < maxAttempts; i++) {
          await new Promise<void>((res) => setTimeout(res, 5000));
          if (cancelled) return;
          try {
            const data = await api<AdminOrderDetail>(`/admin/orders/${orderId}`);
            if (cancelled) return;
            setDetail(data);
            if (hasNewAwb(data, previousAwb)) {
              setAwaitingAwb(false);
              setSuccess("Shipment booked! AWB has been assigned.");
              notifyAdminDataChanged(["orders", "shipments", "dashboard"]);
              await new Promise<void>((res) => setTimeout(res, 3000));
              if (cancelled) return;
              try {
                const final = await api<AdminOrderDetail>(`/admin/orders/${orderId}`);
                if (!cancelled) setDetail(final);
              } catch { /* ignore */ }
              return;
            }
            // Until the new job starts, the order still has the reason of the attempt before it.
            if (data.shipmentBookingError && data.shipmentBookingFailedAt !== previousFailedAt) {
              reportFailure(data.shipmentBookingError);
              return;
            }
          } catch { /* ignore transient */ }
        }
        if (!cancelled) {
          let reason: string | null = null;
          try {
            const latest = await api<AdminOrderDetail>(`/admin/orders/${orderId}`);
            if (!cancelled) setDetail(latest);
            reason = latest.shipmentBookingError ?? null;
          } catch { /* fall through to the generic message */ }
          if (!cancelled) reportFailure(reason);
        }
      })();
    },
    [api],
  );

  /** Resolves true once the backend accepted the action (even if the refresh after it failed). */
  const runAction = async (
    actionKey: string,
    endpoint: string,
    options: { method?: "POST" | "PATCH"; body?: Record<string, unknown> } = {},
  ): Promise<boolean> => {
    if (!selectedOrderId) { setError("Select an order first."); return false; }
    setBusyAction(actionKey);
    setError(null);
    setSuccess(null);
    let accepted = false;
    const previousAwb = detail?.shipment?.awb ?? null;
    const previousFailedAt = detail?.shipmentBookingFailedAt ?? null;
    try {
      const method = options.method ?? "POST";
      const url = endpoint.replace(":id", selectedOrderId);
      const body = options.body ?? {};
      await orderAction.run({ method, url, body }, (idempotencyKey) =>
        api(url, { method, idempotencyKey, body: JSON.stringify(body) }),
      );
      accepted = true;
      if (actionKey === "ship") {
        setSuccess("Shipment booking queued — polling for AWB (up to 60s)…");
        await loadDetail(selectedOrderId);
        if (!hideOrderPicker) await loadOrders();
        pollUntilShipped(selectedOrderId, previousAwb, previousFailedAt);
      } else {
        setSuccess("Action completed. Refreshing order state…");
        await loadDetail(selectedOrderId);
        if (!hideOrderPicker) await loadOrders();
        notifyAdminDataChanged(["orders", "shipments", "dashboard"]);
      }
    } catch (err) {
      setError(getAdminOrderErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
    return accepted;
  };

  /** The courier an AWB is attached for: the merchant's choice, or the one the server takes without it. */
  const parcelCourier: AttachCourier =
    attachCourier ??
    ((detail?.shipment?.provider ?? detail?.selectedShippingProvider) === "DELHIVERY" ? "DELHIVERY" : "SHIPROCKET");

  const runAttachAwb = async () => {
    if (!selectedOrderId) return;
    const awb = attachAwbValue.trim();
    if (!awb) { setError("Enter the AWB number from the courier."); return; }
    setBusyAction("attach-awb");
    setError(null);
    setSuccess(null);
    try {
      const url = `/admin/orders/${selectedOrderId}/attach-awb`;
      const attach = (extra: { confirmDuplicateAwb?: true }) => {
        const body = {
          awbNumber: awb,
          ...(attachCourier ? { provider: attachCourier } : {}),
          ...(parcelCourier === "SHIPROCKET" && attachShipmentId.trim()
            ? { shiprocketShipmentId: attachShipmentId.trim() }
            : {}),
          ...extra,
        };
        return orderAction.run({ url, body }, (idempotencyKey) =>
          api<{ awbNumber: string; customerNotified: boolean }>(url, {
            method: "POST",
            idempotencyKey,
            body: JSON.stringify(body),
          }),
        );
      };
      let result;
      try {
        result = await attach({});
      } catch (err) {
        if (!(err instanceof ApiError && err.details?.hintKey === "awb_on_other_order")) throw err;
        // Usually a wrong number, but two orders can travel in one parcel.
        const inOneParcel = await confirm({
          title: "Attach the same AWB to this order too?",
          description: `${getAdminOrderErrorMessage(err)} Both orders then follow the same tracking.`,
          confirmLabel: "Attach anyway",
          tone: "primary",
        });
        if (!inOneParcel) return;
        result = await attach({ confirmDuplicateAwb: true });
      }
      setAttachAwbValue("");
      setAttachShipmentId("");
      setAttachCourier(null);
      setAttachAwbOpen(false);
      setSuccess(
        result.customerNotified
          ? `AWB ${result.awbNumber} attached. The customer has been sent the tracking details.`
          : `AWB ${result.awbNumber} attached, but the customer was not told. Use Resend notification in More actions to see why.`,
      );
      await loadDetail(selectedOrderId);
      if (!hideOrderPicker) await loadOrders();
      notifyAdminDataChanged(["orders", "shipments", "dashboard"]);
    } catch (err) {
      setError(getAdminOrderErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const runPrintLabel = async () => {
    if (!selectedOrderId) return;
    setBusyAction("print-label");
    setError(null);
    setSuccess(null);
    try {
      const url = `/admin/orders/${selectedOrderId}/print-label`;
      const result = await orderAction.run({ url }, (idempotencyKey) =>
        api<AdminPrintLabelResponse>(url, { method: "POST", idempotencyKey, body: JSON.stringify({}) }),
      );
      if (result.labelUrl) {
        window.open(result.labelUrl, "_blank", "noopener,noreferrer");
      } else if (result.labelHtml) {
        // Delhivery returns rendered HTML. Open it as a Blob URL in a new tab
        // (the label page is mobile-responsive and has Print / Download buttons).
        // A Blob document has no parent CSP, so the inline base64 barcode and
        // logo render. `noopener` is omitted so we can detect a blocked popup
        // (common on mobile) and fall back to a direct download.
        const blob = new Blob([result.labelHtml], { type: "text/html" });
        const blobUrl = URL.createObjectURL(blob);
        const awbForName = detail?.shipment?.awb ?? selectedOrderId;
        const win = window.open(blobUrl, "_blank");
        if (!win) {
          // Popup blocked (typical on mobile) — download the label so it can be
          // opened, printed, and stuck on the package.
          const anchor = document.createElement("a");
          anchor.href = blobUrl;
          anchor.download = `delhivery-label-${awbForName}.html`;
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
        }
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
      }
      setSuccess("Label ready.");
      await loadDetail(selectedOrderId);
      notifyAdminDataChanged(["orders", "shipments", "dashboard"]);
    } catch (err) {
      setError(getAdminOrderErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const runSchedulePickup = async () => {
    if (!selectedOrderId) return;
    setBusyAction("schedule-pickup");
    setError(null);
    setSuccess(null);
    try {
      const url = `/admin/orders/${selectedOrderId}/schedule-pickup`;
      const result = await orderAction.run({ url }, (idempotencyKey) =>
        api<AdminSchedulePickupResponse>(url, { method: "POST", idempotencyKey, body: JSON.stringify({}) }),
      );
      setPickupWasScheduled(true);
      const isDelhivery = shipment?.provider === "DELHIVERY";
      const providerName = isDelhivery ? "Delhivery" : "Shiprocket";
      const pickupRef = result.pickupTokenNumber
        ? ` (${providerName} pickup #${result.pickupTokenNumber})`
        : "";
      if (result.alreadyScheduled) {
        // A pickup is already arranged — the courier visit covers this shipment
        // too, so no new slot was created. The order stays in the provider's
        // pre-pickup queue until the courier physically scans the label.
        setSuccess(
          `Pickup already arranged${pickupRef} — every ready shipment at this pickup location is collected in that visit. It stays in "Ready to Ship" on ${providerName} until the courier scans the label.`,
        );
      } else {
        setSuccess(
          result.pickupScheduledDate
            ? `Pickup scheduled for ${formatAdminDate(result.pickupScheduledDate)}${pickupRef}.`
            : `Pickup scheduled${pickupRef}.`,
        );
      }
      await loadDetail(selectedOrderId);
      notifyAdminDataChanged(["orders", "shipments", "dashboard"]);
    } catch (err) {
      setError(getAdminOrderErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const downloadInvoice = async () => {
    if (!selectedOrderId || !detail) return;
    setBusyAction("invoice");
    setError(null);
    try {
      const response = await files.fetch(
        `/admin/orders/${selectedOrderId}/invoice.pdf`,
        "Unable to download invoice.",
      );
      await saveFile(response, {
        fallback: detail.invoice?.invoiceNumber
          ? `${detail.invoice.invoiceNumber}.pdf`
          : `${detail.orderNumber}-invoice.pdf`,
      });
      // First download may have generated the invoice on demand — refresh so the
      // invoice number shows in the panel.
      if (!detail.invoice?.hasPdf) {
        try {
          const fresh = await api<AdminOrderDetail>(`/admin/orders/${selectedOrderId}`);
          setDetail(fresh);
        } catch {
          /* non-fatal — the polling effect refreshes shortly */
        }
      }
    } catch (err) {
      setError(getAdminOrderErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  // Local delivery: open the GST invoice PDF in a new tab, print-ready — this is the
  // bill packed with the order. Falls back to a download when the popup is blocked
  // (common on mobile).
  const printInvoice = async () => {
    if (!selectedOrderId || !detail) return;
    setBusyAction("print-invoice");
    setError(null);
    try {
      const response = await files.fetch(
        `/admin/orders/${selectedOrderId}/invoice.pdf`,
        "Unable to load invoice for printing.",
      );
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(new Blob([blob], { type: "application/pdf" }));
      const win = window.open(objectUrl, "_blank");
      if (!win) {
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = resolveDownloadFilename(
          response,
          detail.invoice?.invoiceNumber
            ? `${detail.invoice.invoiceNumber}.pdf`
            : `${detail.orderNumber}-invoice.pdf`,
        );
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      }
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
      setSuccess("Invoice ready to print.");
    } catch (err) {
      setError(getAdminOrderErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const shipment = detail?.shipment;
  // Which steps apply to this order, including none at all when it was placed while delivery was
  // off. See lib/order-fulfilment.ts for the rules.
  const {
    deliveryOff,
    isLocal,
    hasShipment,
    orderTerminal,
    delivered,
    fulfilmentActive,
    showCourierSteps,
    canRebookCancelled,
    canShip,
    canCancel,
    canSync,
    bookingFailed,
    shippedWithoutAwb,
  } = resolveOrderFulfilment(detail);
  const deliveryOffNotice = deliveryOff && detail ? deliveryOffOrderNotice(detail.status) : null;
  const pickupScheduled = Boolean(shipment?.pickupScheduledDate);
  const labelUrl = shipment?.shipmentLabelUrl ?? shipment?.labelUrl ?? null;

  // Pickup can be scheduled once an AWB is booked, regardless of provider.
  // Shiprocket exposes a shiprocketShipmentId; Delhivery does not, but its adapter
  // schedules pickup by warehouse location — so gate on a booked shipment, not a
  // Shiprocket-specific id (which would permanently disable the button for Delhivery).
  const canSchedulePickup =
    fulfilmentActive &&
    hasShipment &&
    !pickupScheduled &&
    !pickupWasScheduled &&
    detail?.status !== "DELIVERED";
  const canPrintLabel = fulfilmentActive && hasShipment;

  const runSyncStatus = async () => {
    if (!shipment?.id || busyAction) return;
    setBusyAction("sync");
    setError(null);
    setSuccess(null);
    try {
      const result = await api<{ synced: boolean; message: string; shipmentStatus: string; orderStatus: string }>(
        `/admin/shipments/${shipment.id}/sync`,
        { method: "POST" },
      );
      if (!result.synced) {
        toast.info(result.message); // Nothing changed: already up to date, or a status we don't map.
      } else {
        setSuccess(result.message);
        notifyAdminDataChanged(["orders", "shipments", "dashboard"]);
        await loadDetail(selectedOrderId!);
      }
    } catch (err) {
      setError(getAdminOrderErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <section className="grid min-w-0 grid-cols-1 overflow-hidden rounded-xl border border-border bg-card">
      {confirmDialog}
      {/* Cancel-order modal: reason + optional note. Cancelling recalls the shipment,
          restocks items and auto-refunds prepaid payments (backend side-effects). */}
      <Dialog open={cancelOpen} onOpenChange={(open) => busyAction === null && setCancelOpen(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Ban className="size-4 text-destructive" />
              Cancel Order
            </DialogTitle>
            <DialogDescription>
              {deliveryOff
                ? "This cannot be undone. Items are restocked and the payment is automatically refunded to the customer. Anything already handed over outside this store has to be sorted out with the customer directly."
                : "This cannot be undone. The shipment is recalled (RTO if already in transit), items are restocked, and prepaid payments are automatically refunded to the customer."}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            {/* A failed cancel keeps the dialog (and the typed reason) open with the error here. */}
            {error ? (
              <p
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                {error}
              </p>
            ) : null}
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-foreground">Reason</span>
              <select
                value={cancelReason}
                onChange={(event) => setCancelReason(event.target.value)}
                disabled={busyAction !== null}
                className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {CANCEL_REASONS.map((reason) => (
                  <option key={reason} value={reason}>
                    {reason}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-foreground">
                Notes <span className="font-normal text-muted-foreground">(optional)</span>
              </span>
              <Textarea
                value={cancelNote}
                onChange={(event) => setCancelNote(event.target.value)}
                placeholder="Anything worth recording about this cancellation…"
                rows={3}
                maxLength={CANCEL_NOTE_MAX_LENGTH}
                disabled={busyAction !== null}
              />
            </label>
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busyAction !== null}
              onClick={() => setCancelOpen(false)}
            >
              Keep Order
            </Button>
            <Button
              type="button"
              variant="destructive"
              loading={busyAction === "cancel"}
              onClick={() => {
                void runAction("cancel", "/admin/orders/:id/cancel", {
                  body: { reason: buildCancelReason(cancelReason, cancelNote) },
                }).then((accepted) => {
                  if (accepted) setCancelOpen(false);
                });
              }}
            >
              Cancel Order
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Header */}
      <header className="border-b border-border px-4 py-3 sm:px-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold">
            Fulfilment
            {isLocal ? (
              <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success ">
                <Bike className="h-3 w-3" aria-hidden />
                Local delivery
              </span>
            ) : shipment?.provider ? (
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                via{" "}
                {shippingProviderLabel(shipment.provider)}
              </span>
            ) : null}
          </h2>
          {!hideOrderPicker && selectedOrderId ? (
            <Link
              href={`/admin/orders/${selectedOrderId}`}
              className="text-xs text-primary hover:underline"
            >
              Open detail →
            </Link>
          ) : null}
        </div>
        <p className="mt-0.5 text-sm text-muted-foreground">
          {deliveryOff
            ? "This store does not deliver this order."
            : isLocal
              ? "Local pincode — you deliver this yourself. No courier is booked."
              : "Book the courier, schedule pickup, then print the label."}
        </p>
      </header>

      <div className="grid min-w-0 gap-5 p-4 sm:p-5">
        {/* Order picker */}
        {!hideOrderPicker ? (
          <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium">
            Select order
            <select
              className="h-10 rounded-lg border border-border bg-background px-3 text-sm focus:outline-none focus:ring-1 focus:ring-primary"
              value={selectedOrderId}
              onChange={(e) => {
                const v = e.target.value;
                setSelectedOrderId(v);
                if (!v) setDetail(null);
              }}
            >
              <option value="">— choose —</option>
              {orders.map((order) => (
                <option key={order.id} value={order.id}>
                  {order.orderNumber} · {order.paymentMode} · {order.status}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {loadingDetail ? (
          <div className="space-y-2">
            <div className="h-4 w-3/4 animate-pulse rounded bg-muted" />
            <div className="h-4 w-1/2 animate-pulse rounded bg-muted" />
          </div>
        ) : null}

        {deliveryOffNotice ? (
          <Notice tone={orderTerminal ? "info" : "success"} title={deliveryOffNotice.title}>
            {deliveryOffNotice.body}
          </Notice>
        ) : null}

        {/* The courier's own reason for refusing the booking. Without this the merchant
            only sees an order with no AWB and no explanation — the reason lives in the
            worker log and an ops email, neither of which they can reach. */}
        {bookingFailed ? (
          <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
            <p className="text-sm font-semibold text-destructive">
              The parcel was not booked
            </p>
            <p className="mt-1 break-words text-sm text-foreground">
              {detail?.shipmentBookingError}
            </p>
            <p className="mt-2 text-xs text-muted-foreground">
              Fix the cause, then press “Ship order” again. If the courier refused, check the
              wallet balance, the pickup address and the destination with{" "}
              {shippingProviderLabel(detail?.selectedShippingProvider ?? null)}.
              {detail?.shipmentBookingFailedAt
                ? ` Last attempt ${new Date(detail.shipmentBookingFailedAt).toLocaleString()}.`
                : ""}
            </p>
          </div>
        ) : null}

        {/* A cancelled booking is a dead end for the parcel but not for the order —
            say so plainly and point at the action, since every other field still looks
            like a normally shipped order. */}
        {canRebookCancelled ? (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-900/50 dark:bg-amber-950/20">
            <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">
              This shipment was cancelled at the courier
            </p>
            <p className="mt-1 text-sm text-amber-900/90 dark:text-amber-200/90">
              AWB {shipment?.awb ?? "—"} is no longer valid, so nothing is on its way.
              The order is still paid and live — press “Ship order” to book it again.
              It goes to the courier as a new shipment, because a cancelled booking cannot
              be revived.
            </p>
          </div>
        ) : null}

        {/* Escape hatch when booking cannot succeed here — typically the courier
            cancelled our reference and the parcel was re-created and shipped from the
            courier's own dashboard. Without this the order stays "not booked" forever
            and the customer never gets tracking. */}
        {canWrite && !isLocal && (((bookingFailed || shippedWithoutAwb) && fulfilmentActive) || canRebookCancelled) ? (
          <div className="rounded-lg border border-border bg-muted/30 p-3">
            {attachAwbOpen ? (
              <div className="flex flex-col gap-2">
                <label className="text-sm font-medium text-foreground" htmlFor="attach-awb">
                  AWB from the courier dashboard
                </label>
                <p className="text-xs text-muted-foreground">
                  Use this only for a parcel already booked with the courier outside this
                  app. It records the AWB and sends the customer their tracking — it does
                  not create a booking.
                </p>
                <input
                  id="attach-awb"
                  value={attachAwbValue}
                  onChange={(event) => setAttachAwbValue(event.target.value)}
                  placeholder="e.g. 1234567890123"
                  className="h-10 rounded-lg border border-border bg-background px-3 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                  disabled={busyAction !== null}
                />
                <label className="text-sm font-medium text-foreground" htmlFor="attach-courier">
                  Courier that carries the parcel
                </label>
                <p className="text-xs text-muted-foreground">
                  The account the parcel was booked in. The customer&apos;s tracking link and all
                  status updates come from it.
                </p>
                <select
                  id="attach-courier"
                  value={parcelCourier}
                  onChange={(event) => setAttachCourier(event.target.value as AttachCourier)}
                  className="h-10 rounded-lg border border-border bg-background px-3 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                  disabled={busyAction !== null}
                >
                  {ATTACH_COURIERS.map((courier) => (
                    <option key={courier} value={courier}>
                      {shippingProviderLabel(courier)}
                    </option>
                  ))}
                </select>
                {parcelCourier === "SHIPROCKET" ? (
                  <>
                    <label className="text-sm font-medium text-foreground" htmlFor="attach-shipment-id">
                      Shiprocket Shipment ID <span className="font-normal text-muted-foreground">(optional)</span>
                    </label>
                    <p className="text-xs text-muted-foreground">
                      Only needed if printing the label or scheduling pickup here fails
                      afterwards — normally this is found from the AWB automatically. It is
                      shown on the shipment in the Shiprocket dashboard.
                    </p>
                    <input
                      id="attach-shipment-id"
                      value={attachShipmentId}
                      onChange={(event) => setAttachShipmentId(event.target.value)}
                      placeholder="e.g. 123456789"
                      className="h-10 rounded-lg border border-border bg-background px-3 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                      disabled={busyAction !== null}
                    />
                  </>
                ) : null}
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void runAttachAwb()}
                    disabled={busyAction !== null || !attachAwbValue.trim()}
                    className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
                  >
                    {busyAction === "attach-awb" ? "Attaching…" : "Attach AWB"}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setAttachAwbOpen(false); setAttachAwbValue(""); setAttachShipmentId(""); setAttachCourier(null); }}
                    disabled={busyAction !== null}
                    className="rounded-lg border border-border px-3 py-1.5 text-sm"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setAttachAwbOpen(true)}
                className="text-sm font-medium text-primary hover:underline"
              >
                Already shipped it from the courier dashboard? Attach the AWB →
              </button>
            )}
          </div>
        ) : null}

        {/* Order info grid */}
        {detail && detail.id === selectedOrderId ? (
          <div className="grid min-w-0 grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
            {/* Order and payment status live in the page header / sidebar on the detail
                page; the picker variant (no header) still shows them here. */}
            {!hideOrderPicker ? (
              <>
                <InfoChip label="Payment mode" value={sentenceCaseEnum(detail.paymentMode)} />
                <InfoChip label="Order status" value={orderStatusDisplay(detail.status, detail).label} />
                <InfoChip label="Payment status" value={paymentStatusDisplay(detail.payment?.status).label} />
              </>
            ) : null}
            <InfoChip
              label={deliveryOff ? "Payment" : "COD / collection"}
              value={codCollectionCopy(
                detail.paymentMode,
                detail.payment?.status,
                detail.status,
                detail.shipment?.provider,
                isLocal,
              )}
            />
            {isLocal && detail.shippingAddress ? (
              <div className="sm:col-span-2 rounded-lg border border-success/30 bg-success/10 p-3">
                <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-success">
                  <MapPin className="h-3.5 w-3.5" aria-hidden />
                  Deliver to
                </p>
                <p className="text-sm font-medium text-foreground">
                  {detail.shippingAddress.fullName} · {detail.shippingAddress.phone}
                </p>
                <p className="text-sm text-muted-foreground">
                  {[
                    detail.shippingAddress.line1,
                    detail.shippingAddress.line2,
                    detail.shippingAddress.city,
                    detail.shippingAddress.state,
                    detail.shippingAddress.pincode,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </p>
              </div>
            ) : null}
            {!isLocal && !deliveryOff ? (
              <>
                <InfoChip
                  label="Can ship now"
                  valueNode={
                    detail.canShipNow ? (
                      <span className="flex items-center gap-1 text-success">
                        <CheckCircle2 className="h-3.5 w-3.5" /> Yes
                      </span>
                    ) : (
                      <span className="flex items-center gap-1 text-muted-foreground">
                        <XCircle className="h-3.5 w-3.5" />
                        {detail.shipBlockReason ?? "Blocked"}
                      </span>
                    )
                  }
                />
                {detail?.selectedShippingProvider ? (
                  <InfoChip
                    label="Provider (locked at checkout)"
                    valueNode={
                      <span className="flex items-center gap-1.5">
                        <span className="font-medium">{shippingProviderLabel(detail.selectedShippingProvider)}</span>
                        {/* Only claim a booking is in flight when one actually is. The
                            badge used to show on any order with a provider locked at
                            checkout, so an order nobody had tried to ship still read
                            "Awaiting AWB" — which made a failed booking look pending. */}
                        {bookingFailed ? (
                          <span className="rounded-sm bg-destructive/10 px-1.5 py-0.5 text-xs font-medium text-destructive">
                            Booking failed
                          </span>
                        ) : !shipment?.awb && (busyAction === "ship" || awaitingAwb) ? (
                          <span className="rounded-sm bg-warning-soft px-1.5 py-0.5 text-xs font-medium text-warning">
                            Awaiting AWB
                          </span>
                        ) : null}
                      </span>
                    }
                  />
                ) : null}
                {shipment?.provider && shipment.provider !== detail.selectedShippingProvider ? (
                  <InfoChip
                    label="Courier of the parcel"
                    value={shippingProviderLabel(shipment.provider)}
                  />
                ) : null}
              </>
            ) : null}
            {!deliveryOff && detail?.shippingChargeQuotedPaise != null && (
              <InfoChip
                label={isLocal ? "Local delivery fee quoted" : "Rate quoted at checkout"}
                value={`₹${(detail.shippingChargeQuotedPaise / 100).toFixed(2)}`}
              />
            )}
            {!isLocal && !deliveryOff ? (
              <>
            <InfoChip label="AWB" value={shipment?.awb ?? "Not booked yet"} mono />
            <InfoChip
              label="Shipment status"
              valueNode={
                <span className="flex items-center gap-2">
                  <span
                    className={
                      shipment?.status === "CANCELLED"
                        ? "text-destructive"
                        : shipment?.status === "DELIVERED"
                          ? "text-success"
                          : undefined
                    }
                  >
                    {shipment?.status ? sentenceCaseEnum(shipment.status) : "—"}
                  </span>
                  {canSync ? (
                    <button
                      type="button"
                      onClick={runSyncStatus}
                      disabled={busyAction !== null}
                      className="flex items-center gap-1 text-xs text-primary hover:underline disabled:opacity-50"
                      title="Pull latest status from shipping provider"
                    >
                      <RefreshCw className={`h-3 w-3 ${busyAction === "sync" ? "animate-spin" : ""}`} />
                      {busyAction === "sync" ? "Syncing…" : "Sync"}
                    </button>
                  ) : null}
                </span>
              }
            />
            <InfoChip
              label="Pickup scheduled"
              value={
                shipment?.pickupScheduledDate
                  ? formatAdminDate(shipment.pickupScheduledDate)
                  : pickupWasScheduled
                    ? "Scheduled (date not returned)"
                    : "Not yet"
              }
            />
            {labelUrl ? (
              <div className="sm:col-span-2">
                <p className="mb-0.5 text-xs text-muted-foreground">Label</p>
                <a
                  href={labelUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sm font-medium text-primary hover:underline"
                >
                  Open shipping label →
                </a>
              </div>
            ) : null}
              </>
            ) : null}
          </div>
        ) : null}

        {/* Local delivery orders: no courier steps at all — print the invoice (the
            packed bill) and advance the status manually from "Update order status". */}
        {isLocal && detail ? (
          <div className="grid min-w-0 grid-cols-1 gap-3">
            <div className="grid min-w-0 grid-cols-1 gap-2">
              <ActionButton
                step={1}
                label="Print invoice"
                sublabel="GST bill, print-ready"
                icon={<Printer className="h-4 w-4" />}
                busy={busyAction === "print-invoice"}
                disabled={
                  (!detail.invoice?.hasPdf && !isInvoiceEligibleOrderStatus(detail.status)) ||
                  busyAction !== null
                }
                onClick={() => void printInvoice()}
                title={
                  detail.invoice?.hasPdf
                    ? "Opens the GST invoice PDF in a new tab, ready to print and pack with the order"
                    : "Opens the GST invoice PDF (generated on the spot if needed), ready to print and pack with the order. If it fails, complete the seller details (legal name, address, state) in Admin → Settings → Store. GSTIN, HSN and FSSAI are optional."
                }
                primary
              />
            </div>
            <div className="rounded-lg bg-muted px-4 py-3 text-sm text-muted-foreground">
              {delivered
                ? "This local order has been delivered. Nothing more to do here."
                : orderTerminal
                  ? `This local order is ${(detail.status ?? "cancelled").toLowerCase()}.`
                  : "Deliver the package yourself, then advance the status (Processing → Out for delivery → Delivered) under “Order progress”. The customer is notified when it goes out for delivery and when it is delivered."}
            </div>
          </div>
        ) : null}

        {/* Primary action steps — hidden entirely once the order/shipment is terminal
            (cancelled/refunded): shipping, pickup and label no longer apply. */}
        {isLocal || deliveryOff ? null : showCourierSteps ? (
          <div className="grid min-w-0 grid-cols-1 gap-2">
            <ActionButton
              step={1}
              label="Ship order"
              sublabel="Book AWB"
              icon={<Truck className="h-4 w-4" />}
              busy={busyAction === "ship" || awaitingAwb}
              disabled={!canWrite || !canShip || awaitingAwb || busyAction !== null}
              onClick={() => runAction("ship", "/admin/orders/:id/ship")}
              primary
            />
            <ActionButton
              step={2}
              label="Schedule pickup"
              sublabel="Courier visit"
              icon={<Calendar className="h-4 w-4" />}
              busy={busyAction === "schedule-pickup"}
              disabled={!canWrite || !canSchedulePickup || busyAction !== null}
              onClick={runSchedulePickup}
              title={
                canSchedulePickup
                  ? "Requests a courier pickup for your warehouse. One pickup collects every ready shipment — safe to schedule on each order."
                  : !hasShipment
                    ? "Book the shipment (AWB) first"
                    : pickupScheduled || pickupWasScheduled
                      ? "Pickup already scheduled — this shipment is covered"
                      : "Pickup unavailable for this order"
              }
            />
            <ActionButton
              step={3}
              label="Print label"
              sublabel="Download PDF"
              icon={<Printer className="h-4 w-4" />}
              busy={busyAction === "print-label"}
              disabled={!canPrintLabel || busyAction !== null}
              onClick={runPrintLabel}
              title={canPrintLabel ? undefined : "Book shipment first"}
            />
          </div>
        ) : (
          <div className="rounded-lg bg-muted px-4 py-3 text-sm text-muted-foreground">
            {delivered
              ? "This package has been delivered. Fulfilment actions (ship, schedule pickup, print label) are no longer needed."
              : `This order is ${(detail?.status ?? "cancelled").toLowerCase()}. Fulfilment actions (ship, schedule pickup, print label) are no longer available.`}
          </div>
        )}

        {fulfilmentActive && hasShipment ? (
          <p className="-mt-1 flex items-start gap-1.5 text-xs text-muted-foreground">
            <Calendar className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
            <span>
              {shipment?.provider === "DELHIVERY" ? (
                <>
                  Delhivery pickup is arranged per warehouse, not per order — one
                  courier visit collects every ready shipment. Scheduling again on
                  another order just confirms it&apos;s covered by the same visit.
                  The order stays in &quot;Ready to Ship&quot; on Delhivery until
                  the courier scans the label, so print and attach every label.
                </>
              ) : (
                <>
                  This adds the shipment to your pickup queue. One courier visit
                  per pickup location collects all queued shipments — schedule it
                  on each order (or use the provider&apos;s &quot;Add all to
                  pickup&quot;), and print and attach every label before handover.
                </>
              )}
            </span>
          </p>
        ) : null}

        {/* Secondary actions */}
        <div className="border-t border-border pt-4">
          <p className="mb-3 text-sm font-medium text-foreground">More actions</p>
          {/* NOTE: the standalone "Request refund" button was removed intentionally — refunds
              are issued via "Cancel order" (auto-refunds prepaid payments); a separate refund
              action on a live order only invited mistakes. Refund state still shows in the
              payment chip; the backend refund route remains for the status-management surface. */}
          <div className="flex flex-wrap gap-2">
            {hasAdminPermission(user, ADMIN_PERMISSIONS.ordersRefund) ? (
              <SecondaryButton
                icon={<Ban className="h-3.5 w-3.5" />}
                label="Cancel order"
                disabled={busyAction !== null || !canCancel}
                title={
                  canCancel
                    ? deliveryOff
                      ? "Cancels the order, restocks items, and refunds the payment"
                      : "Cancels the order, recalls the shipment (RTO if in transit), restocks items, and auto-refunds prepaid payments"
                    : "Order can no longer be cancelled at this stage"
                }
                variant="warning"
                onClick={() => {
                  setCancelReason(CANCEL_REASONS[0]);
                  setCancelNote("");
                  setError(null); // only this attempt's error belongs in the dialog
                  setCancelOpen(true);
                }}
              />
            ) : null}
            {canNotify ? (
              <SecondaryButton
                icon={<Mail className="h-3.5 w-3.5" />}
                label="Resend notification"
                title={
                  deliveryOff
                    ? "Resends the notification matching the order's CURRENT status (confirmed / cancelled) to the customer, on the channels chosen in Settings"
                    : "Resends the notification matching the order's CURRENT status (confirmed / shipped / out for delivery / delivered / cancelled) to the customer, on the channels chosen in Settings"
                }
                disabled={busyAction !== null}
                onClick={() =>
                  // Empty body: the backend takes the message from the order's current status and
                  // the channels from the store's notification settings.
                  runAction("retrigger", "/admin/orders/:id/notifications/retrigger")
                }
              />
            ) : null}
            {/* On the detail page the header already carries "Download invoice". */}
            {!hideOrderPicker &&
            (detail?.invoice?.hasPdf || (detail && isInvoiceEligibleOrderStatus(detail.status))) ? (
              <SecondaryButton
                icon={<FileDown className="h-3.5 w-3.5" />}
                label="Download invoice"
                disabled={busyAction !== null}
                onClick={downloadInvoice}
              />
            ) : null}
          </div>
        </div>

        {/* Error/success feedback surfaces via global toast popups (mirror effects above). */}
      </div>
    </section>
  );
}

function InfoChip({
  label,
  value,
  valueNode,
  mono,
  valueClass,
}: {
  label: string;
  value?: string;
  valueNode?: React.ReactNode;
  mono?: boolean;
  valueClass?: string;
}) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-0.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      {valueNode ?? (
        <span className={`min-w-0 break-words text-sm font-medium ${mono ? "font-mono" : ""} ${valueClass ?? ""}`}>
          {value}
        </span>
      )}
    </div>
  );
}

function ActionButton({
  step,
  label,
  sublabel,
  icon,
  busy,
  disabled,
  onClick,
  primary,
  title,
}: {
  step: number;
  label: string;
  sublabel: string;
  icon: React.ReactNode;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
  primary?: boolean;
  title?: string;
}) {
  // Full-width step row: the next actionable step is filled with the brand colour,
  // blocked steps recede and say why. Clear on a phone, scannable on desktop.
  const filled = primary && !disabled;
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      title={title}
      aria-busy={busy || undefined}
      className={cn(
        "flex min-h-14 w-full items-center gap-3 rounded-lg border px-4 py-3 text-left transition-colors disabled:cursor-not-allowed",
        filled
          ? "border-primary bg-primary text-primary-foreground hover:bg-primary/90"
          : "border-border bg-card text-foreground hover:bg-muted/60 disabled:bg-muted/40 disabled:text-muted-foreground",
      )}
    >
      <span
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular",
          filled ? "bg-primary-foreground/15" : "bg-muted text-muted-foreground",
        )}
      >
        {busy ? <Clock className="size-3.5 animate-pulse" aria-hidden /> : step}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium leading-tight">{busy ? `${label}…` : label}</span>
        <span className={cn("block text-xs", filled ? "text-primary-foreground/80" : "text-muted-foreground")}>
          {sublabel}
        </span>
      </span>
      <span className="shrink-0" aria-hidden>
        {icon}
      </span>
    </button>
  );
}

function SecondaryButton({
  icon,
  label,
  disabled,
  onClick,
  variant,
  title,
}: {
  icon: React.ReactNode;
  label: string;
  disabled: boolean;
  onClick: () => void;
  variant?: "danger" | "warning";
  title?: string;
}) {
  return (
    <Button
      type="button"
      size="lg"
      variant={variant ? "destructive" : "outline"}
      disabled={disabled}
      onClick={onClick}
      title={title}
    >
      {icon}
      {label}
    </Button>
  );
}
