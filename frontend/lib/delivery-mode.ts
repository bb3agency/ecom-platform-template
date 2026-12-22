/**
 * Delivery on/off rules, kept as pure functions so every surface agrees on them.
 *
 * Two different questions, two different sources:
 *  - "Can a NEW order be delivered?"  → the live switch, `deliveryEnabled` in GET /store/config
 *    (set from the ops console).
 *  - "Is THIS order delivered by us?" → the order's own `deliveryEnabled`, recorded when it was
 *    placed. Never use the live switch for an existing order: it can be flipped while parcels
 *    are in flight.
 *
 * Anything missing or unknown means delivery is ON. An older backend does not send the field,
 * and a failed request must never switch delivery off.
 */

import { formatPrice } from "@/lib/format-price";

export interface DeliveryAwareOrder {
  deliveryEnabled?: boolean | null;
}

/** False only when the order says so explicitly. */
export function isDeliveryOrder(order: DeliveryAwareOrder | null | undefined): boolean {
  return order?.deliveryEnabled !== false;
}

/**
 * The store delivers this order by its own means and charged for it: placed with the delivery
 * switch off, with the owner's own delivery charge on it.
 */
export function isSelfDeliveredOrder(order: DeliveryAwareOrder & { shippingCharge: number }): boolean {
  return !isDeliveryOrder(order) && order.shippingCharge > 0;
}

/** Totals show a delivery row for every delivery order, and otherwise only when one was charged. */
export function showsDeliveryCharge(order: DeliveryAwareOrder & { shippingCharge: number }): boolean {
  return isDeliveryOrder(order) || order.shippingCharge > 0;
}

// ── Customer rules for one order ─────────────────────────────────────────────

export interface CustomerOrderState extends DeliveryAwareOrder {
  status: string;
}

/**
 * Reviews need a purchase that is finished on our side: DELIVERED normally, CONFIRMED when the
 * store delivers outside this site (that order never moves further).
 */
export function canReviewOrder(order: CustomerOrderState): boolean {
  return order.status === (isDeliveryOrder(order) ? "DELIVERED" : "CONFIRMED");
}

/**
 * Return requests need a delivery we made. While the live switch is off, the settings report
 * `returnsEnabled: false` for every store, which hides the merchant's real choice; an order we
 * already delivered stays returnable, so the request is offered and the backend decides.
 */
export function canRequestOrderReturn(
  order: CustomerOrderState,
  settings: { returnsEnabled: boolean; deliveryEnabled: boolean },
): boolean {
  const mayBeAccepted = settings.returnsEnabled || !settings.deliveryEnabled;
  return mayBeAccepted && isDeliveryOrder(order) && order.status === "DELIVERED";
}

// ── Copy shared by several screens ───────────────────────────────────────────

export interface DeliveryOffOrderNotice {
  title: string;
  body: string;
}

/**
 * What the admin order page says instead of shipping steps for an order placed while delivery
 * was off. Follows the order's status so an unpaid or cancelled order is never called confirmed.
 */
export function deliveryOffOrderNotice(status: string): DeliveryOffOrderNotice {
  const nothingToShip =
    "This order was placed while delivery was switched off, so there is nothing to ship, book or track here.";
  if (status === "CONFIRMED") {
    return {
      title: "Confirmed. Delivery is handled outside this store.",
      body: `${nothingToShip} You can still cancel or refund it.`,
    };
  }
  if (status === "CANCELLED" || status === "REFUNDED") {
    return {
      title: status === "CANCELLED" ? "This order is cancelled." : "This order is refunded.",
      body: `${nothingToShip} No further steps.`,
    };
  }
  return { title: "Delivery is handled outside this store.", body: nothingToShip };
}

/** Short form for list rows and board cards. */
export const DELIVERY_OFF_ORDER_SHORT = "Delivered outside this store";

/** What a new order is charged for delivery, as published in GET /store/config. */
export interface DeliveryTerms {
  deliveryEnabled: boolean;
  selfDeliveryChargePaise: number;
}

