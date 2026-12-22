"use client";

import { useEffect, useState } from "react";
import { Truck } from "lucide-react";
import { Notice } from "@/components/ui/console";
import { getOpsDeliveryMode, type OpsConfigOverview } from "@/lib/ops-client-api";
import { resolveShippingModeNotice } from "@/lib/ops-delivery-mode";

/**
 * Which courier(s) can quote rates at checkout, from the keys present at runtime. Waits for the
 * delivery switch before judging, so a store with delivery off is never called misconfigured.
 */
export function OpsShippingModeNotice({ overview }: { overview: OpsConfigOverview }) {
  const [deliveryEnabled, setDeliveryEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    getOpsDeliveryMode()
      .then((mode) => {
        if (!cancelled) setDeliveryEnabled(mode.deliveryEnabled);
      })
      .catch(() => {
        // Unknown means on, like everywhere else (an older backend has no such route).
        if (!cancelled) setDeliveryEnabled(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (deliveryEnabled === null) return null;

  const shipping = overview.domains.find((d) => d.domain === "shipping");
  const items = new Map(shipping?.items.map((i) => [i.key, i]) ?? []);
  const notice = resolveShippingModeNotice(
    {
      hasDelhivery: Boolean(items.get("DELHIVERY_API_KEY")?.present),
      hasShiprocket: Boolean(items.get("SHIPROCKET_EMAIL")?.present) && Boolean(items.get("SHIPROCKET_PASSWORD")?.present),
    },
    deliveryEnabled,
  );

  return (
    <div className="px-4 py-3 sm:px-5">
      <Notice tone={notice.tone} icon={Truck} title={notice.title}>
        {notice.body}
      </Notice>
    </div>
  );
}
