import { confirmWithRetry, type ConfirmRetryOptions } from "@/lib/checkout-submit";

/**
 * A Razorpay payment the customer has made for an existing order (the
 * /checkout/payment page) that the order does not show yet.
 *
 * Once Razorpay calls our handler the money may be captured, whatever
 * POST /payments/verify answers. Until the order itself leaves the unpaid state the
 * page must not offer "Pay Now" again. The record lives in sessionStorage because the
 * natural reaction to an error is to reload the page.
 */
export interface PendingPayment {
  orderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
  /** Idempotency key of the verify call: every retry sends the same one. */
  verifyKey: string;
}

type PendingPaymentStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const storageKey = (orderId: string) => `pending-payment:${orderId}`;

function sessionStore(): PendingPaymentStorage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null; // Storage blocked by the browser: the page still holds the record in memory.
  }
}

function isPendingPayment(value: unknown, orderId: string): value is PendingPayment {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.orderId === orderId &&
    typeof record.razorpayPaymentId === "string" &&
    typeof record.razorpaySignature === "string" &&
    typeof record.verifyKey === "string"
  );
}

export function savePendingPayment(payment: PendingPayment, storage = sessionStore()): void {
  try {
    storage?.setItem(storageKey(payment.orderId), JSON.stringify(payment));
  } catch {
    // Quota or private mode: in-memory state still covers this page view.
  }
}

export function loadPendingPayment(orderId: string, storage = sessionStore()): PendingPayment | null {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(storageKey(orderId)) ?? "null");
    return isPendingPayment(parsed, orderId) ? parsed : null;
  } catch {
    return null;
  }
}

export function clearPendingPayment(orderId: string, storage = sessionStore()): void {
  try {
    storage?.removeItem(storageKey(orderId));
  } catch {
    // Nothing to clear.
  }
}

/** Statuses in which the backend still accepts a payment for the order. */
export function isAwaitingPayment(status: string): boolean {
  return status === "PENDING_PAYMENT" || status === "PAYMENT_FAILED";
}

/**
 * - `pay`:        nothing paid yet, "Pay Now" is safe
 * - `confirming`: a payment was made and the order does not show it yet, never offer to pay
 * - `closed`:     the order no longer takes a payment
 * - `cod`:        paid on delivery
 */
export type PaymentPageView = "pay" | "confirming" | "closed" | "cod";

export function resolvePaymentPageView(
  order: { status: string; paymentMode: string },
  pending: PendingPayment | null,
): PaymentPageView {
  if (order.paymentMode === "COD") return "cod";
  if (!isAwaitingPayment(order.status)) return "closed";
  return pending ? "confirming" : "pay";
}

export type PendingPaymentResult<TOrder> =
  /** The backend accepted the payment. The order may need a moment to show it. */
  | { kind: "accepted" }
  /** The order has moved on, whatever verify said (a webhook can get there first). */
  | { kind: "settled"; order: TOrder }
  /** Still unknown. Keep the record and do not offer another payment. */
  | { kind: "unconfirmed" };

export interface ConfirmPendingPaymentDeps<TOrder> {
  verify: (payment: PendingPayment) => Promise<unknown>;
  loadOrder: (orderId: string) => Promise<TOrder>;
  retry?: ConfirmRetryOptions;
}

/** Never throws: after a payment every failure means "not confirmed yet", not "not paid". */
export async function confirmPendingPayment<TOrder extends { status: string }>(
  payment: PendingPayment,
  { verify, loadOrder, retry }: ConfirmPendingPaymentDeps<TOrder>,
): Promise<PendingPaymentResult<TOrder>> {
  try {
    await confirmWithRetry(() => verify(payment), retry);
    return { kind: "accepted" };
  } catch {
    try {
      const order = await loadOrder(payment.orderId);
      return isAwaitingPayment(order.status) ? { kind: "unconfirmed" } : { kind: "settled", order };
    } catch {
      return { kind: "unconfirmed" };
    }
  }
}
