"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AdminPaymentsList, paymentListQuery, type PaymentListFilters } from "@/components/admin/AdminPaymentsList";
import { useAdminDataRefreshEffect } from "@/hooks/use-admin-data-refresh-effect";
import { useAdminDateRange } from "@/hooks/use-admin-date-range";
import { useRequestSequence } from "@/hooks/use-request-sequence";
import {
  CreditCard,
  DollarSign,
  CheckCircle2,
  AlertTriangle,
} from "lucide-react";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import {
  buildAdminQuery,
  coercePaginatedResponse,
  fetchAllPaginatedItems,
  toIndianDateTime,
  type PaginatedResponse,
  type AdminPaymentListItem,
} from "@/lib/admin-api";
import {
  defaultDateRange,
  trendPeriodLabel,
  prevRange,
  rangeToISO,
} from "@/components/admin/AdminDateRangePicker";
import { AdminPageHeader } from "@/components/admin/AdminPageHeader";
import { useAdminShell } from "@/contexts/admin-shell-context";
import { CSV_BYTE_ORDER_MARK, csvCell } from "@/lib/csv";
import { getApiErrorMessage } from "@/lib/error-messages";
import { toast } from "@/lib/toast";

// ---------- trend calc ----------

interface TrendInfo {
  value: string;
  up: boolean;
}

function calcTrend(current: number, previous: number): TrendInfo | null {
  if (!previous) return null;
  const pct = ((current - previous) / previous) * 100;
  const rounded = Math.round(Math.abs(pct) * 10) / 10;
  return { value: `${pct >= 0 ? "+" : "-"}${rounded}%`, up: pct >= 0 };
}

// ---------- KPI card ----------

function KpiCard({
  label,
  value,
  icon,
  iconBg,
  loading,
  trend,
  trendUp,
  trendLabel,
  note,
}: {
  label: string;
  value: string;
  icon: React.ReactNode;
  iconBg: string;
  loading: boolean;
  trend?: string;
  trendUp?: boolean;
  trendLabel?: string;
  note?: string;
}) {
  return (
    <div className="flex flex-col justify-center rounded-xl border border-border/40 bg-card p-4 sm:p-5 shadow-sm min-w-0">
      <div className="flex flex-wrap items-center gap-3 sm:gap-4">
        <div
          className={`flex h-10 w-10 sm:h-12 sm:w-12 shrink-0 items-center justify-center rounded-xl ${iconBg}`}
        >
          {icon}
        </div>
        <div className="flex flex-col gap-0.5 sm:gap-1 min-w-0">
          <p className="text-xs sm:text-xs font-medium text-muted-foreground break-words">{label}</p>
          {loading ? (
            <div className="h-6 sm:h-7 w-16 sm:w-24 animate-pulse rounded bg-muted" />
          ) : (
            <p className="font-heading text-lg sm:text-2xl font-bold tracking-tight text-foreground break-words">
              {value}
            </p>
          )}
        </div>
      </div>
      {!loading && trend !== undefined ? (
        <div className="mt-3 sm:mt-4 flex flex-wrap items-center gap-1 sm:gap-1.5 text-xs sm:text-[11px] font-medium">
          {trendUp ? (
            <svg
              className="h-3 w-3 text-success"
              viewBox="0 0 20 20"
              fill="currentColor"
            >
              <path
                fillRule="evenodd"
                d="M5.293 9.707a1 1 0 010-1.414l4-4a1 1 0 011.414 0l4 4a1 1 0 01-1.414 1.414L11 7.414V15a1 1 0 11-2 0V7.414L6.707 9.707a1 1 0 01-1.414 0z"
                clipRule="evenodd"
              />
            </svg>
          ) : (
            <svg
              className="h-3 w-3 text-destructive"
              viewBox="0 0 20 20"
              fill="currentColor"
            >
              <path
                fillRule="evenodd"
                d="M14.707 10.293a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 111.414-1.414L9 12.586V5a1 1 0 012 0v7.586l2.293-2.293a1 1 0 011.414 0z"
                clipRule="evenodd"
              />
            </svg>
          )}
          <span className={trendUp ? "text-success" : "text-destructive"}>
            {trend}
          </span>
          <span className="text-muted-foreground">
            {trendLabel ?? "vs prev period"}
          </span>
        </div>
      ) : null}
      {!loading && note ? (
        <p className="mt-2 text-xs text-muted-foreground">{note}</p>
      ) : null}
    </div>
  );
}

// ---------- KPI data component ----------

