"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Banknote,
  CheckCircle2,
  XCircle,
  Truck,
  RefreshCcw,
  Clock,
  User,
  Mail,
  Hash,
  Calendar,
  FileText,
  StickyNote,
  AlertCircle,
  RotateCcw,
  ChevronRight,
  Check,
} from "lucide-react";
import { AdminLoadingBlock } from "@/components/admin/ui/admin-ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/console";
import { ensureArray, type AdminReturnRequestDetail, type AdminReturnRequestItem } from "@/lib/admin-api";
import { readAdminNote } from "@/lib/admin-return-note";
import { manualRefundOwedPaise, returnRefundHint, type ReturnOrder } from "@/lib/admin-return-refund";
import { formatAdminDate, formatPaise } from "@/lib/admin-format";
import { ApiError } from "@/lib/api";
import { getApiErrorMessageWithHint } from "@/lib/error-messages";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { createIdempotencyKey } from "@/lib/idempotency";
import { cn } from "@/lib/utils";

// ── Status config ─────────────────────────────────────────────────────────────

interface StatusMeta {
  label: string;
  icon: React.ElementType;
  variant: "warning" | "info" | "destructive" | "success";
  text: string;
  bg: string;
  border: string;
}

const STATUS_META: Record<string, StatusMeta> = {
  REQUESTED: { label: "Requested", icon: Clock, variant: "warning", text: "text-warning", bg: "bg-warning-soft", border: "border-warning-soft" },
  APPROVED:  { label: "Approved",  icon: CheckCircle2, variant: "info", text: "text-info", bg: "bg-info-soft", border: "border-info-soft" },
  REJECTED:  { label: "Rejected",  icon: XCircle, variant: "destructive", text: "text-destructive", bg: "bg-destructive/10", border: "border-destructive/30" },
  PICKED_UP: { label: "Picked Up", icon: Truck, variant: "info", text: "text-info", bg: "bg-info-soft", border: "border-info-soft" },
  REFUNDED:  { label: "Refunded",  icon: RefreshCcw, variant: "success", text: "text-success", bg: "bg-success/10", border: "border-success/30" },
};

// Status flow order
const STATUS_FLOW = ["REQUESTED", "APPROVED", "PICKED_UP", "REFUNDED"];
const ALL_STATUSES = ["REQUESTED", "APPROVED", "REJECTED", "PICKED_UP", "REFUNDED"];

/**
 * Valid next statuses per current status — mirrors the backend transition guard
 * (OrdersService.RETURN_STATUS_TRANSITIONS). REJECTED and REFUNDED are terminal.
 */
const NEXT_STATUS_OPTIONS: Record<string, string[]> = {
  REQUESTED: ["APPROVED", "REJECTED"],
  APPROVED: ["PICKED_UP", "REJECTED"],
  PICKED_UP: ["REFUNDED"],
  REJECTED: [],
  REFUNDED: [],
};

function StatusBadge({ status }: { status: string }) {
  const meta = STATUS_META[status];
  if (!meta) return <span className="text-xs text-muted-foreground">{status}</span>;
  const Icon = meta.icon;
  return (
    <Badge variant={meta.variant}>
      <Icon className="h-3.5 w-3.5" />
      {meta.label}
    </Badge>
  );
}

// ── Status timeline ───────────────────────────────────────────────────────────

