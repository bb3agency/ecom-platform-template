"use client";

import { AdminCustomersList } from "@/components/admin/AdminCustomersList";
import { AdminPageHeader } from "@/components/admin/AdminPageHeader";
import { allTimeRange } from "@/components/admin/AdminDateRangePicker";
import { useAdminDateRange } from "@/hooks/use-admin-date-range";

export default function AdminCustomersPage() {
  const [range, setRange] = useAdminDateRange(allTimeRange);

  return (
    <div className="flex flex-col gap-6">
      <AdminPageHeader
        title="Customers"
        range={range}
        onRangeChange={setRange}
      />
      <AdminCustomersList from={range.from} to={range.to} />
    </div>
  );
}
