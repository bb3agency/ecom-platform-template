/**
 * Which fulfilment steps the admin order screen may offer for one order. Pure, so the rules are
 * tested without rendering AdminOrderFulfillmentPanel. The backend enforces the same rules.
 */

import { isDeliveryOrder, type DeliveryAwareOrder } from "@/lib/delivery-mode";

export interface FulfilmentOrder extends DeliveryAwareOrder {
  status: string;
  canShipNow: boolean;
  isLocalDelivery?: boolean;
  shipmentBookingError?: string | null;
  shipment: { status: string; awb: string | null } | null;
}

export interface OrderFulfilment {
  /** Placed while delivery was off: no courier, no local delivery, no status moves. */
  deliveryOff: boolean;
  /** Merchant-fulfilled local delivery: no courier is ever booked. */
  isLocal: boolean;
  hasShipment: boolean;
  orderTerminal: boolean;
  delivered: boolean;
  /** Ship / pickup / label steps apply. */
  fulfilmentActive: boolean;
  /** The courier cancelled the booking but the order is still live: ship it again. */
  canRebookCancelled: boolean;
  canShip: boolean;
  canCancel: boolean;
  canSync: boolean;
  bookingFailed: boolean;
  /** Reached SHIPPED without ever being booked: the courier never received it. */
  shippedWithoutAwb: boolean;
}

/** Admins can cancel up to and including SHIPPED (in transit); mirrors the backend guard. */
const CANCELLABLE_STATUSES = ["CONFIRMED", "PROCESSING", "SHIPPED"];

export function resolveOrderFulfilment(order: FulfilmentOrder | null | undefined): OrderFulfilment {
  const deliveryOff = Boolean(order) && !isDeliveryOrder(order);
  const isLocal = !deliveryOff && order?.isLocalDelivery === true;
  const shipment = order?.shipment ?? null;
  const hasShipment = Boolean(shipment?.awb);
  // A cancelled/refunded order (or a cancelled shipment) is terminal for fulfilment — no more
  // ship/pickup/label/sync actions apply, even if an AWB was booked before cancellation.
  const orderTerminal = ["CANCELLED", "REFUNDED"].includes(order?.status ?? "");
  const shipmentCancelled = shipment?.status === "CANCELLED";
  // Delivered = the package physically reached the customer. Check the SHIPMENT status
  // too, not just the order — the order can briefly lag behind the shipment (webhook
  // ordering) and ship/pickup/label/cancel must not be offered on a delivered package.
  const delivered = order?.status === "DELIVERED" || shipment?.status === "DELIVERED";
  const shippable = Boolean(order) && !deliveryOff && !isLocal && !orderTerminal && !delivered;
  const fulfilmentActive = shippable && !shipmentCancelled;
  // A cancelled shipment ends that booking, not the order: the order is still paid and
  // live, so re-booking has to stay reachable. Pickup and label still need a live AWB and
  // stay off `fulfilmentActive`; only shipping again is re-enabled here.
  const canRebookCancelled = shippable && shipmentCancelled;

  return {
    deliveryOff,
    isLocal,
    hasShipment,
    orderTerminal,
    delivered,
    fulfilmentActive,
    canRebookCancelled,
    canShip: (fulfilmentActive || canRebookCancelled) && order?.canShipNow === true,
    canCancel: Boolean(order) && !delivered && CANCELLABLE_STATUSES.includes(order?.status ?? ""),
    // Sync stays available on a DELIVERED shipment while the ORDER still lags behind —
    // it is the manual repair path that promotes the order to DELIVERED.
    canSync:
      !deliveryOff &&
      hasShipment &&
      !shipmentCancelled &&
      !(shipment?.status === "DELIVERED" && order?.status === "DELIVERED"),
    // The courier rejected the last booking. Booking is asynchronous, so this is the only
    // place the merchant can learn why no AWB arrived.
    bookingFailed: !deliveryOff && Boolean(order?.shipmentBookingError) && !hasShipment,
    shippedWithoutAwb: !deliveryOff && !isLocal && order?.status === "SHIPPED" && !hasShipment,
  };
}