function StatusTimeline({ current }: { current: string }) {
  const isRejected = current === "REJECTED";
  const steps = isRejected
    ? ["REQUESTED", "REJECTED"]
    : STATUS_FLOW;

  const currentIdx = steps.indexOf(current);

  return (
    <div className="flex min-w-0 max-w-full items-center gap-0 overflow-x-auto">
      {steps.map((step, i) => {
        const meta = STATUS_META[step];
        if (!meta) return null;
        const Icon = meta.icon;
        const done = i <= currentIdx;
        const active = i === currentIdx;
        const isLast = i === steps.length - 1;

        return (
          <div key={step} className="flex items-center">
            <div className="flex flex-col items-center gap-1">
              <div className={cn(
                "flex h-8 w-8 items-center justify-center rounded-full border-2 transition-all",
                active ? cn(meta.bg, meta.border, "shadow-md") :
                done   ? "border-success/30 bg-success/10" :
                         "border-border bg-muted",
              )}>
                <Icon className={cn("h-3.5 w-3.5", active ? meta.text : done ? "text-success" : "text-muted-foreground/50")} />
              </div>
              <span className={cn("text-xs font-semibold whitespace-nowrap", active ? meta.text : done ? "text-success" : "text-muted-foreground/50")}>
                {meta.label}
              </span>
            </div>
            {!isLast && (
              <div className={cn("h-0.5 w-8 mx-1 mb-4 rounded-full transition-colors", done ? "bg-success/10" : "bg-border")} />
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── Info row ──────────────────────────────────────────────────────────────────

function InfoRow({ icon: Icon, label, children }: { icon: React.ElementType; label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted/50">
        <Icon className="h-3.5 w-3.5 text-muted-foreground" />
      </div>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label}</span>
        <div className="text-sm text-foreground">{children}</div>
      </div>
    </div>
  );
}

// ── Main component ───────────────────────────────────────────────────────────

interface AdminReturnDetailPanelProps {
  returnId: string;
}

export function AdminReturnDetailPanel({ returnId }: AdminReturnDetailPanelProps) {
  const router = useRouter();
  const api = useAuthenticatedApi();
  const { adminUser } = useAdminAuth();
  const canWrite = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.ordersWrite);

  const [detail, setDetail] = useState<AdminReturnRequestDetail | null>(null);
  /** How the order was paid and what is still owed. Null when it could not be read. */
  const [order, setOrder] = useState<ReturnOrder | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  /** The note as edited here; null while the box shows the stored one. */
  const [editedNote, setEditedNote] = useState<string | null>(null);
  const [nextStatus, setNextStatus] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const storedNote = readAdminNote(detail?.adminNote);
  const adminNote = editedNote ?? storedNote;
  const noteChanged = adminNote.trim() !== storedNote;

  /** Resolves to the status read, or null when the return could not be read. An edited note stays in the box. */
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await api<AdminReturnRequestDetail>(`/admin/return-requests/${returnId}`);
      setOrder(await api<ReturnOrder>(`/admin/orders/${response.orderId}`).catch(() => null));
      const enriched = { ...response, items: ensureArray(response.items) as AdminReturnRequestItem[] };
      setDetail(enriched);
      setNextStatus(response.status);
      return response.status;
    } catch (err) {
      setError(getApiErrorMessageWithHint(err));
      setDetail(null);
      return null;
    } finally {
      setLoading(false);
    }
  }, [api, returnId]);

  useEffect(() => { void load(); }, [load]);

  async function handleUpdate() {
    if (!canWrite || !detail) return;
    setSubmitting(true);
    setError(null);
    setSuccessMsg(null);
    try {
      await api(`/admin/return-requests/${returnId}`, {
        method: "PATCH",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify({
          status: nextStatus,
          // The status on screen: the server refuses the change when another admin has moved the return on.
          expectedStatus: detail.status,
          // Only a note edited here: one that is left out stays as it is stored, an empty one clears it.
          adminNote: noteChanged ? adminNote.trim() : undefined,
        }),
      });
      setSuccessMsg("Return request updated successfully.");
      setEditedNote(null);
      await load();
    } catch (err) {
      // Show how the return stands now, then why the change was refused.
      if (err instanceof ApiError && err.status === 409) {
        const status = await load();
        if (status && status !== detail.status) {
          setError("This return was changed meanwhile. This is how it stands now.");
        } else if (status) {
          setError(getApiErrorMessageWithHint(err));
        }
      } else {
        setError(getApiErrorMessageWithHint(err));
      }
    } finally {
      setSubmitting(false);
    }
  }

  // ── Loading ──
  if (loading) return <AdminLoadingBlock label="Loading return request…" />;

  // ── Error (no data) ──
  if (error && !detail) {
    return (
      <div className="flex flex-col items-center gap-4 py-16 text-center">
        <AlertCircle className="h-10 w-10 text-destructive/60" />
        <div>
          <p className="font-semibold text-destructive">Failed to load return request</p>
          <p className="mt-1 text-sm text-muted-foreground">{error}</p>
        </div>
        <button type="button" onClick={() => void load()} className="flex items-center gap-2 rounded-lg border border-border px-4 py-2 text-sm font-medium hover:bg-muted/50">
          <RotateCcw className="h-4 w-4" /> Try again
        </button>
      </div>
    );
  }

  if (!detail) return null;

  const owedPaise = detail.status === "REFUNDED" ? manualRefundOwedPaise(order) : 0;

  return (
    <div className="flex flex-col gap-5">
      {/* ── Back + header ── */}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => router.back()}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground hover:text-foreground transition-colors sm:h-8 sm:w-8"
          aria-label="Back to returns"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="font-mono text-base font-bold text-foreground">{detail.orderNumber}</h1>
            <StatusBadge status={detail.status} />
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">Return request</p>
        </div>
      </div>

      {owedPaise > 0 && (
        <Notice
          tone="danger"
          icon={Banknote}
          title={`You owe the customer ${formatPaise(owedPaise)}`}
          action={
            <Link
              href={`/admin/orders/${detail.orderId}`}
              className="inline-flex min-h-10 items-center gap-1 font-medium text-primary hover:underline"
            >
              Open the order
              <ChevronRight className="h-3.5 w-3.5" aria-hidden />
            </Link>
          }
        >
          <p>
            This order can&apos;t be refunded online. Pay the customer by UPI, bank transfer or cash, then record it on
            the order.
          </p>
        </Notice>
      )}

      {/* ── Status timeline ── */}
      <div className="flex items-center justify-start rounded-xl border border-border/40 bg-card px-4 py-4 shadow-sm overflow-x-auto">
        <StatusTimeline current={detail.status} />
      </div>

      {/* ── Customer & order info ── */}
      <div className="rounded-xl border border-border/40 bg-card shadow-sm">
        <div className="border-b border-border/40 px-4 py-3">
          <h2 className="text-sm font-semibold text-foreground">Request Details</h2>
        </div>
        <div className="grid min-w-0 grid-cols-1 gap-4 p-4 sm:grid-cols-2">
          <InfoRow icon={User} label="Customer">
            {detail.customerName}
          </InfoRow>
          <InfoRow icon={Mail} label="Email">
            <a href={`mailto:${detail.customerEmail}`} className="text-primary hover:underline">
              {detail.customerEmail}
            </a>
          </InfoRow>
          <InfoRow icon={Hash} label="Order">
            <Link href={`/admin/orders/${detail.orderId}`} className="inline-flex items-center gap-1 text-primary hover:underline">
              {detail.orderNumber}
              <ChevronRight className="h-3.5 w-3.5" />
            </Link>
          </InfoRow>
          <InfoRow icon={Calendar} label="Requested On">
            {formatAdminDate(detail.createdAt)}
          </InfoRow>
          <div className="sm:col-span-2">
            <InfoRow icon={FileText} label="Return Reason">
              <span className="leading-relaxed">{detail.reason || "—"}</span>
            </InfoRow>
          </div>
          {readAdminNote(detail.adminNote) && (
            <div className="sm:col-span-2">
              <InfoRow icon={StickyNote} label="Note to the customer">
                <span className="leading-relaxed text-muted-foreground">{readAdminNote(detail.adminNote)}</span>
              </InfoRow>
            </div>
          )}
        </div>
      </div>

      {/* ── Line items ── */}
      <div className="rounded-xl border border-border/40 bg-card shadow-sm overflow-hidden">
        <div className="border-b border-border/40 px-4 py-3">
          <h2 className="text-sm font-semibold text-foreground">
            Items Requested ({detail.items.length})
          </h2>
        </div>
        {detail.items.length === 0 ? (
          <div className="flex h-24 items-center justify-center">
            <p className="text-sm text-muted-foreground">No line items recorded.</p>
          </div>
        ) : (
          <>
            {/* Mobile: cards */}
            <div className="flex flex-col divide-y divide-border/20 lg:hidden">
              {detail.items.map((item, i) => (
                <div key={`${item.orderItemId}-${i}`} className="flex flex-col gap-1.5 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground truncate">
                        {item.productName ?? "Unknown Product"}
                      </p>
                      {item.variantName && (
                        <p className="text-xs text-muted-foreground">{item.variantName}</p>
                      )}
                    </div>
                    <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-semibold">
                      ×{item.quantity}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    {item.sku && <span>SKU: {item.sku}</span>}
                    {item.unitPrice != null && <span>{formatPaise(item.unitPrice)} each</span>}
                    {item.orderedQuantity != null && <span>Ordered: {item.orderedQuantity}</span>}
                  </div>
                  {item.reason && (
                    <p className="text-xs text-muted-foreground italic">&ldquo;{item.reason}&rdquo;</p>
                  )}
                </div>
              ))}
            </div>

            {/* Desktop: table */}
            <table className="hidden w-full text-left text-sm lg:table">
              <thead className="border-b border-border/20 bg-muted/20">
                <tr>
                  <th className="px-4 py-2.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">Product</th>
                  <th className="px-4 py-2.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">SKU</th>
                  <th className="px-4 py-2.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider text-center">Qty Returned</th>
                  <th className="px-4 py-2.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider text-center">Qty Ordered</th>
                  <th className="px-4 py-2.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">Unit Price</th>
                  <th className="px-4 py-2.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">Item Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/20">
                {detail.items.map((item, i) => (
                  <tr key={`${item.orderItemId}-${i}`} className="hover:bg-muted/10">
                    <td className="px-4 py-3">
                      <p className="font-medium text-foreground">{item.productName ?? "Unknown"}</p>
                      {item.variantName && (
                        <p className="text-xs text-muted-foreground">{item.variantName}</p>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-muted-foreground">{item.sku ?? "—"}</td>
                    <td className="px-4 py-3 text-center font-semibold">{item.quantity}</td>
                    <td className="px-4 py-3 text-center text-muted-foreground">{item.orderedQuantity ?? "—"}</td>
                    <td className="px-4 py-3 text-sm">{item.unitPrice != null ? formatPaise(item.unitPrice) : "—"}</td>
                    <td className="px-4 py-3 text-xs text-muted-foreground italic max-w-xs">
                      {item.reason ? `"${item.reason}"` : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>

      {/* ── Update panel (write permission only) ── */}
      {canWrite && (
        <div className="rounded-xl border border-border/40 bg-card shadow-sm">
          <div className="border-b border-border/40 px-4 py-3">
            <h2 className="text-sm font-semibold text-foreground">Update Request</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">Change status or add a note for the customer</p>
          </div>
          <div className="p-4 flex flex-col gap-4">
            {/* Success / error banners */}
            {successMsg && (
              <div className="flex items-center gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-2.5">
                <CheckCircle2 className="h-4 w-4 text-success shrink-0" />
                <p className="text-sm text-success font-medium">
                  {owedPaise > 0 ? "Return saved. The customer still has to be paid by hand." : successMsg}
                </p>
              </div>
            )}
            {error && (
              <div className="flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2.5">
                <AlertCircle className="mt-0.5 h-4 w-4 text-destructive shrink-0" />
                <p className="text-sm text-destructive">{error}</p>
              </div>
            )}

            {/* Status selector as visual pills */}
            <div className="flex flex-col gap-2">
              <span id="return-next-status-label" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">New Status</span>
              <div role="group" aria-labelledby="return-next-status-label" className="flex flex-wrap gap-2">
                {ALL_STATUSES.map((status) => {
                  const meta = STATUS_META[status];
                  if (!meta) return null;
                  // Only the current status and its valid next steps are selectable — the
                  // backend rejects anything else with INVALID_STATUS_TRANSITION (409).
                  const allowed =
                    status === detail.status ||
                    (NEXT_STATUS_OPTIONS[detail.status] ?? []).includes(status);
                  if (!allowed) return null;
                  const Icon = meta.icon;
                  const active = nextStatus === status;
                  return (
                    <button
                      key={status}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setNextStatus(status)}
                      className={cn(
                        "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-all",
                        active
                          ? cn(meta.bg, meta.border, meta.text, "shadow-sm")
                          : "border-border/50 bg-muted/20 text-muted-foreground hover:bg-muted/50",
                      )}
                    >
                      {/* Selected state is not colour-only: the check replaces the status icon. */}
                      {active ? <Check className="h-3 w-3" aria-hidden /> : <Icon className="h-3 w-3" aria-hidden />}
                      {meta.label}
                    </button>
                  );
                })}
              </div>
              {nextStatus === "REFUNDED" && detail.status !== "REFUNDED" && (
                <Notice tone="warning" icon={Banknote}>
                  <p>{returnRefundHint(order)}</p>
                </Notice>
              )}
            </div>

            {/* Note to the customer */}
            <div className="flex flex-col gap-1.5">
              <label htmlFor="return-admin-note" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Note to the customer</label>
              <textarea
                id="return-admin-note"
                value={adminNote}
                onChange={(e) => setEditedNote(e.target.value === storedNote ? null : e.target.value)}
                placeholder="Optional, e.g. why the return was declined"
                aria-describedby="return-admin-note-hint"
                rows={3}
                maxLength={1000}
                className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 transition-colors"
              />
              <div className="flex items-start justify-between gap-3 text-xs text-muted-foreground">
                <p id="return-admin-note-hint">Shown to the customer in the email and on the order page.</p>
                <p className="shrink-0">{adminNote.length}/1000</p>
              </div>
            </div>

            {/* Submit */}
            <Button
              variant={nextStatus === "REJECTED" ? "destructive" : "default"}
              loading={submitting}
              disabled={nextStatus === detail.status && !noteChanged}
              onClick={() => void handleUpdate()}
              className="w-full sm:w-auto sm:min-w-40 px-5"
            >
              {submitting ? "Saving…" : "Save Changes"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
