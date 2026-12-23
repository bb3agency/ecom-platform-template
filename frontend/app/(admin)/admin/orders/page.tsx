"use client";

import Link from "next/link";
import { KanbanSquare } from "lucide-react";

import { AdminOrdersList } from "@/components/admin/AdminOrdersList";
import { AdminPageHeader } from "@/components/admin/AdminPageHeader";
import { allTimeRange, defaultDateRange } from "@/components/admin/AdminDateRangePicker";
import { buttonVariants } from "@/components/ui/button";
import { ConsolePage } from "@/components/ui/console";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAdminDateRange } from "@/hooks/use-admin-date-range";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";

export default function AdminOrdersPage() {
  const { adminUser } = useAdminAuth();
  // `?range=all` (from dashboard "needs attention" links) opens the full history so
  // the list matches the all-time count that was clicked.
  const [range, setRange] = useAdminDateRange(defaultDateRange);

  return (
    <ConsolePage>
      <AdminPageHeader
        title="Orders"
        range={range}
        onRangeChange={setRange}
        canExport={hasAdminPermission(adminUser, ADMIN_PERMISSIONS.ordersExport)}
        actions={
          <Link href="/admin/orders/board" className={buttonVariants({ variant: "outline", size: "lg" })}>
            <KanbanSquare aria-hidden />
            <span className="sr-only sm:not-sr-only">Board</span>
          </Link>
        }
      />
      <AdminOrdersList from={range.from} to={range.to} onShowAllTime={() => setRange(allTimeRange())} />
    </ConsolePage>
  );
}
