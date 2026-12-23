"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { AdminPageHeader } from "@/components/admin/AdminPageHeader";
import { AdminSection } from "@/components/admin/AdminSection";
import { AdminPermissionGate } from "@/components/auth/AdminPermissionGate";
import {
  AdminDashboardKpisPanel,
  AdminSalesChartPanel,
  AdminTopProductsPanel,
} from "@/components/admin/AdminDashboardPanels";
import {
  defaultDateRange,
  rangeToISO,
  trendPeriodLabel,
  type DateRange,
} from "@/components/admin/AdminDateRangePicker";
import { useAdminDataRefreshEffect } from "@/hooks/use-admin-data-refresh-effect";
import { ADMIN_DASHBOARD_REFRESH_SCOPES } from "@/lib/admin-data-refresh";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAdminDelivery } from "@/contexts/admin-delivery-context";
import { hasAdminPermission, ADMIN_PERMISSIONS } from "@/lib/permissions";
import type {
  AdminAnalyticsCategoryBreakdown,
  AdminAnalyticsFunnel,
  AdminAnalyticsRevenue,
  AdminInventoryAlertItem,
  AdminNotificationDeliveryStats,
  AdminSalesChartPoint,
  AdminShippingProviderStats,
} from "@/lib/admin-api";
import {
  buildAdminQuery,
  ensureArray,
  getPaginatedItems,
  toIsoDateRange,
} from "@/lib/admin-api";
import { formatAdminDate, formatPaise } from "@/lib/admin-format";
import { shippingProviderLabel } from "@/lib/shipping-provider-labels";
import { saveFile } from "@/lib/authenticated-download";
import { getApiErrorMessage } from "@/lib/error-messages";
import { useAuthenticatedApi, useFileDownloader } from "@/hooks/use-authenticated-api";
import { useRequestSequence } from "@/hooks/use-request-sequence";
import { useAdminShell } from "@/contexts/admin-shell-context";
import { CssVarBox } from "@/components/ui/CssVarBox";

export function AdminAnalyticsPageContent() {
  const [range, setRange] = useState<DateRange>(defaultDateRange);
  const trendLabel = trendPeriodLabel(range.from, range.to);
  const files = useFileDownloader();
  const { adminUser } = useAdminAuth();
  const { showShipments } = useAdminDelivery();
  const canExport = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.analyticsExport);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const { registerExportHandler } = useAdminShell();

  const handleExport = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      const { fromISO, toISO } = rangeToISO(range.from, range.to);
      const filename = `analytics-revenue-${range.from}-to-${range.to}.csv`;
      const response = await files.fetch(
        `/admin/analytics/revenue/export${buildAdminQuery({ from: fromISO, to: toISO })}`,
        "Export failed.",
      );
      await saveFile(response, { fallback: filename, filename });
    } catch (err: unknown) {
      setExportError(getApiErrorMessage(err));
    } finally {
      setExporting(false);
    }
  }, [exporting, range.from, range.to, files]);

  useEffect(() => {
    if (!canExport) return;
    return registerExportHandler(() => void handleExport());
  }, [registerExportHandler, handleExport, canExport]);

  return (
    <div className="flex flex-col gap-6">
      <AdminPageHeader
        title="Analytics"
        description="Revenue, funnel, category performance, inventory alerts, and notification delivery."
        range={range}
        onRangeChange={setRange}
        canExport={canExport}
      />
      {exportError && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-2 text-sm text-destructive">
          <span className="min-w-0 flex-1 break-words">
            <span className="font-medium">Export failed:</span> {exportError}
          </span>
          <button
            type="button"
            onClick={() => setExportError(null)}
            className="ml-auto flex size-9 shrink-0 items-center justify-center rounded-md text-xs text-destructive/70 hover:text-destructive"
            aria-label="Dismiss export error"
          >
            ✕
          </button>
        </div>
      )}
      <AdminPermissionGate permission={ADMIN_PERMISSIONS.dashboardRead}>
        <AdminDashboardKpisPanel
          from={range.from}
          to={range.to}
          trendLabel={trendLabel}
        />
      </AdminPermissionGate>
      <AdminRevenueAnalyticsPanel from={range.from} to={range.to} />
      <AdminFunnelPanel from={range.from} to={range.to} />
      <AdminCategoryBreakdownPanel from={range.from} to={range.to} />
      <AdminInventoryAlertsPanel />
      {showShipments ? <AdminShippingProviderStatsPanel from={range.from} to={range.to} /> : null}
      <AdminNotificationStatsPanel from={range.from} to={range.to} />
      <AdminPermissionGate permission={ADMIN_PERMISSIONS.dashboardRead}>
        <AdminSalesChartPanel from={range.from} to={range.to} />
        <AdminTopProductsPanel from={range.from} to={range.to} />
      </AdminPermissionGate>
    </div>
  );
}

