import { ApiError } from "@/lib/api";
import { sameDeliveryTerms, type DeliveryTerms } from "@/lib/delivery-mode";
import { createIdempotencyKey } from "@/lib/idempotency";
import type { CheckoutPaymentMode } from "@/lib/orders-api";
import type { Cart } from "@/types/cart";

/**
 * Pure checkout-submit logic, kept out of CheckoutForm so it is unit-testable:
 * idempotency-key reuse across retries, prepaid-confirmation retry, the submit
 * button's blocked/label state, saved-address de-duplication and the payment
 * page's sign-in redirect guard.
 */

// ── Retryable errors ─────────────────────────────────────────────────────────

/**
 * `details.hintKey` of a 409 CONFLICT that does not tell us the request was refused:
 * - `request_in_progress`: the same request is still running;
 * - `request_failed`: the label older backends put on every CONFLICT, running or refused.
 */
const UNSETTLED_CONFLICT_HINTS: ReadonlySet<unknown> = new Set([
  undefined,
  "request_in_progress",
  "request_failed",
]);

/**
 * True when the request may have reached (or may still be running on) the
 * backend and the SAME request should be retried with the SAME idempotency key:
 * client timeout, network failure, 5xx/503, and a 409 for a request that is still
 * being processed. Any other CONFLICT ("another refund is not finished yet") is a
 * refusal: nothing happened, and trying again is a new request with a new key.
 */
export function isRetryableCheckoutError(error: unknown): boolean {
  if (error instanceof ApiError) {
    if (error.code === "REQUEST_TIMEOUT" || error.status === 408) return true;
    if (error.status === 409 && error.code === "CONFLICT") {
      return UNSETTLED_CONFLICT_HINTS.has(error.details?.hintKey);
    }
    return error.status >= 500;
  }
  // fetch() rejects with a TypeError on network failure (offline, DNS, reset).
  return error instanceof TypeError;
}

/**
 * Whether the next identical try must send the same idempotency key.
 * `outcomeUnknown`: an earlier try with this key may have gone through. A rate limit or an
 * ended session is answered before the backend looks the key up, so it says nothing about
 * that try, and a new key could then perform the action twice.
 */
export function keepsIdempotencyKey(error: unknown, outcomeUnknown: boolean): boolean {
  if (isRetryableCheckoutError(error)) return true;
  return (
    outcomeUnknown && error instanceof ApiError && (error.status === 401 || error.status === 429)
  );
}

/** Outcome unknown: the order may have been created even though we got no answer. */
export function isOutcomeUnknownError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.code === "REQUEST_TIMEOUT" || error.status === 408 || error.status === 504;
  }
  return error instanceof TypeError;
}

// ── Price changed between cart and checkout ──────────────────────────────────

export interface PriceChangedItem {
  variantId: string;
  previousPricePaise: number;
  currentPricePaise: number;
}

/**
 * 409 PRICE_CHANGED from POST /orders or /payments/prepare-checkout: a price
 * moved after the customer saw it. The backend has already re-priced the cart,
 * so the fix is to reload cart + delivery quote and let the customer review the
 * new total. The 4xx is final for its idempotency key (next submit gets new keys).
 */
export function isPriceChangedError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.code === "PRICE_CHANGED";
}

/** `error.details.items` of a PRICE_CHANGED error; malformed entries are dropped. */
export function getPriceChangedItems(error: unknown): PriceChangedItem[] {
  if (!isPriceChangedError(error)) return [];
  const items = error.details?.items;
  if (!Array.isArray(items)) return [];
  return items.filter((item): item is PriceChangedItem => {
    if (!item || typeof item !== "object") return false;
    const candidate = item as Record<string, unknown>;
    return (
      typeof candidate.variantId === "string" &&
      typeof candidate.previousPricePaise === "number" &&
      typeof candidate.currentPricePaise === "number"
    );
  });
}

/** Whether the cart on the server still has the lines, prices, coupon and total on screen. */
export function isSameCart(shown: Cart | null, current: Cart): boolean {
  const identity = (cart: Cart | null) =>
    JSON.stringify([
      (cart?.items ?? []).map((item) => `${item.variantId}:${item.quantity}:${item.priceSnapshot}`).sort(),
      cart?.coupon?.id ?? null,
      cart?.total ?? 0,
    ]);
  return identity(shown) === identity(current);
}

