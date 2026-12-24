"use client";

import { useCallback, useEffect, useState } from "react";
import { FileDown, Loader2, ShoppingCart } from "lucide-react";

import { AdminPagination } from "@/components/admin/AdminPagination";
import { isAllTimeRange, rangeLabel, rangeToISO } from "@/components/admin/AdminDateRangePicker";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import {
  DataTable,
  FilterBar,
  FilterSelect,
  Notice,
  Panel,
  StatusDot,
  type DataColumn,
} from "@/components/ui/console";
import { useAuthenticatedApi, useFileDownloader } from "@/hooks/use-authenticated-api";
import { useAdminDataRefreshEffect } from "@/hooks/use-admin-data-refresh-effect";
import { useAdminList } from "@/hooks/use-admin-list";
import { useListSearchBox } from "@/hooks/use-list-search-box";
import {
  buildAdminQuery,
  buildOrdersExportQuery,
  ORDER_FILTER_STATUSES,
  type AdminOrderListItem,
  type AdminOrderStatusCounts,
  type AdminOrderStatusKey,
  type PaginatedResponse,
} from "@/lib/admin-api";
import {
  formatAdminDateCompact,
  formatPaise,
  orderStatusDisplay,
  sentenceCaseEnum,
  type AdminDotTone,
} from "@/lib/admin-format";
import type { AdminListFilterSpecs, AdminListQuery } from "@/lib/admin-list";
import { saveFile } from "@/lib/authenticated-download";
import { DELIVERY_OFF_ORDER_SHORT, isDeliveryOrder } from "@/lib/delivery-mode";
import { getApiErrorMessage } from "@/lib/error-messages";
import { localDay, localDaysBack } from "@/lib/local-day";
import { isInvoiceEligibleOrderStatus } from "@/lib/order-status-ui";
import { createRequestSequence, runLatest } from "@/lib/request-sequence";
import { toast } from "@/lib/toast";
import { useAdminShell } from "@/contexts/admin-shell-context";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAdminDelivery } from "@/contexts/admin-delivery-context";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { cn } from "@/lib/utils";

const PAGE_SIZE = 20;

/** Tab order follows the merchant's workflow, not the enum order. */
const STATUS_TABS: { value: "" | AdminOrderStatusKey; label: string }[] = [
  { value: "", label: "All" },
  { value: "CONFIRMED", label: "To fulfil" },
  { value: "PROCESSING", label: "Processing" },
  { value: "SHIPPED", label: "Shipped" },
  { value: "OUT_FOR_DELIVERY", label: "Out for delivery" },
  { value: "DELIVERED", label: "Delivered" },
  { value: "PENDING_PAYMENT", label: "Awaiting payment" },
  { value: "PAYMENT_FAILED", label: "Payment failed" },
  { value: "CANCELLED", label: "Cancelled" },
  { value: "REFUNDED", label: "Refunded" },
];

const PAYMENT_FILTERS = ["", "PREPAID", "COD"] as const;
/** "owed" = orders whose refund has not reached the customer (dashboard "Refunds to retry"). */
const REFUND_FILTERS = ["", "owed"] as const;
/** Same values as the API filter: "false" = placed while delivery was off. */
const DELIVERY_FILTERS = ["", "true", "false"] as const;
const SORTS = ["newest", "oldest"] as const;

type OrderListFilters = {
  status: string;
  payment: string;
  refund: string;
  delivery: string;
  sort: string;
  search: string;
};

const ORDER_LIST_FILTERS: AdminListFilterSpecs<OrderListFilters> = {
  status: { defaultValue: "", allowed: ORDER_FILTER_STATUSES },
  payment: { defaultValue: "", allowed: PAYMENT_FILTERS },
  refund: { defaultValue: "", allowed: REFUND_FILTERS },
  delivery: { defaultValue: "", allowed: DELIVERY_FILTERS, param: "deliveryEnabled" },
  sort: { defaultValue: "newest", allowed: SORTS },
  search: { defaultValue: "" },
};