function AdminRevenueAnalyticsPanel({
  from,
  to,
}: {
  from: string;
  to: string;
}) {
  const api = useAuthenticatedApi();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<AdminAnalyticsRevenue | null>(null);

  const requests = useRequestSequence();
  const load = useCallback(async () => {
    const ticket = requests.begin();
    setLoading(true);
    setError(null);
    try {
      const response = await api<AdminAnalyticsRevenue>(
        `/admin/analytics/revenue${buildAdminQuery({
          granularity: "day",
          from: toIsoDateRange(from),
          to: toIsoDateRange(to, true),
        })}`,
      );
      if (requests.isLatest(ticket)) setData(response);
    } catch (err) {
      if (requests.isLatest(ticket)) setError(getApiErrorMessage(err));
    } finally {
      if (requests.isLatest(ticket)) setLoading(false);
    }
  }, [api, from, to, requests]);

  useEffect(() => {
    void load();
  }, [load]);

  useAdminDataRefreshEffect(load, ADMIN_DASHBOARD_REFRESH_SCOPES);

  const points = ensureArray<AdminSalesChartPoint>(data?.points);

  return (
    <AdminSection
      title="Revenue analytics"
      description={data ? `Granularity: ${data.granularity}` : undefined}
      loading={loading}
      error={error}
      empty={!loading && !error && points.length === 0}
      emptyMessage="No revenue data."
    >
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-border bg-muted/50 text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Bucket</th>
              <th className="px-3 py-2 font-medium">Orders</th>
              <th className="px-3 py-2 font-medium">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {points.map((point) => (
              <tr
                key={point.bucket}
                className="border-b border-border last:border-0"
              >
                <td className="px-3 py-2 text-xs">{point.bucket}</td>
                <td className="px-3 py-2">{point.ordersCount}</td>
                <td className="px-3 py-2">{formatPaise(point.revenuePaise)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </AdminSection>
  );
}

const FUNNEL_STEP_LABELS: Record<string, string> = {
  PRODUCT_VIEW: "Viewed a Product",
  ADD_TO_CART: "Added to Cart",
  CHECKOUT_STARTED: "Started Checkout",
  PAYMENT_INITIATED: "Began Payment",
  PURCHASE: "Completed Purchase",
};

// Status accents only (design system): sky → violet → primary → amber → emerald.
const FUNNEL_STEP_COLORS: Record<string, string> = {
  PRODUCT_VIEW: "bg-info",
  ADD_TO_CART: "bg-info",
  CHECKOUT_STARTED: "bg-primary",
  PAYMENT_INITIATED: "bg-warning",
  PURCHASE: "bg-success",
};

function AdminFunnelPanel({ from, to }: { from: string; to: string }) {
  const api = useAuthenticatedApi();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<AdminAnalyticsFunnel | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api<AdminAnalyticsFunnel>(
      `/admin/analytics/funnel${buildAdminQuery({
        from: toIsoDateRange(from),
        to: toIsoDateRange(to, true),
      })}`,
    )
      .then((response) => {
        if (cancelled) return;
        setData(response);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(getApiErrorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, from, to]);

  const steps = ensureArray<AdminAnalyticsFunnel["steps"][number]>(data?.steps);
  const topCount = steps[0]?.count ?? 0;

  return (
    <AdminSection
      title="Conversion funnel"
      description="How many visitors turn into buyers at each stage"
      loading={loading}
      error={error}
      empty={!loading && !error && steps.every((s) => s.count === 0)}
      emptyMessage="No funnel data yet. Tracking events will appear here once customers browse your store."
    >
      <div className="space-y-1">
        {steps.map((step, idx) => {
          const label = FUNNEL_STEP_LABELS[step.eventType] ?? step.eventType;
          const barColor = FUNNEL_STEP_COLORS[step.eventType] ?? "bg-primary";
          const barWidth = topCount > 0 ? (step.count / topCount) * 100 : 0;
          const prevCount = idx > 0 ? steps[idx - 1]?.count : undefined;
          const dropOff =
            typeof prevCount === "number" && prevCount > 0
              ? prevCount - step.count
              : null;
          const dropOffPct =
            typeof prevCount === "number" && prevCount > 0
              ? Math.round(((prevCount - step.count) / prevCount) * 100)
              : null;

          return (
            <div key={step.eventType}>
              {/* Drop-off indicator between steps */}
              {idx > 0 && dropOff !== null && dropOff > 0 && (
                <div className="flex items-center gap-2 py-1 pl-3">
                  <div className="h-4 w-px bg-border" />
                  <span className="text-xs text-muted-foreground">
                    ↓ {dropOff.toLocaleString()} left ({dropOffPct}% dropped off)
                  </span>
                </div>
              )}
              {idx > 0 && (dropOff === null || dropOff === 0) && (
                <div className="py-1 pl-3">
                  <div className="h-4 w-px bg-border" />
                </div>
              )}

              {/* Step card */}
              <div className="rounded-2xl border border-border bg-card p-4 transition-shadow hover:shadow-sm">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
                      {idx + 1}
                    </span>
                    <span className="truncate text-sm font-medium text-foreground">{label}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-3 text-right">
                    <span className="font-heading text-lg font-semibold tracking-tight text-foreground tabular-nums">
                      {step.count.toLocaleString()}
                    </span>
                    {idx > 0 && (
                      <Badge
                        variant={
                          step.conversionRatePercent >= 50
                            ? "success"
                            : step.conversionRatePercent >= 20
                              ? "warning"
                              : "destructive"
                        }
                      >
                        {step.conversionRatePercent}% of views
                      </Badge>
                    )}
                    {idx === 0 && <Badge variant="info">Top of funnel</Badge>}
                  </div>
                </div>
                {/* Progress bar */}
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <CssVarBox
                    className={`var-width h-2 rounded-full transition-all duration-500 ${barColor}`}
                    vars={{ "--var-width": `${Math.max(barWidth, barWidth > 0 ? 2 : 0)}%` }}
                  />
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Summary row */}
      {steps.length > 0 && topCount > 0 && (
        <div className="mt-4 flex flex-wrap gap-4 rounded-2xl border border-border bg-muted/30 p-4">
          <div className="text-center">
            <p className="text-xs text-muted-foreground">Overall conversion</p>
            <p className="font-heading text-xl font-semibold tracking-tight text-foreground">
              {steps[steps.length - 1]?.conversionRatePercent ?? 0}%
            </p>
            <p className="text-xs text-muted-foreground">views → purchases</p>
          </div>
          <div className="h-10 w-px self-center bg-border" />
          <div className="text-center">
            <p className="text-xs text-muted-foreground">Shoppers who bought</p>
            <p className="font-heading text-xl font-semibold tracking-tight text-success">
              {(steps.find((s) => s.eventType === "PURCHASE")?.count ?? 0).toLocaleString()}
            </p>
          </div>
          <div className="h-10 w-px self-center bg-border" />
          <div className="text-center">
            <p className="text-xs text-muted-foreground">Cart add rate</p>
            <p className="font-heading text-xl font-semibold tracking-tight text-foreground">
              {steps.find((s) => s.eventType === "ADD_TO_CART")?.conversionRatePercent ?? 0}%
            </p>
            <p className="text-xs text-muted-foreground">of product views</p>
          </div>
        </div>
      )}
    </AdminSection>
  );
}

function AdminCategoryBreakdownPanel({
  from,
  to,
}: {
  from: string;
  to: string;
}) {
  const api = useAuthenticatedApi();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<AdminAnalyticsCategoryBreakdown | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    void api<AdminAnalyticsCategoryBreakdown>(
      `/admin/analytics/category-breakdown${buildAdminQuery({
        from: toIsoDateRange(from),
        to: toIsoDateRange(to, true),
      })}`,
    )
      .then((response) => {
        if (cancelled) return;
        setData(response);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(getApiErrorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, from, to]);

  const items = ensureArray<AdminAnalyticsCategoryBreakdown["items"][number]>(
    data?.items,
  );

  return (
    <AdminSection
      title="Category breakdown"
      loading={loading}
      error={error}
      empty={!loading && !error && items.length === 0}
      emptyMessage="No category data."
    >
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-border bg-muted/50 text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Category</th>
              <th className="px-3 py-2 font-medium">Revenue</th>
              <th className="px-3 py-2 font-medium">Share</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr
                key={item.categoryId}
                className="border-b border-border last:border-0"
              >
                <td className="px-3 py-2">{item.categoryName}</td>
                <td className="px-3 py-2">{formatPaise(item.revenuePaise)}</td>
                <td className="px-3 py-2">{item.sharePercent}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </AdminSection>
  );
}

function AdminInventoryAlertsPanel() {
  const api = useAuthenticatedApi();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<AdminInventoryAlertItem[]>([]);

  useEffect(() => {
    let cancelled = false;
    void api<{ items: AdminInventoryAlertItem[] }>(
      "/admin/analytics/inventory-alerts",
    )
      .then((response) => {
        if (!cancelled) setItems(getPaginatedItems(response));
      })
      .catch((err) => {
        if (!cancelled) setError(getApiErrorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  return (
    <AdminSection
      title="Inventory alerts"
      description="Variants currently at or below low-stock threshold."
      loading={loading}
      error={error}
      empty={!loading && !error && items.length === 0}
      emptyMessage="No low-stock alerts."
    >
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-border bg-muted/50 text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Product</th>
              <th className="px-3 py-2 font-medium">SKU</th>
              <th className="px-3 py-2 font-medium">Qty</th>
              <th className="px-3 py-2 font-medium">Threshold</th>
              <th className="px-3 py-2 font-medium">Alerted</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr
                key={item.variantId}
                className="border-b border-border last:border-0"
              >
                <td className="px-3 py-2">
                  <p className="font-medium">{item.productName}</p>
                  <p className="text-xs text-muted-foreground">
                    {item.variantName}
                  </p>
                </td>
                <td className="px-3 py-2 font-mono text-xs">{item.sku}</td>
                <td className="px-3 py-2">{item.quantity}</td>
                <td className="px-3 py-2">{item.lowStockThreshold}</td>
                <td className="px-3 py-2 text-xs text-muted-foreground">
                  {formatAdminDate(item.occurredAt)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </AdminSection>
  );
}

function AdminShippingProviderStatsPanel({
  from,
  to,
}: {
  from: string;
  to: string;
}) {
  const api = useAuthenticatedApi();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<AdminShippingProviderStats | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api<AdminShippingProviderStats>(
      `/admin/analytics/shipping-providers${buildAdminQuery({
        from: toIsoDateRange(from),
        to: toIsoDateRange(to, true),
      })}`,
    )
      .then((response) => {
        if (cancelled) return;
        setData(response);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(getApiErrorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, from, to]);

  const providers = ensureArray<AdminShippingProviderStats["providers"][number]>(
    data?.providers,
  );

  return (
    <AdminSection
      title="Shipping provider breakdown"
      description={
        data
          ? `${data.totalShipments} total shipment${data.totalShipments !== 1 ? "s" : ""} in range`
          : undefined
      }
      loading={loading}
      error={error}
      empty={!loading && !error && providers.length === 0}
      emptyMessage="No shipments in this period."
    >
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-border bg-muted/50 text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Provider</th>
              <th className="px-3 py-2 font-medium">Shipments</th>
              <th className="px-3 py-2 font-medium">Share</th>
              <th className="px-3 py-2 font-medium">Delivered</th>
              <th className="px-3 py-2 font-medium">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {providers.map((row) => {
              const label = shippingProviderLabel(row.provider);
              const deliveryRate =
                row.shipmentsCount > 0
                  ? Math.round((row.deliveredCount / row.shipmentsCount) * 100)
                  : 0;
              return (
                <tr
                  key={row.provider}
                  className="border-b border-border last:border-0"
                >
                  <td className="px-3 py-2 font-medium">{label}</td>
                  <td className="px-3 py-2">{row.shipmentsCount}</td>
                  <td className="px-3 py-2">{row.sharePercent}%</td>
                  <td className="px-3 py-2">
                    {row.deliveredCount}{" "}
                    <span className="text-xs text-muted-foreground">
                      ({deliveryRate}%)
                    </span>
                  </td>
                  <td className="px-3 py-2">{formatPaise(row.revenuePaise)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </AdminSection>
  );
}

function AdminNotificationStatsPanel({
  from,
  to,
}: {
  from: string;
  to: string;
}) {
  const api = useAuthenticatedApi();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<AdminNotificationDeliveryStats | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api<AdminNotificationDeliveryStats>(
      `/admin/analytics/notifications${buildAdminQuery({
        from: toIsoDateRange(from),
        to: toIsoDateRange(to, true),
      })}`,
    )
      .then((response) => {
        if (cancelled) return;
        setData(response);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(getApiErrorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, from, to]);

  const channels = ensureArray<
    AdminNotificationDeliveryStats["channels"][number]
  >(data?.channels);

  return (
    <AdminSection
      title="Notification delivery"
      loading={loading}
      error={error}
      empty={!loading && !error && channels.length === 0}
      emptyMessage="No notification stats."
    >
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-border bg-muted/50 text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Channel</th>
              <th className="px-3 py-2 font-medium">Total</th>
              <th className="px-3 py-2 font-medium">Sent</th>
              <th className="px-3 py-2 font-medium">Failed</th>
              <th className="px-3 py-2 font-medium">Delivery %</th>
            </tr>
          </thead>
          <tbody>
            {channels.map((channel) => (
              <tr
                key={channel.channel}
                className="border-b border-border last:border-0"
              >
                <td className="px-3 py-2">{channel.channel}</td>
                <td className="px-3 py-2">{channel.total}</td>
                <td className="px-3 py-2">{channel.sent}</td>
                <td className="px-3 py-2">{channel.failed}</td>
                <td className="px-3 py-2">{channel.deliveryRatePercent}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </AdminSection>
  );
}