export interface RefreshAfterPriceChangeDeps<TCart> {
  /** Reloads the (already re-priced) cart from the backend. */
  loadCart: () => Promise<TCart>;
  setCart: (cart: TCart) => void;
  /** Re-requests the delivery quote (tax breakup depends on line prices). */
  requote: () => void;
}

/**
 * Reload cart and quote after PRICE_CHANGED so the updated total shows. Never
 * throws: if the reload fails the error banner stays and the next submit (or a
 * page refresh) picks the new prices up. Returns whether the cart was reloaded.
 */
export async function refreshAfterPriceChange<TCart>({
  loadCart,
  setCart,
  requote,
}: RefreshAfterPriceChangeDeps<TCart>): Promise<boolean> {
  let reloaded = false;
  try {
    setCart(await loadCart());
    reloaded = true;
  } catch {
    // Keep the last known cart; the PRICE_CHANGED message stays visible.
  }
  requote();
  return reloaded;
}

// ── Idempotency keys across submit retries ───────────────────────────────────

export interface SubmitAttemptKeys {
  /** Identity of the submitted payload — a different payload never reuses keys. */
  fingerprint: string;
  orderKey: string;
  prepareKey: string;
  /** When `prepareKey` was made. */
  prepareKeyAtMs: number;
  /** Set after a retryable failure: the next identical submit replays these keys. */
  reusable: boolean;
  /** An earlier try with these keys may have gone through. */
  outcomeUnknown?: boolean;
}

/**
 * A prepared online payment can be paid for 30 minutes, and repeating its key returns that same
 * one. From this age on the next try prepares a new one, leaving time to pay it.
 */
const PREPARE_KEY_MAX_AGE_MS = 25 * 60_000;

/**
 * Keys for this submit. Reuses the previous keys only when the previous attempt
 * failed retryably AND the payload is identical — so a retry after a timeout
 * replays the original order instead of creating a second one (or failing with
 * "Cart is empty" because the first one already consumed the cart). The order key never ages:
 * its first try may have placed the order.
 */
export function resolveSubmitAttemptKeys(
  previous: SubmitAttemptKeys | null,
  fingerprint: string,
  createKey: () => string = createIdempotencyKey,
  nowMs: number = Date.now(),
): SubmitAttemptKeys {
  if (previous && previous.reusable && previous.fingerprint === fingerprint) {
    const expired = nowMs - previous.prepareKeyAtMs >= PREPARE_KEY_MAX_AGE_MS;
    return {
      ...previous,
      reusable: false,
      ...(expired ? { prepareKey: createKey(), prepareKeyAtMs: nowMs } : {}),
    };
  }
  return { fingerprint, orderKey: createKey(), prepareKey: createKey(), prepareKeyAtMs: nowMs, reusable: false };
}

/** After a failure: keep the keys for an identical retry only if it was retryable. */
export function settleSubmitAttemptKeys(
  keys: SubmitAttemptKeys,
  error: unknown,
): SubmitAttemptKeys {
  const keep = keepsIdempotencyKey(error, keys.outcomeUnknown ?? false);
  return { ...keys, reusable: keep, outcomeUnknown: keep };
}

export interface CheckoutFingerprintInput {
  paymentMode: CheckoutPaymentMode;
  /** The exact request body — the backend rejects a reused key with a different body. */
  payload: unknown;
  /** The coupon and total on screen. Not part of the body, but they decide what is charged. */
  cart?: { couponId: string | null; totalPaise: number };
}

/**
 * Identity of a checkout attempt. For PREPAID it includes the coupon and total: a replay would
 * return the amount from before the change. For COD the cart is deliberately left out: after a
 * timed-out COD order the backend has already emptied the cart, and a cart
 * resync must not turn the customer's retry into a new key (→ "Cart is empty").
 */
export function buildCheckoutFingerprint({ paymentMode, payload, cart }: CheckoutFingerprintInput): string {
  return JSON.stringify({ paymentMode, payload, ...(paymentMode === "PREPAID" ? { cart } : {}) });
}