interface PaymentCounts {
  total: number;
  captured: number;
  failed: number;
  /** Net of refunds. */
  capturedAmountPaise: number;
  /** The row limit was reached, so the amount covers only part of the payments. */
  amountIncomplete: boolean;
}

interface AdminPaymentsKpisProps {
  from: string;
  to: string;
  trendLabel: string;
}

function AdminPaymentsKpis({ from, to, trendLabel }: AdminPaymentsKpisProps) {
  const api = useAuthenticatedApi();
  const [counts, setCounts] = useState<PaymentCounts | null>(null);
  const [prevCounts, setPrevCounts] = useState<PaymentCounts | null>(null);
  const [loading, setLoading] = useState(true);

  /** Payments whose money was received and not fully returned; the amount is net of refunds. */
  const loadCaptured = useCallback(
    async (fromISO: string, toISO: string) => {
      const parts = await Promise.all(
        ["CAPTURED", "PARTIALLY_REFUNDED"].map(async (status) => {
          let total = 0;
          const items = await fetchAllPaginatedItems<AdminPaymentListItem>(
            async (page, limit) => {
              const response = await api<PaginatedResponse<AdminPaymentListItem>>(
                `/admin/payments${buildAdminQuery({ page, limit, status, from: fromISO, to: toISO })}`,
              );
              total = coercePaginatedResponse(response).meta.total;
              return response;
            },
          );
          return {
            total,
            added: items.length,
            paise: items.reduce((sum, item) => sum + item.amount - item.refundedAmountPaise, 0),
          };
        }),
      );
      return {
        captured: parts.reduce((sum, part) => sum + part.total, 0),
        capturedAmountPaise: parts.reduce((sum, part) => sum + part.paise, 0),
        amountIncomplete: parts.some((part) => part.added < part.total),
      };
    },
    [api],
  );

  const requests = useRequestSequence();
  const load = useCallback(async () => {
    const ticket = requests.begin();
    setLoading(true);
    try {
      const { fromISO, toISO } = rangeToISO(from, to);
      const prev = prevRange(from, to);

      const [
        allRes,
        failedRes,
        prevAllRes,
        prevFailedRes,
        captured,
        prevCaptured,
      ] = await Promise.all([
        api<PaginatedResponse<AdminPaymentListItem>>(
          `/admin/payments${buildAdminQuery({
            page: 1,
            limit: 1,
            from: fromISO,
            to: toISO,
          })}`,
        ),
        api<PaginatedResponse<AdminPaymentListItem>>(
          `/admin/payments${buildAdminQuery({
            page: 1,
            limit: 1,
            status: "FAILED",
            from: fromISO,
            to: toISO,
          })}`,
        ),
        api<PaginatedResponse<AdminPaymentListItem>>(
          `/admin/payments${buildAdminQuery({
            page: 1,
            limit: 1,
            from: prev.from,
            to: prev.to,
          })}`,
        ),
        api<PaginatedResponse<AdminPaymentListItem>>(
          `/admin/payments${buildAdminQuery({
            page: 1,
            limit: 1,
            status: "FAILED",
            from: prev.from,
            to: prev.to,
          })}`,
        ),
        loadCaptured(fromISO, toISO),
        loadCaptured(prev.from, prev.to),
      ]);

      const cur: PaymentCounts = {
        total: coercePaginatedResponse(allRes).meta.total,
        failed: coercePaginatedResponse(failedRes).meta.total,
        ...captured,
      };
      const prv: PaymentCounts = {
        total: coercePaginatedResponse(prevAllRes).meta.total,
        failed: coercePaginatedResponse(prevFailedRes).meta.total,
        ...prevCaptured,
      };

      if (!requests.isLatest(ticket)) return;
      setCounts(cur);
      setPrevCounts(prv);
    } catch {
      // Non-fatal — the list below still loads independently. No numbers rather than
      // those of the range chosen before.
      if (!requests.isLatest(ticket)) return;
      setCounts(null);
      setPrevCounts(null);
    } finally {
      if (requests.isLatest(ticket)) setLoading(false);
    }
  }, [api, from, to, loadCaptured, requests]);

  useEffect(() => {
    void load();
  }, [load]);

  useAdminDataRefreshEffect(load, ["payments", "dashboard", "orders"]);

  const fmt = (n: number | undefined) =>
    n !== undefined ? n.toLocaleString("en-IN") : "—";

  const trend = (key: "total" | "captured" | "failed") =>
    counts && prevCounts
      ? calcTrend(counts[key], prevCounts[key])?.value
      : undefined;

  const trendUp = (key: "total" | "captured" | "failed") =>
    counts && prevCounts
      ? calcTrend(counts[key], prevCounts[key])?.up
      : undefined;

  // Two partial sums cannot be compared.
  const amountTrend =
    counts && prevCounts && !counts.amountIncomplete && !prevCounts.amountIncomplete
      ? calcTrend(counts.capturedAmountPaise, prevCounts.capturedAmountPaise)
      : null;

  return (
    <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
      <KpiCard
        label="Total Transactions"
        value={fmt(counts?.total)}
        icon={<CreditCard className="h-5 w-5 text-success" />}
        iconBg="bg-success/10"
        loading={loading}
        trend={trend("total")}
        trendUp={trendUp("total")}
        trendLabel={trendLabel}
      />
      <KpiCard
        label="Captured Amount"
        value={
          counts
            ? `₹${(counts.capturedAmountPaise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
            : "—"
        }
        icon={<DollarSign className="h-5 w-5 text-info" />}
        iconBg="bg-info-soft"
        loading={loading}
        trend={amountTrend?.value}
        trendUp={amountTrend?.up}
        note={
          counts?.amountIncomplete
            ? "Too many payments to add up all of them. Choose a shorter date range for the full amount."
            : "After refunds"
        }
        trendLabel={trendLabel}
      />
      <KpiCard
        label="Successful Payments"
        value={fmt(counts?.captured)}
        icon={<CheckCircle2 className="h-5 w-5 text-info" />}
        iconBg="bg-info-soft"
        loading={loading}
        trend={trend("captured")}
        trendUp={trendUp("captured")}
        trendLabel={trendLabel}
      />
      <KpiCard
        label="Failed Payments"
        value={fmt(counts?.failed)}
        icon={<AlertTriangle className="h-5 w-5 text-destructive" />}
        iconBg="bg-destructive/10"
        loading={loading}
        trend={trend("failed")}
        trendUp={trendUp("failed")}
        trendLabel={trendLabel}
      />
    </div>
  );
}

// ---------- Page ----------

export default function AdminPaymentsPage() {
  const [range, setRange] = useAdminDateRange(defaultDateRange);
  const trendLabel = trendPeriodLabel(range.from, range.to);
  const { registerExportHandler } = useAdminShell();
  const [exporting, setExporting] = useState(false);
  /** What the list below is showing. */
  const listFiltersRef = useRef<PaymentListFilters | null>(null);
  const onFiltersChange = useCallback((filters: PaymentListFilters) => {
    listFiltersRef.current = filters;
  }, []);

  const api = useAuthenticatedApi();

  const handleExport = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const filters = listFiltersRef.current;
      if (!filters) return;
      let total = 0;
      const items = await fetchAllPaginatedItems<AdminPaymentListItem>(
        async (page, limit) => {
          const response = await api<PaginatedResponse<AdminPaymentListItem>>(
            `/admin/payments${paymentListQuery(filters, page, limit)}`,
          );
          total = coercePaginatedResponse(response).meta.total;
          return response;
        },
      );
      if (items.length < total) {
        toast.warning(
          `The file holds only ${items.length.toLocaleString("en-IN")} of ${total.toLocaleString("en-IN")} payments. Choose a shorter date range to get the rest.`,
        );
      }

      const header =
        "id,orderNumber,customerName,method,status,amount,date";
      const rows = items.map((p) =>
        [
          p.id,
          p.orderNumber,
          p.customerName,
          p.method ?? "",
          p.status,
          (p.amount / 100).toFixed(2),
          toIndianDateTime(p.capturedAt ?? p.createdAt),
        ]
          .map(csvCell)
          .join(","),
      );
      const csv = [header, ...rows].join("\n");
      const blob = new Blob([CSV_BYTE_ORDER_MARK + csv], { type: "text/csv" });
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = `payments-${filters.from || "start"}-to-${filters.to || "today"}.csv`;
      anchor.click();
      URL.revokeObjectURL(objectUrl);
    } catch (err) {
      toast.error(getApiErrorMessage(err));
    } finally {
      setExporting(false);
    }
  }, [exporting, api]);

  useEffect(() => {
    return registerExportHandler(() => void handleExport());
  }, [registerExportHandler, handleExport]);

  return (
    <div className="flex flex-col gap-6">
      <AdminPageHeader
        title="Payments"
        range={range}
        onRangeChange={setRange}
        canExport
      />

      <AdminPaymentsKpis
        from={range.from}
        to={range.to}
        trendLabel={trendLabel}
      />

      <div className="flex flex-col gap-6 lg:flex-row">
        <div className="min-w-0 flex-1">
          <AdminPaymentsList from={range.from} to={range.to} onFiltersChange={onFiltersChange} />
        </div>
      </div>
    </div>
  );
}
