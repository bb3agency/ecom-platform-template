"use client";

import { useState } from "react";
import { AdminShipmentsList } from "@/components/admin/AdminShipmentsList";
import { AdminDeliveryOffNotice } from "@/components/admin/AdminDeliveryOffNotice";
import { AdminPageHeader } from "@/components/admin/AdminPageHeader";
import {
  defaultDateRange,
  type DateRange,
} from "@/components/admin/AdminDateRangePicker";

export default function AdminShipmentsPage() {
  const [range, setRange] = useState<DateRange>(defaultDateRange);

  return (
    <div className="flex flex-col gap-6">
      <AdminPageHeader
        title="Shipments"
        range={range}
        onRangeChange={setRange}
      />
      <AdminDeliveryOffNotice title="Delivery is switched off for new orders">
        Orders placed before the switch still ship from here as usual. New orders are not delivered
        by this store, so they never appear in this list.
      </AdminDeliveryOffNotice>
      <AdminShipmentsList from={range.from} to={range.to} />
    </div>
  );
}
