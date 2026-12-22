"use client";

/**
 * Delivery switch for the admin console.
 *
 * `deliveryEnabled` is the LIVE switch and only decides which screens and settings are offered.
 * Anything about one order must read that order's own `deliveryEnabled` (lib/delivery-mode.ts).
 *
 * After a flip on a live store some delivery orders are still open, so while the switch is off
 * this also finds out whether any remain; Shipments stays in the navigation until none do.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { useAdminDataRefreshEffect } from "@/hooks/use-admin-data-refresh-effect";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useRequestSequence } from "@/hooks/use-request-sequence";
import {
  buildAdminQuery,
  coercePaginatedResponse,
  type AdminOrderListItem,
  type PaginatedResponse,
} from "@/lib/admin-api";
import {
  OPEN_DELIVERY_STATUSES,
  readDeliveryOrdersTotal,
  resolveOpenDeliveryOrders,
  shouldShowShipments,
  type OpenDeliveryOrders,
} from "@/lib/delivery-mode";
import { fetchPublicStoreConfigClient } from "@/lib/storefront-settings";

interface AdminDeliveryContextValue {
  /** Live switch. True until the settings say otherwise, and whenever they cannot be read. */
  deliveryEnabled: boolean;
  /** Whether delivery orders are still open; null while unknown. Only looked up while off. */
  openDeliveryOrders: OpenDeliveryOrders;
  /** Offer the Shipments screen in navigation and search. */
  showShipments: boolean;
}

const DEFAULT_VALUE: AdminDeliveryContextValue = {
  deliveryEnabled: true,
  openDeliveryOrders: null,
  showShipments: true,
};

const AdminDeliveryContext = createContext<AdminDeliveryContextValue>(DEFAULT_VALUE);

export function AdminDeliveryProvider({ children }: { children: ReactNode }) {
  const api = useAuthenticatedApi();
  const sequence = useRequestSequence();
  const [deliveryEnabled, setDeliveryEnabled] = useState(true);
  const [openDeliveryOrders, setOpenDeliveryOrders] = useState<OpenDeliveryOrders>(null);
  const deliveryEnabledRef = useRef(true);

  const refresh = useCallback(async () => {
    const token = sequence.begin();
    const config = await fetchPublicStoreConfigClient();
    if (!sequence.isLatest(token)) return;
    // Unreachable settings keep the last known answer (initially: delivery on).
    if (config.configAvailable) {
      deliveryEnabledRef.current = config.deliveryEnabled;
      setDeliveryEnabled(config.deliveryEnabled);
    }
    if (deliveryEnabledRef.current) {
      setOpenDeliveryOrders(null);
      return;
    }
    const totals = await Promise.all(
      OPEN_DELIVERY_STATUSES.map((status) =>
        api<PaginatedResponse<AdminOrderListItem>>(
          `/admin/orders${buildAdminQuery({ page: 1, limit: 1, status, deliveryEnabled: "true" })}`,
        )
          .then((response) => {
            const page = coercePaginatedResponse<AdminOrderListItem>(response);
            return readDeliveryOrdersTotal({ items: page.items, total: page.meta.total });
          })
          .catch(() => null),
      ),
    );
    if (sequence.isLatest(token)) setOpenDeliveryOrders(resolveOpenDeliveryOrders(totals));
  }, [api, sequence]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);
  useAdminDataRefreshEffect(refresh, ["orders", "shipments"]);

  const value = useMemo<AdminDeliveryContextValue>(
    () => ({
      deliveryEnabled,
      openDeliveryOrders,
      showShipments: shouldShowShipments(deliveryEnabled, openDeliveryOrders),
    }),
    [deliveryEnabled, openDeliveryOrders],
  );

  return <AdminDeliveryContext.Provider value={value}>{children}</AdminDeliveryContext.Provider>;
}

/** Outside the provider this answers "delivery on", the safe default everywhere. */
export function useAdminDelivery(): AdminDeliveryContextValue {
  return useContext(AdminDeliveryContext);
}