function defaultExportDates() {
  return localDaysBack(30);
}

function paymentDisplay(order: AdminOrderListItem): { label: string; tone: AdminDotTone } {
  if (order.paymentMode === "COD") {
    return order.paymentStatus === "CAPTURED"
      ? { label: "COD · collected", tone: "success" }
      : { label: "Cash on delivery", tone: "neutral" };
  }
  switch (order.paymentStatus) {
    case "CAPTURED":
      // A cancelled order that still holds the customer's money: the refund is
      // either with Razorpay or still owed (open the order to see which).
      return order.status === "CANCELLED"
        ? { label: "Not refunded yet", tone: "warning" }
        : { label: "Paid", tone: "success" };
    case "FAILED":
      return { label: "Failed", tone: "danger" };
    case "REFUNDED":
      return { label: "Refunded", tone: "neutral" };
    case "PARTIALLY_REFUNDED":
      return { label: "Partly refunded", tone: "warning" };
    default:
      return { label: "Pending", tone: "warning" };
  }
}

function deliveryDisplay(order: AdminOrderListItem): { label: string; tone: AdminDotTone } | null {
  if (!isDeliveryOrder(order)) return { label: DELIVERY_OFF_ORDER_SHORT, tone: "neutral" };
  if (order.isLocalDelivery) return { label: "Local delivery", tone: "brand" };
  if (!order.shipmentStatus) return null;
  const s = order.shipmentStatus;
  const tone: AdminDotTone =
    s === "DELIVERED"
      ? "success"
      : ["CANCELLED", "FAILED_DELIVERY", "RTO_INITIATED", "RTO_DELIVERED"].includes(s)
        ? "danger"
        : ["IN_TRANSIT", "OUT_FOR_DELIVERY", "PICKED_UP", "BOOKED"].includes(s)
          ? "info"
          : "neutral";
  return { label: sentenceCaseEnum(s), tone };
}

interface AdminOrdersListProps {
  from?: string;
  to?: string;
  /** Widens the page's date range, which this list and its export both use. */
  onShowAllTime?: () => void;
}