// ── Prepaid confirmation retry ───────────────────────────────────────────────

export interface ConfirmRetryOptions {
  /** Delays between attempts (ms); attempts = delays.length + 1. */
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_CONFIRM_DELAYS_MS = [1_000, 2_500] as const;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs confirm-prepaid with bounded backoff on retryable failures. The caller
 * passes the SAME payload + idempotency key on every attempt (the backend makes
 * confirm idempotent per key and payment), so retrying can never create a
 * second order. 401 refresh is handled one layer down by storefrontApiClient.
 */
export async function confirmWithRetry<T>(
  confirm: () => Promise<T>,
  { delaysMs = DEFAULT_CONFIRM_DELAYS_MS, sleep = defaultSleep }: ConfirmRetryOptions = {},
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await confirm();
    } catch (error) {
      if (attempt >= delaysMs.length || !isRetryableCheckoutError(error)) {
        throw error;
      }
      await sleep(delaysMs[attempt]);
      attempt += 1;
    }
  }
}

// ── Submit button state ──────────────────────────────────────────────────────

export interface CheckoutSubmitStateInput {
  /**
   * Live delivery switch. While false there is no quote to wait for and nothing about delivery
   * may block the button; only online payment is offered. Missing means delivery is on.
   */
  deliveryEnabled?: boolean;
  submitting: boolean;
  configAvailable: boolean;
  belowMinOrder: boolean;
  blockedLocalDelivery: boolean;
  pincodeComplete: boolean;
  shippingQuoteLoading: boolean;
  /** A delivery quote exists for the CURRENT pincode + payment mode. */
  hasShippingQuote: boolean;
  paymentMode: CheckoutPaymentMode;
}

export interface CheckoutSubmitState {
  disabled: boolean;
  label: string;
  shortLabel: string;
}

/**
 * Submit is blocked while the delivery quote is loading, and for COD when no
 * quote exists for this pincode/mode — the customer must see the delivery
 * charge before committing to a COD total. Prepaid can continue without a
 * quote: Razorpay shows the backend-computed amount before anything is paid.
 *
 * With delivery switched off none of the delivery conditions apply. They are skipped here, not
 * just left unset by the caller, so a quote still in flight when the switch flips cannot leave
 * the button stuck.
 */
export function getCheckoutSubmitState(input: CheckoutSubmitStateInput): CheckoutSubmitState {
  const blocked = (label: string, shortLabel = label): CheckoutSubmitState => ({
    disabled: true,
    label,
    shortLabel,
  });

  if (input.submitting) return blocked("Processing…");
  if (!input.configAvailable) return blocked("Store settings unavailable", "Unavailable");
  if (input.belowMinOrder) return blocked("Minimum order not met");
  if (input.deliveryEnabled === false) {
    return { disabled: false, label: "Place Order — Pay Online", shortLabel: "Place order" };
  }
  if (input.blockedLocalDelivery) return blocked("Remove undeliverable items to continue", "Remove items");
  if (input.pincodeComplete && input.shippingQuoteLoading) {
    return blocked("Calculating delivery…", "Calculating…");
  }
  if (input.paymentMode === "COD" && input.pincodeComplete && !input.hasShippingQuote) {
    return blocked("Delivery charge unavailable for COD", "Delivery unavailable");
  }
  return {
    disabled: false,
    label: input.paymentMode === "COD" ? "Place Order — Cash on Delivery" : "Place Order — Pay Online",
    shortLabel: "Place order",
  };
}

// ── Empty cart ───────────────────────────────────────────────────────────────

export interface EmptyCartInput {
  /** False while the lines are last session's snapshot and the server has not answered yet. */
  cartSynced: boolean;
  itemCount: number;
  submitting: boolean;
  pendingConfirmation: boolean;
  /** An order may have gone through without an answer: its message and retry must stay. */
  outcomeUnknown: boolean;
}

/** Whether checkout has nothing to sell and shows "Your cart is empty" instead of the form. */
export function shouldShowEmptyCart(input: EmptyCartInput): boolean {
  if (input.submitting || input.pendingConfirmation || input.outcomeUnknown) return false;
  return input.cartSynced && input.itemCount === 0;
}

