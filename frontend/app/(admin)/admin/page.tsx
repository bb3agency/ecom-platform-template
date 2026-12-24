"use client";

import { useEffect, useState } from "react";
import {
  defaultDateRange,
  trendPeriodLabel,
} from "@/components/admin/AdminDateRangePicker";
import { AdminPageHeader } from "@/components/admin/AdminPageHeader";
import type { DateRange } from "@/components/admin/AdminDateRangePicker";
import { AdminPermissionGate } from "@/components/auth/AdminPermissionGate";
import { ConsolePage } from "@/components/ui/console";
import {
  AdminActionQueuePanel,
  AdminDashboardKpisPanel,
  AdminSalesChartPanel,
  AdminTopProductsPanel,
  AdminSalesByCategoryPanel,
  AdminRecentOrdersPanel,
  AdminLowStockPanel,
} from "@/components/admin/AdminDashboardPanels";
import { useAdminShell } from "@/contexts/admin-shell-context";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { useFileDownloader } from "@/hooks/use-authenticated-api";
import { buildOrdersExportQuery } from "@/lib/admin-api";
import { saveFile } from "@/lib/authenticated-download";
import { getApiErrorMessage } from "@/lib/error-messages";
import { toast } from "@/lib/toast";

export default function AdminDashboardPage() {
  const [range, setRange] = useState<DateRange>(defaultDateRange());
  const trendLabel = trendPeriodLabel(range.from, range.to);

  // Register export handler for orders CSV
  const { registerExportHandler } = useAdminShell();
  const { adminUser } = useAdminAuth();
  const canExport = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.ordersExport);
  const files = useFileDownloader();

  useEffect(() => {
    if (!canExport) return;
    return registerExportHandler(async () => {
      const filename = `orders-${range.from}-to-${range.to}.csv`;
      try {
        const query = buildOrdersExportQuery({ from: range.from, to: range.to });
        const response = await files.fetch(`/admin/orders/export${query}`, "Export failed.");
        await saveFile(response, { fallback: filename, filename });
      } catch (err) {
        toast.error(getApiErrorMessage(err));
      }
    });
  }, [registerExportHandler, range.from, range.to, files, canExport]);

  return (
    <ConsolePage>
      <AdminPageHeader title="Dashboard" range={range} onRangeChange={setRange} canExport={canExport} />

      <AdminActionQueuePanel />

      <AdminDashboardKpisPanel from={range.from} to={range.to} trendLabel={trendLabel} />

      <div className="grid min-w-0 grid-cols-1 gap-5 sm:gap-6 xl:grid-cols-3">
        <AdminSalesChartPanel from={range.from} to={range.to} className="xl:col-span-2" />
        <AdminPermissionGate permission={ADMIN_PERMISSIONS.ordersRead}>
          <AdminRecentOrdersPanel />
        </AdminPermissionGate>
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-5 sm:gap-6 lg:grid-cols-2 xl:grid-cols-3">
        <AdminTopProductsPanel from={range.from} to={range.to} />
        <AdminPermissionGate permission={ADMIN_PERMISSIONS.analyticsRead}>
          <AdminSalesByCategoryPanel from={range.from} to={range.to} />
        </AdminPermissionGate>
        <AdminPermissionGate permission={ADMIN_PERMISSIONS.inventoryRead}>
          <AdminLowStockPanel className="lg:col-span-2 xl:col-span-1" />
        </AdminPermissionGate>
      </div>
    </ConsolePage>
  );
}
