"use client";

import type { ReactNode } from "react";

import { Notice } from "@/components/ui/console";
import { useAdminDelivery } from "@/contexts/admin-delivery-context";

interface AdminDeliveryOffNoticeProps {
  title: string;
  children: ReactNode;
}

/** Explains a delivery-related admin screen while the platform delivery switch is off. */
export function AdminDeliveryOffNotice({ title, children }: AdminDeliveryOffNoticeProps) {
  const { deliveryEnabled } = useAdminDelivery();
  if (deliveryEnabled) return null;
  return (
    <Notice tone="info" title={title}>
      {children}
    </Notice>
  );
}