// ── Error copy ───────────────────────────────────────────────────────────────

/** The cart was changed elsewhere (another tab or device) while checkout was open. */
export const CART_CHANGED_MESSAGE =
  "Your cart has changed since this page was opened. Please review the items and the total, then place your order.";
/** The cart was changed or emptied by another order: 409 CONFLICT, or found just before ordering. */
export const CART_CONFLICT_MESSAGE =
  "Your cart was changed or already ordered, for example in another tab. Check your orders before trying again.";

/** CONFIG_NOT_READY / INTERNAL_ERROR on submit. COD is suggested only where it is offered. */
export function getServiceUnavailableMessage({
  deliveryEnabled,
  isCodEnabled,
}: {
  deliveryEnabled: boolean;
  isCodEnabled: boolean;
}): string {
  if (deliveryEnabled && isCodEnabled) {
    return "Our payment or delivery service is temporarily unavailable. Please try COD, or contact us to complete your order.";
  }
  const service = deliveryEnabled ? "payment or delivery service" : "payment service";
  return `Our ${service} is temporarily unavailable. Please try again in a few minutes, or contact us to complete your order.`;
}

// ── Phone number ─────────────────────────────────────────────────────────────

/** Spaces, dashes and brackets are fine to type; couriers need at least ten digits. */
export function isValidCheckoutPhone(phone: string): boolean {
  const digits = phone.replace(/\D/g, "").length;
  return digits >= 10 && digits <= 15;
}

/** Digits with an optional leading "+", the only spelling the address book accepts. */
export function normalizeCheckoutPhone(phone: string): string {
  return (phone.trim().startsWith("+") ? "+" : "") + phone.replace(/\D/g, "");
}

// ── Saved addresses ──────────────────────────────────────────────────────────

/**
 * The saved address to fill the form with. `addressSettled` is true once the customer typed or
 * picked an address, or one was already filled in: reloading the saved list later (the access
 * token is renewed every few minutes) must not change where the order goes.
 */
export function pickAddressToPrefill<T extends { isDefault?: boolean }>(
  saved: readonly T[],
  addressSettled: boolean,
): T | null {
  if (addressSettled) return null;
  return saved.find((address) => address.isDefault) ?? saved[0] ?? null;
}

// ── Saved-address de-duplication ─────────────────────────────────────────────

export interface CheckoutAddressFields {
  fullName: string;
  phone: string;
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  pincode: string;
}

