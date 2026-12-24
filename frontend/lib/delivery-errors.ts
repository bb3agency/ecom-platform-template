/**
 * Copy for the backend's DELIVERY_DISABLED refusal (409). One code covers "COD while delivery is
 * off", "return on an undelivered-by-us order" and every refused fulfilment action, so the
 * screen that made the request picks the words. Chosen by `error.code`, never by message text.
 */

import { ApiError } from "@/lib/api";
import { getAdminServerReason, getApiErrorMessage, getApiErrorMessageWithHint } from "@/lib/error-messages";

export function isDeliveryDisabledError(error: unknown): boolean {
  return error instanceof ApiError && error.code === "DELIVERY_DISABLED";
}

/** Checkout: only a COD order is refused with this code. */
export const CHECKOUT_DELIVERY_DISABLED_MESSAGE =
  "Cash on Delivery is not available right now. Please pay online.";

/** Customer order page: return request. */
export function getReturnRequestErrorMessage(error: unknown): string {
  return isDeliveryDisabledError(error)
    ? "Return requests are not available for this order. Please contact the store for help."
    : getApiErrorMessage(error);
}

/** Admin order screens: ship, AWB, pickup, label, courier check, status, notification. */
export function getAdminOrderErrorMessage(error: unknown): string {
  return isDeliveryDisabledError(error)
    ? "This order was placed without delivery, so it stays confirmed and there is nothing to ship or track. You can still cancel or refund it."
    : (getAdminServerReason(error) ?? getApiErrorMessageWithHint(error));
}