export function AdminOrdersList({ from, to, onShowAllTime }: AdminOrdersListProps = {}) {
  const api = useAuthenticatedApi();
  const { registerExportHandler } = useAdminShell();
  const { deliveryEnabled } = useAdminDelivery();
  const { adminUser } = useAdminAuth();
  const canExport = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.ordersExport);
  const files = useFileDownloader();

  const fromDate = from ?? "";
  const toDate = to ?? "";
  const exportFrom = fromDate || defaultExportDates().from;
  const exportTo = toDate || defaultExportDates().to;
  // Local-day boundaries, same as the dashboard (rangeToISO). UTC midnight split IST
  // days at 5:30 am, so the two screens disagreed about which day an order was on.
  const isoRange = fromDate && toDate ? rangeToISO(fromDate, toDate) : null;
  const fromISO = isoRange?.fromISO;
  const toISO = isoRange?.toISO;

  const fetchPage = useCallback(
    ({ page, filters }: AdminListQuery<OrderListFilters>) =>
      api<PaginatedResponse<AdminOrderListItem>>(
        `/admin/orders${buildAdminQuery({
          page,
          limit: PAGE_SIZE,
          status: filters.status || undefined,
          search: filters.search || undefined,
          paymentMode: filters.payment || undefined,
          refund: filters.refund || undefined,
          deliveryEnabled: filters.delivery || undefined,
          sort: filters.sort,
          from: fromISO,
          to: toISO,
        })}`,
      ),
    [api, fromISO, toISO],
  );
  const { filters, setFilter, setFilters, data, items, loading, error, setPage, reload } = useAdminList<AdminOrderListItem, OrderListFilters>({
    filters: ORDER_LIST_FILTERS,
    fetchPage,
    refreshScopes: ["orders", "dashboard"],
  });
  const { status, search, payment: paymentFilter, refund: refundFilter, delivery: deliveryFilter } = filters;
  // Only useful once the store has orders of both kinds.
  const showDeliveryFilter = !deliveryEnabled || deliveryFilter !== "";

  // Sent after a 400ms pause so typing doesn't refetch (and dim the table) on every keystroke.
  const onSearch = useCallback((next: string) => setFilter("search", next), [setFilter]);
  const { input: searchInput, setInput: setSearchInput } = useListSearchBox(search, onSearch, 400);

  const [counts, setCounts] = useState<AdminOrderStatusCounts | null>(null);
  const [countsSequence] = useState(createRequestSequence);
  const [invoiceBusyId, setInvoiceBusyId] = useState<string | null>(null);

  // Tab counts: one call for every status in the same window as the list.
  const loadCounts = useCallback(async () => {
    if (!fromISO || !toISO) {
      countsSequence.begin(); // Drop an answer that is still on its way for the old range.
      setCounts(null);
      return;
    }
    await runLatest(
      countsSequence,
      () =>
        api<AdminOrderStatusCounts>(
          `/admin/dashboard/order-status-counts${buildAdminQuery({ from: fromISO, to: toISO })}`,
        ),
      {
        success: setCounts,
        error: () => setCounts(null), // Counts are a convenience — the list still works without them.
      },
    );
  }, [api, countsSequence, fromISO, toISO]);

  useEffect(() => {
    void loadCounts();
  }, [loadCounts]);
  useAdminDataRefreshEffect(loadCounts, ["orders", "dashboard"]);

  async function downloadRowInvoice(order: AdminOrderListItem) {
    if (invoiceBusyId) return;
    setInvoiceBusyId(order.id);
    try {
      // Generated on demand by the backend when the PDF does not exist yet.
      const response = await files.fetch(`/admin/orders/${order.id}/invoice.pdf`, "Unable to download invoice.");
      await saveFile(response, { fallback: `${order.orderNumber}-invoice.pdf` });
    } catch (err) {
      toast.error(getApiErrorMessage(err));
    } finally {
      setInvoiceBusyId(null);
    }
  }

  async function exportCsv() {
    if (!canExport) return;
    try {
      const query = buildOrdersExportQuery({
        from: exportFrom,
        to: exportTo,
        status: status || undefined,
        search: search.trim() || undefined,
        paymentMode: paymentFilter || undefined,
        refund: refundFilter || undefined,
        deliveryEnabled: deliveryFilter || undefined,
      });
      const filename = `orders-${exportFrom}-to-${exportTo}.csv`;
      const response = await files.fetch(`/admin/orders/export${query}`, "Export failed.");
      await saveFile(response, { fallback: filename, filename });
    } catch (err) {
      toast.error(getApiErrorMessage(err));
    }
  }

  // Wire the page header's Export button to this list's current filters.
  useEffect(() => {
    if (!canExport) return;
    return registerExportHandler(() => void exportCsv());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registerExportHandler, exportFrom, exportTo, status, search, paymentFilter, refundFilter, deliveryFilter, files, canExport]);

  const otherFilters = Boolean(search || paymentFilter || deliveryFilter || status);
  // Refunds are often owed on orders older than the chosen dates.
  const coversAllTime = !isoRange || (isAllTimeRange(fromDate) && toDate >= localDay());
  const owedInRangeOnly = refundFilter === "owed" && !otherFilters && !coversAllTime;

  const filtersActive = Boolean(search || paymentFilter || refundFilter || deliveryFilter || filters.sort !== "newest");

  const columns: DataColumn<AdminOrderListItem>[] = [
    {
      key: "order",
      header: "Order",
      hideOnMobile: true,
      cell: (o) => (
        <div className="min-w-0">
          <p className="whitespace-nowrap font-medium text-foreground tabular">{o.orderNumber}</p>
          <p className="whitespace-nowrap text-xs text-muted-foreground">{formatAdminDateCompact(o.createdAt)}</p>
        </div>
      ),
    },
    {
      key: "customer",
      header: "Customer",
      hideOnMobile: true,
      cell: (o) => (
        <div className="min-w-0 max-w-56">
          <p className="truncate text-foreground">{o.customerName?.trim() || "Guest"}</p>
          <p className="truncate text-xs text-muted-foreground" title={o.customerEmail}>
            {o.customerEmail}
          </p>
        </div>
      ),
    },
    {
      key: "status",
      header: "Status",
      hideOnMobile: true,
      cell: (o) => {
        const d = orderStatusDisplay(o.status, o);
        return <StatusDot tone={d.tone}>{d.label}</StatusDot>;
      },
    },
    {
      key: "payment",
      header: "Payment",
      hideOnMobile: true,
      cell: (o) => {
        const d = paymentDisplay(o);
        return <StatusDot tone={d.tone}>{d.label}</StatusDot>;
      },
    },
    {
      key: "delivery",
      header: "Delivery",
      hideBelow: "lg",
      hideOnMobile: true,
      cell: (o) => {
        const d = deliveryDisplay(o);
        return d ? <StatusDot tone={d.tone}>{d.label}</StatusDot> : <span className="whitespace-nowrap text-muted-foreground">Not shipped</span>;
      },
    },
    {
      key: "total",
      header: "Total",
      align: "right",
      hideOnMobile: true,
      cell: (o) => <span className="whitespace-nowrap font-medium text-foreground tabular">{formatPaise(o.total)}</span>,
    },
    {
      key: "actions",
      header: <span className="sr-only">Invoice</span>,
      mobileLabel: "Invoice",
      hideOnMobile: true,
      align: "right",
      className: "w-12",
      cell: (o) =>
        isInvoiceEligibleOrderStatus(o.status) ? (
          <button
            type="button"
            className="inline-flex size-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
            title="Download invoice"
            aria-label={`Download invoice for order ${o.orderNumber}`}
            disabled={invoiceBusyId !== null}
            onClick={() => void downloadRowInvoice(o)}
          >
            {invoiceBusyId === o.id ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <FileDown className="size-4" aria-hidden />}
          </button>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
  ];

  return (
    <Panel flush>
      {/* Status tabs with live counts — scroll sideways on phones, never widen the page. */}
      <div role="tablist" aria-label="Order status" className="flex min-w-0 gap-1 overflow-x-auto border-b border-border px-2 scrollbar-hide sm:px-3">
        {STATUS_TABS.map((tab) => {
          const active = status === tab.value;
          const count = counts ? (tab.value ? counts.current.byStatus[tab.value] : counts.current.total) : null;
          return (
            <button
              key={tab.value || "all"}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setFilter("status", tab.value)}
              className={cn(
                "relative flex h-11 shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 text-sm transition-colors",
                active ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.value === "CONFIRMED" && !deliveryEnabled ? "Confirmed" : tab.label}
              {count !== null ? (
                <span
                  className={cn(
                    "rounded-full px-1.5 text-xs tabular",
                    active ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
                    count === 0 && !active ? "opacity-60" : "",
                  )}
                >
                  {count}
                </span>
              ) : null}
              {active ? <span aria-hidden className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-primary" /> : null}
            </button>
          );
        })}
      </div>

      <div className="border-b border-border p-3 sm:px-5">
        <FilterBar
          search={{
            value: searchInput,
            onChange: (v) => {
              setSearchInput(v);
              if (v === "") setFilter("search", "");
            },
            placeholder: "Search orders",
            label: "Search orders by number, customer, phone or AWB",
          }}
          trailing={
            filtersActive ? (
              <Button
                type="button"
                variant="ghost"
                size="lg"
                onClick={() => {
                  setSearchInput("");
                  setFilters({ search: "", payment: "", refund: "", delivery: "", sort: "newest" });
                }}
              >
                Clear
              </Button>
            ) : null
          }
        >
          <FilterSelect
            label="Payment"
            value={paymentFilter}
            onChange={(v) => setFilter("payment", v)}
            options={[
              { value: "", label: "Any payment" },
              { value: "PREPAID", label: "Prepaid" },
              { value: "COD", label: "Cash on delivery" },
            ]}
          />
          <FilterSelect
            label="Refund"
            value={refundFilter}
            onChange={(v) => setFilter("refund", v)}
            options={[
              { value: "", label: "Any refund state" },
              { value: "owed", label: "Refund still owed" },
            ]}
          />
          {showDeliveryFilter ? (
            <FilterSelect
              label="Delivery"
              value={deliveryFilter}
              onChange={(v) => setFilter("delivery", v)}
              options={[
                { value: "", label: "Any delivery" },
                { value: "true", label: "Delivered by this store" },
                { value: "false", label: DELIVERY_OFF_ORDER_SHORT },
              ]}
            />
          ) : null}
          <FilterSelect
            label="Sort"
            value={filters.sort}
            onChange={(v) => setFilter("sort", v)}
            options={[
              { value: "newest", label: "Newest first" },
              { value: "oldest", label: "Oldest first" },
            ]}
          />
        </FilterBar>
      </div>

      {refundFilter === "owed" && !error ? (
        <div className="border-b border-border p-3 sm:px-5">
          <Notice tone="warning" title="Orders whose refund hasn't reached the customer">
            A failed online refund is retried automatically for up to 3 days. Cash on delivery refunds are paid by you: open the order to record them.
          </Notice>
        </div>
      ) : null}

      {error ? (
        <div className="p-4 sm:p-5">
          <Notice
            tone="danger"
            title="Couldn't load orders"
            action={
              <Button type="button" variant="outline" size="lg" onClick={() => void reload()}>
                Try again
              </Button>
            }
          >
            {error}
          </Notice>
        </div>
      ) : (
      <DataTable
            rows={items}
            columns={columns}
            rowKey={(o) => o.id}
            rowHref={(o) => `/admin/orders/${o.id}`}
            loading={loading}
            caption="Orders"
            mobileTitle={(o) => {
              const d = orderStatusDisplay(o.status, o);
              const pay = paymentDisplay(o);
              return (
                <div className="flex min-w-0 items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-foreground">{o.customerName?.trim() || "Guest"}</p>
                    <p className="text-xs text-muted-foreground tabular">
                      {o.orderNumber} · {formatAdminDateCompact(o.createdAt)}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">{pay.label}</p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-0.5">
                    <span className="font-semibold text-foreground tabular">{formatPaise(o.total)}</span>
                    <StatusDot tone={d.tone} className="text-xs">
                      {d.label}
                    </StatusDot>
                  </div>
                </div>
              );
            }}
            empty={
              <EmptyState
                icon={ShoppingCart}
                headline={
                  otherFilters
                    ? "No orders match these filters"
                    : owedInRangeOnly
                      ? `No refunds owed on orders placed ${rangeLabel(fromDate, toDate)}`
                      : refundFilter === "owed"
                        ? "No refunds owed"
                        : "No orders in this period"
                }
                description={
                  otherFilters
                    ? "Try another status tab, clear the search, or widen the date range."
                    : owedInRangeOnly
                      ? "Older orders may still have one."
                      : refundFilter === "owed"
                        ? "Every refund has reached the customer or is with Razorpay."
                        : "Orders appear here as soon as customers check out."
                }
                action={
                  owedInRangeOnly && onShowAllTime ? (
                    <Button type="button" variant="outline" size="lg" onClick={onShowAllTime}>
                      Show all time
                    </Button>
                  ) : undefined
                }
              />
            }
          />
      )}

      {data && data.meta.total > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3 sm:px-5">
          <p className="text-sm text-muted-foreground tabular">
            {Math.min((data.meta.page - 1) * data.meta.limit + 1, data.meta.total)}–
            {Math.min(data.meta.page * data.meta.limit, data.meta.total)} of {data.meta.total.toLocaleString("en-IN")}
          </p>
          <AdminPagination meta={data.meta} onPageChange={setPage} />
        </div>
      ) : null}
    </Panel>
  );
}