function normaliseAddressField(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * A saved address identical to the entered one, if any. Used before
 * "Save this address" creates a new address book entry, so a retry after a
 * dismissed payment modal or failed order reuses the entry instead of
 * duplicating it.
 */
export function findMatchingSavedAddress<T extends CheckoutAddressFields & { id: string }>(
  saved: readonly T[],
  entered: CheckoutAddressFields,
): T | undefined {
  const keys: Array<keyof CheckoutAddressFields> = [
    "fullName",
    "phone",
    "line1",
    "line2",
    "city",
    "state",
    "pincode",
  ];
  return saved.find((address) =>
    keys.every(
      (key) => normaliseAddressField(address[key]) === normaliseAddressField(entered[key]),
    ),
  );
}

// ── Payment page sign-in guard ───────────────────────────────────────────────

export interface PaymentLoginRedirectInput {
  isReady: boolean;
  orderId: string | null;
  accessToken: string | null;
  sessionStatus: "checking" | "authenticated" | "guest";
}

/** Redirect to sign-in only once the session check has finished with no token. */
export function shouldRedirectPaymentToLogin({
  isReady,
  orderId,
  accessToken,
  sessionStatus,
}: PaymentLoginRedirectInput): boolean {
  if (!isReady || !orderId) return false;
  if (accessToken) return false;
  return sessionStatus !== "checking";
}

// ── Delivery switch (GET /store/config → deliveryEnabled) ────────────────────

export interface CheckoutTotalInput {
  deliveryEnabled: boolean;
  /** `cart.total` from the backend (after discount, before delivery). */
  cartTotalPaise: number;
  /** Delivery charge of the quote for the current pincode + mode; null when there is none. */
  quotedShippingPaise: number | null;
  /** The owner's flat charge while delivery is off (GET /store/config); 0 when none. */
  selfDeliveryChargePaise: number;
}

/**
 * Total shown at checkout. With delivery off it is the backend's cart total plus the owner's
 * flat charge, even if a courier quote from before the flip is still in memory. The amount
 * actually taken always comes from the backend, which refuses if this differs.
 */
export function resolveCheckoutTotalPaise({
  deliveryEnabled,
  cartTotalPaise,
  quotedShippingPaise,
  selfDeliveryChargePaise,
}: CheckoutTotalInput): number {
  if (!deliveryEnabled) return cartTotalPaise + selfDeliveryChargePaise;
  if (quotedShippingPaise === null) return cartTotalPaise;
  return Math.max(cartTotalPaise + quotedShippingPaise, 0);
}

export interface DeliveryQuoteFields {
  selectedShippingProvider?: "DELHIVERY" | "SHIPROCKET" | "LOCAL";
  shippingChargePaise?: number;
  courierCompanyId?: number;
}

/**
 * Quote fields for the order request. While delivery is off the only one is the charge the
 * customer was shown (the owner's flat one, or zero): if the switch or the charge changes before
 * the order is placed, the backend answers PRICE_CHANGED instead of taking another amount.
 */
export function buildDeliveryQuoteFields(
  { deliveryEnabled, selfDeliveryChargePaise }: DeliveryTerms,
  quote: {
    selectedShippingProvider?: DeliveryQuoteFields["selectedShippingProvider"];
    shippingCharge: number;
    courierCompanyId?: number;
  } | null,
): DeliveryQuoteFields {
  if (!deliveryEnabled) return { shippingChargePaise: selfDeliveryChargePaise };
  return {
    selectedShippingProvider: quote?.selectedShippingProvider,
    shippingChargePaise: quote?.shippingCharge,
    courierCompanyId: quote?.courierCompanyId,
  };
}

interface DeliveryTermsReading extends DeliveryTerms {
  configAvailable: boolean;
}

/** How long Place Order waits for the settings re-check before going ahead without it. */
export const DELIVERY_SWITCH_CHECK_TIMEOUT_MS = 3_000;

/**
 * Re-reads the store settings right before an order is placed and reports whether delivery was
 * switched on or off, or the owner's charge edited, since the page was rendered. The customer must then review the new total
 * instead of paying one they did not see. If the settings cannot be read in time this answers
 * false: the backend still validates the order, and a slow settings call must not block sales.
 */
export async function haveDeliveryTermsChanged(
  rendered: DeliveryTerms,
  refresh: () => Promise<DeliveryTermsReading>,
  timeoutMs: number = DELIVERY_SWITCH_CHECK_TIMEOUT_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const fresh = await Promise.race([refresh().catch(() => null), timeout]);
    return fresh !== null && fresh.configAvailable && !sameDeliveryTerms(fresh, rendered);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A 4xx on submit may mean the switch flipped between the check and the request (for example
 * COD refused because delivery is now off). Worth re-reading the settings; sign-in problems and
 * price changes have their own handling.
 */
export function shouldRecheckDeliverySwitch(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 401 &&
    error.status !== 408
  );
}

// ── Sold-out line ────────────────────────────────────────────────────────────

/** Names the cart line that is short, or null when the server did not say which one it is. */
export function getSoldOutMessage(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.code !== "INSUFFICIENT_STOCK") return null;
  const details = (error.details ?? {}) as {
    productName?: unknown;
    variantName?: unknown;
    availableQuantity?: unknown;
  };
  if (typeof details.productName !== "string" || !details.productName) return null;
  const item =
    typeof details.variantName === "string" && details.variantName
      ? `${details.productName} (${details.variantName})`
      : details.productName;
  const left = details.availableQuantity;
  if (typeof left !== "number") {
    return `There is not enough stock of ${item}. Change or remove it in your cart, then try again.`;
  }
  return left > 0
    ? `Only ${left} of ${item} can be ordered right now. Change the quantity in your cart, then try again.`
    : `${item} is sold out. Remove it from your cart, then try again.`;
}