export function sameDeliveryTerms(a: DeliveryTerms, b: DeliveryTerms): boolean {
  return a.deliveryEnabled === b.deliveryEnabled && a.selfDeliveryChargePaise === b.selfDeliveryChargePaise;
}

/** Shown at checkout when the switch flipped, or the owner edited the charge, with the page open. */
export function deliveryTermsChangedMessage(before: DeliveryTerms, now: DeliveryTerms): string {
  const review = "Please check your updated total before you pay.";
  if (now.deliveryEnabled) {
    return `This store now delivers orders, so a delivery charge may apply. ${review}`;
  }
  const charge = now.selfDeliveryChargePaise;
  if (before.deliveryEnabled) {
    return charge > 0
      ? `Delivery for this store has changed: the delivery charge is now ${formatPrice(charge)} and orders are paid online. ${review}`
      : `This store is not arranging delivery right now, so there is no delivery charge and orders are paid online. ${review}`;
  }
  return charge > 0
    ? `The delivery charge is now ${formatPrice(charge)}. ${review}`
    : `There is no delivery charge any more. ${review}`;
}

// ── Admin console visibility ─────────────────────────────────────────────────

/**
 * Whether any order still has to be delivered by us. `null` = not known yet (still loading, or
 * the check failed).
 */
export type OpenDeliveryOrders = boolean | null;

/**
 * Shipments stay visible after a live flip until the last delivery order is closed. Unknown
 * counts as "there may be some": a merchant must never lose sight of a parcel in flight.
 */
export function shouldShowShipments(deliveryEnabled: boolean, open: OpenDeliveryOrders): boolean {
  return deliveryEnabled || open !== false;
}

/** Drops the Shipments entry from an admin navigation or search list when it is not offered. */
export function filterAdminNavForDelivery<T extends { href: string }>(
  items: readonly T[],
  showShipments: boolean,
): T[] {
  return items.filter((item) => showShipments || item.href !== "/admin/shipments");
}

/** Statuses in which a delivery order still needs work (same set as the ops open-order count). */
export const OPEN_DELIVERY_STATUSES = [
  "CONFIRMED",
  "PROCESSING",
  "SHIPPED",
  "OUT_FOR_DELIVERY",
] as const;

/** One `GET /admin/orders?status=…&deliveryEnabled=true` answer. */
export interface DeliveryOrdersPage {
  items: readonly DeliveryAwareOrder[];
  total: number;
}

/**
 * How many delivery orders the page reports, or null when the answer cannot be trusted: a
 * backend that ignores the `deliveryEnabled` filter returns every order, which shows up as a
 * row that is not a delivery order.
 */
export function readDeliveryOrdersTotal(page: DeliveryOrdersPage): number | null {
  return page.items.every((order) => isDeliveryOrder(order)) ? page.total : null;
}

/** Combines the per-status totals. Any open order means yes; any unreadable answer, unknown. */
export function resolveOpenDeliveryOrders(totals: readonly (number | null)[]): OpenDeliveryOrders {
  if (totals.some((total) => total !== null && total > 0)) return true;
  return totals.some((total) => total === null) ? null : false;
}

/**
 * New products need a weight only when a courier will carry them. With delivery off it is still
 * worth entering (the invoice prints weight-based quantities from it) but never blocks saving.
 */
export function isProductWeightRequired(options: { isCreate: boolean; deliveryEnabled: boolean }): boolean {
  return options.isCreate && options.deliveryEnabled;
}

/**
 * Free-shipping coupons have nothing to waive while delivery is off, so the create form does not
 * offer them. A coupon that already is one keeps its type visible when edited.
 */
export function shouldOfferFreeShippingCoupon(options: {
  deliveryEnabled: boolean;
  savedType?: string | null;
  selectedType: string;
}): boolean {
  return (
    options.deliveryEnabled ||
    options.savedType === "FREE_SHIPPING" ||
    options.selectedType === "FREE_SHIPPING"
  );
}
