import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import {
  buildCheckoutFingerprint,
  buildDeliveryQuoteFields,
  confirmWithRetry,
  findMatchingSavedAddress,
  getCheckoutSubmitState,
  getPriceChangedItems,
  getServiceUnavailableMessage,
  haveDeliveryTermsChanged,
  isOutcomeUnknownError,
  isPriceChangedError,
  isRetryableCheckoutError,
  isValidCheckoutPhone,
  normalizeCheckoutPhone,
  pickAddressToPrefill,
  refreshAfterPriceChange,
  resolveCheckoutTotalPaise,
  resolveSubmitAttemptKeys,
  settleSubmitAttemptKeys,
  shouldRecheckDeliverySwitch,
  shouldRedirectPaymentToLogin,
  shouldShowEmptyCart,
  type CheckoutSubmitStateInput,
} from "@/lib/checkout-submit";
import { getApiErrorMessage } from "@/lib/error-messages";

const timeout = () => new ApiError("REQUEST_TIMEOUT", "Request timed out", 408);
const validation = () => new ApiError("VALIDATION_ERROR", "Cart is empty", 400);

describe("isRetryableCheckoutError", () => {
  it("retries timeouts, network failures, 5xx and 409 in-flight conflicts", () => {
    expect(isRetryableCheckoutError(timeout())).toBe(true);
    expect(isRetryableCheckoutError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isRetryableCheckoutError(new ApiError("INTERNAL_ERROR", "x", 500))).toBe(true);
    expect(isRetryableCheckoutError(new ApiError("SERVICE_UNAVAILABLE", "x", 503))).toBe(true);
    const running = { hintKey: "request_in_progress" };
    expect(isRetryableCheckoutError(new ApiError("CONFLICT", "processing", 409, running))).toBe(true);
  });

  it("treats 4xx answers as final", () => {
    expect(isRetryableCheckoutError(validation())).toBe(false);
    expect(isRetryableCheckoutError(new ApiError("UNAUTHORISED", "x", 401))).toBe(false);
    expect(isRetryableCheckoutError(new Error("boom"))).toBe(false);
  });

  it("flags unknown outcomes (order may exist) only for timeouts/network/504", () => {
    expect(isOutcomeUnknownError(timeout())).toBe(true);
    expect(isOutcomeUnknownError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isOutcomeUnknownError(new ApiError("GATEWAY_TIMEOUT", "x", 504))).toBe(true);
    expect(isOutcomeUnknownError(new ApiError("INTERNAL_ERROR", "x", 500))).toBe(false);
  });
});

describe("submit idempotency keys", () => {
  const counter = () => {
    let n = 0;
    return () => `key-${++n}`;
  };
  const fp = buildCheckoutFingerprint({ paymentMode: "COD", payload: { addressId: "addr_1" } });

  it("replays the same keys after a timeout for an identical submit", () => {
    const createKey = counter();
    const first = resolveSubmitAttemptKeys(null, fp, createKey);
    const afterTimeout = settleSubmitAttemptKeys(first, timeout());
    const retry = resolveSubmitAttemptKeys(afterTimeout, fp, createKey);
    expect(retry.orderKey).toBe(first.orderKey);
    expect(retry.prepareKey).toBe(first.prepareKey);
  });

  it("issues fresh keys after a final (4xx) error", () => {
    const createKey = counter();
    const first = resolveSubmitAttemptKeys(null, fp, createKey);
    const settled = settleSubmitAttemptKeys(first, validation());
    expect(resolveSubmitAttemptKeys(settled, fp, createKey).orderKey).not.toBe(first.orderKey);
  });

  it("issues fresh keys when the payload changed", () => {
    const createKey = counter();
    const first = settleSubmitAttemptKeys(resolveSubmitAttemptKeys(null, fp, createKey), timeout());
    const otherFp = buildCheckoutFingerprint({ paymentMode: "COD", payload: { addressId: "addr_2" } });
    expect(resolveSubmitAttemptKeys(first, otherFp, createKey).orderKey).not.toBe(first.orderKey);
  });

  it("ages only the prepare key, counted from the first try", () => {
    const createKey = counter();
    const minute = 60_000;
    let keys = resolveSubmitAttemptKeys(null, fp, createKey, 0);
    const first = keys;
    for (const at of [10, 20]) {
      keys = resolveSubmitAttemptKeys(settleSubmitAttemptKeys(keys, timeout()), fp, createKey, at * minute);
      expect(keys.prepareKey).toBe(first.prepareKey);
    }
    keys = resolveSubmitAttemptKeys(settleSubmitAttemptKeys(keys, timeout()), fp, createKey, 25 * minute);
    expect(keys.prepareKey).not.toBe(first.prepareKey);
    expect(keys.orderKey).toBe(first.orderKey);
    const renewed = keys.prepareKey;
    keys = resolveSubmitAttemptKeys(settleSubmitAttemptKeys(keys, timeout()), fp, createKey, 40 * minute);
    expect(keys.prepareKey).toBe(renewed);
  });

  it("fingerprints differ by payment mode", () => {
    const prepaid = buildCheckoutFingerprint({ paymentMode: "PREPAID", payload: { addressId: "addr_1" } });
    expect(prepaid).not.toBe(fp);
  });

  describe("after a coupon change on the same page", () => {
    const payload = { addressId: "addr_1" };
    const keysAfterTimeoutThen = (paymentMode: "PREPAID" | "COD", after: { couponId: string | null; totalPaise: number }) => {
      const createKey = counter();
      const before = buildCheckoutFingerprint({ paymentMode, payload, cart: { couponId: null, totalPaise: 100_000 } });
      const first = resolveSubmitAttemptKeys(null, before, createKey);
      const settled = settleSubmitAttemptKeys(first, timeout());
      const next = buildCheckoutFingerprint({ paymentMode, payload, cart: after });
      return { first, retry: resolveSubmitAttemptKeys(settled, next, createKey) };
    };

    it("starts a new prepaid attempt, so the amount charged is the one on screen", () => {
      const changed = keysAfterTimeoutThen("PREPAID", { couponId: "c1", totalPaise: 90_000 });
      expect(changed.retry.prepareKey).not.toBe(changed.first.prepareKey);
      const same = keysAfterTimeoutThen("PREPAID", { couponId: null, totalPaise: 100_000 });
      expect(same.retry.prepareKey).toBe(same.first.prepareKey);
    });

    it("keeps the COD key, whose first try may already have emptied the cart", () => {
      const { first, retry } = keysAfterTimeoutThen("COD", { couponId: null, totalPaise: 0 });
      expect(retry.orderKey).toBe(first.orderKey);
    });
  });
});

describe("confirmWithRetry", () => {
  const noSleep = { sleep: () => Promise.resolve() };

  it("retries a captured-payment confirmation on timeout/5xx and returns the order", async () => {
    const confirm = vi
      .fn<() => Promise<{ id: string }>>()
      .mockRejectedValueOnce(timeout())
      .mockRejectedValueOnce(new ApiError("SERVICE_UNAVAILABLE", "x", 503))
      .mockResolvedValueOnce({ id: "ord_1" });
    await expect(confirmWithRetry(confirm, noSleep)).resolves.toEqual({ id: "ord_1" });
    expect(confirm).toHaveBeenCalledTimes(3);
  });

  it("is bounded — gives up after the configured attempts", async () => {
    const confirm = vi.fn<() => Promise<unknown>>().mockRejectedValue(timeout());
    await expect(confirmWithRetry(confirm, { ...noSleep, delaysMs: [1, 1] })).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
    });
    expect(confirm).toHaveBeenCalledTimes(3);
  });

  it("does not retry final errors", async () => {
    const confirm = vi.fn<() => Promise<unknown>>().mockRejectedValue(validation());
    await expect(confirmWithRetry(confirm, noSleep)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});

describe("getCheckoutSubmitState", () => {
  const base: CheckoutSubmitStateInput = {
    submitting: false,
    configAvailable: true,
    belowMinOrder: false,
    blockedLocalDelivery: false,
    pincodeComplete: true,
    shippingQuoteLoading: false,
    hasShippingQuote: true,
    paymentMode: "COD",
  };

  it("enables submit with a quote", () => {
    expect(getCheckoutSubmitState(base)).toMatchObject({
      disabled: false,
      label: "Place Order — Cash on Delivery",
    });
  });

  it("blocks while the delivery quote is loading", () => {
    expect(getCheckoutSubmitState({ ...base, shippingQuoteLoading: true }).disabled).toBe(true);
    expect(
      getCheckoutSubmitState({ ...base, paymentMode: "PREPAID", shippingQuoteLoading: true }).disabled,
    ).toBe(true);
  });

  it("blocks COD without a delivery quote but lets prepaid continue", () => {
    expect(getCheckoutSubmitState({ ...base, hasShippingQuote: false }).disabled).toBe(true);
    expect(
      getCheckoutSubmitState({ ...base, hasShippingQuote: false, paymentMode: "PREPAID" }).disabled,
    ).toBe(false);
  });

  it("leaves an incomplete pincode to field validation", () => {
    expect(
      getCheckoutSubmitState({ ...base, pincodeComplete: false, hasShippingQuote: false }).disabled,
    ).toBe(false);
  });
});

describe("findMatchingSavedAddress", () => {
  const saved = [
    {
      id: "addr_1",
      fullName: "Asha Rao",
      phone: "9876543210",
      line1: "12 MG Road",
      line2: null,
      city: "Bengaluru",
      state: "Karnataka",
      pincode: "560001",
    },
  ];

  it("reuses an identical saved address instead of creating a duplicate", () => {
    expect(
      findMatchingSavedAddress(saved, {
        fullName: " asha  rao ",
        phone: "9876543210",
        line1: "12 MG Road",
        city: "Bengaluru",
        state: "Karnataka",
        pincode: "560001",
      })?.id,
    ).toBe("addr_1");
  });

  it("returns undefined for a different address", () => {
    expect(
      findMatchingSavedAddress(saved, {
        fullName: "Asha Rao",
        phone: "9876543210",
        line1: "14 MG Road",
        city: "Bengaluru",
        state: "Karnataka",
        pincode: "560001",
      }),
    ).toBeUndefined();
  });
});

describe("shouldRedirectPaymentToLogin", () => {
  const base = { isReady: true, orderId: "ord_1" };

  it("does NOT redirect a signed-in customer (regression: inverted guard)", () => {
    expect(
      shouldRedirectPaymentToLogin({ ...base, accessToken: "tok", sessionStatus: "authenticated" }),
    ).toBe(false);
  });

  it("redirects a guest once the session check has finished", () => {
    expect(shouldRedirectPaymentToLogin({ ...base, accessToken: null, sessionStatus: "guest" })).toBe(true);
  });

  it("waits while the session is still being restored", () => {
    expect(shouldRedirectPaymentToLogin({ ...base, accessToken: null, sessionStatus: "checking" })).toBe(false);
  });

  it("does nothing without an order id or router", () => {
    expect(
      shouldRedirectPaymentToLogin({ isReady: true, orderId: null, accessToken: null, sessionStatus: "guest" }),
    ).toBe(false);
    expect(
      shouldRedirectPaymentToLogin({ isReady: false, orderId: "o", accessToken: null, sessionStatus: "guest" }),
    ).toBe(false);
  });
});

describe("PRICE_CHANGED handling", () => {
  const priceChanged = () =>
    new ApiError("PRICE_CHANGED", "Prices changed", 409, {
      items: [
        { variantId: "var_1", previousPricePaise: 10000, currentPricePaise: 12000 },
        { variantId: 42, previousPricePaise: "x" },
      ],
    });

  it("is recognised by code, shows the customer copy and is not retried with the same keys", () => {
    const err = priceChanged();
    expect(isPriceChangedError(err)).toBe(true);
    expect(isPriceChangedError(new ApiError("CONFLICT", "x", 409))).toBe(false);
    expect(getApiErrorMessage(err)).toBe(
      "Some prices in your cart changed. Please review the updated total.",
    );
    expect(isRetryableCheckoutError(err)).toBe(false);
  });

  it("reads well-formed details.items only", () => {
    expect(getPriceChangedItems(priceChanged())).toEqual([
      { variantId: "var_1", previousPricePaise: 10000, currentPricePaise: 12000 },
    ]);
    expect(getPriceChangedItems(new ApiError("PRICE_CHANGED", "x", 409))).toEqual([]);
    expect(getPriceChangedItems(validation())).toEqual([]);
  });

  it("reloads the re-priced cart and re-requests the quote", async () => {
    const repriced = { id: "cart_1", subtotal: 12000 };
    const setCart = vi.fn();
    const requote = vi.fn();
    await expect(
      refreshAfterPriceChange({ loadCart: async () => repriced, setCart, requote }),
    ).resolves.toBe(true);
    expect(setCart).toHaveBeenCalledWith(repriced);
    expect(requote).toHaveBeenCalledOnce();
  });

  it("never throws when the cart reload fails, and still re-quotes", async () => {
    const setCart = vi.fn();
    const requote = vi.fn();
    await expect(
      refreshAfterPriceChange({
        loadCart: () => Promise.reject(new TypeError("Failed to fetch")),
        setCart,
        requote,
      }),
    ).resolves.toBe(false);
    expect(setCart).not.toHaveBeenCalled();
    expect(requote).toHaveBeenCalledOnce();
  });
});

describe("delivery switched off", () => {
  const off: CheckoutSubmitStateInput = {
    submitting: false,
    configAvailable: true,
    belowMinOrder: false,
    blockedLocalDelivery: false,
    pincodeComplete: false,
    shippingQuoteLoading: false,
    hasShippingQuote: false,
    paymentMode: "PREPAID",
    deliveryEnabled: false,
  };

  it("never waits for a delivery quote", () => {
    expect(getCheckoutSubmitState(off)).toMatchObject({ disabled: false, label: "Place Order — Pay Online" });
    // A quote request still in flight when the switch flipped must not leave the button stuck.
    expect(
      getCheckoutSubmitState({ ...off, shippingQuoteLoading: true, blockedLocalDelivery: true, paymentMode: "COD" })
        .disabled,
    ).toBe(false);
  });

  it("still blocks on submit, settings, minimum order and a captured payment", () => {
    expect(getCheckoutSubmitState({ ...off, submitting: true }).disabled).toBe(true);
    expect(getCheckoutSubmitState({ ...off, configAvailable: false }).disabled).toBe(true);
    expect(getCheckoutSubmitState({ ...off, belowMinOrder: true }).disabled).toBe(true);
  });

  it("waits for the quote again when the field is missing or true", () => {
    expect(getCheckoutSubmitState({ ...off, pincodeComplete: true, shippingQuoteLoading: true, deliveryEnabled: true }).disabled).toBe(true);
    expect(getCheckoutSubmitState({ ...off, pincodeComplete: true, shippingQuoteLoading: true, deliveryEnabled: undefined }).disabled).toBe(true);
  });

  const none = { selfDeliveryChargePaise: 0 };

  it("shows the backend cart total and ignores a stale quote", () => {
    expect(resolveCheckoutTotalPaise({ ...none, deliveryEnabled: false, cartTotalPaise: 50_000, quotedShippingPaise: 6_000 })).toBe(50_000);
    expect(resolveCheckoutTotalPaise({ ...none, deliveryEnabled: true, cartTotalPaise: 50_000, quotedShippingPaise: 6_000 })).toBe(56_000);
    expect(resolveCheckoutTotalPaise({ ...none, deliveryEnabled: true, cartTotalPaise: 50_000, quotedShippingPaise: null })).toBe(50_000);
  });

  it("adds the owner's own charge to the total, and only while delivery is off", () => {
    const base = { cartTotalPaise: 100_000, quotedShippingPaise: 6_000, selfDeliveryChargePaise: 5_000 };
    expect(resolveCheckoutTotalPaise({ ...base, deliveryEnabled: false })).toBe(105_000);
    expect(resolveCheckoutTotalPaise({ ...base, deliveryEnabled: true })).toBe(106_000);
  });

  it("sends the owner's charge the customer was shown", () => {
    expect(buildDeliveryQuoteFields({ deliveryEnabled: false, selfDeliveryChargePaise: 5_000 }, null)).toEqual({
      shippingChargePaise: 5_000,
    });
  });

  it("sends only the zero charge the customer was shown, so a later charge is refused", () => {
    const quote = { selectedShippingProvider: "DELHIVERY" as const, shippingCharge: 6_000, courierCompanyId: 7 };
    expect(buildDeliveryQuoteFields({ ...none, deliveryEnabled: false }, quote)).toEqual({ shippingChargePaise: 0 });
    expect(buildDeliveryQuoteFields({ ...none, deliveryEnabled: true }, quote)).toEqual({
      selectedShippingProvider: "DELHIVERY",
      shippingChargePaise: 6_000,
      courierCompanyId: 7,
    });
  });
});

describe("switch flipped while checkout is open", () => {
  const terms = (deliveryEnabled: boolean, selfDeliveryChargePaise = 0) => ({ deliveryEnabled, selfDeliveryChargePaise });
  const reading = (deliveryEnabled: boolean, configAvailable = true, charge = 0) => async () => ({
    ...terms(deliveryEnabled, charge),
    configAvailable,
  });

  it("reports a flip in either direction", async () => {
    await expect(haveDeliveryTermsChanged(terms(true), reading(false))).resolves.toBe(true);
    await expect(haveDeliveryTermsChanged(terms(false), reading(true))).resolves.toBe(true);
    await expect(haveDeliveryTermsChanged(terms(true), reading(true))).resolves.toBe(false);
  });

  it("reports an edited delivery charge", async () => {
    await expect(haveDeliveryTermsChanged(terms(false, 5_000), reading(false, true, 8_000))).resolves.toBe(true);
    await expect(haveDeliveryTermsChanged(terms(false, 5_000), reading(false, true, 5_000))).resolves.toBe(false);
  });

  it("never blocks the order when settings are unavailable, failing or slow", async () => {
    // Unreachable settings read deliveryEnabled: true, which must not look like "switched on".
    await expect(haveDeliveryTermsChanged(terms(false), reading(true, false))).resolves.toBe(false);
    await expect(haveDeliveryTermsChanged(terms(true), () => Promise.reject(new Error("down")))).resolves.toBe(false);
    await expect(haveDeliveryTermsChanged(terms(true), () => new Promise(() => undefined), 5)).resolves.toBe(false);
  });

  it("re-reads the settings after a refusal, not after sign-in or server errors", () => {
    expect(shouldRecheckDeliverySwitch(new ApiError("DELIVERY_DISABLED", "x", 409))).toBe(true);
    expect(shouldRecheckDeliverySwitch(validation())).toBe(true);
    expect(shouldRecheckDeliverySwitch(new ApiError("UNAUTHORISED", "x", 401))).toBe(false);
    expect(shouldRecheckDeliverySwitch(timeout())).toBe(false);
    expect(shouldRecheckDeliverySwitch(new ApiError("INTERNAL_ERROR", "x", 500))).toBe(false);
  });

  it("does not retry DELIVERY_DISABLED", () => {
    expect(isRetryableCheckoutError(new ApiError("DELIVERY_DISABLED", "x", 409))).toBe(false);
  });

  it("handles PRICE_CHANGED without items: reloads cart and quote, and re-reads the switch", async () => {
    // Delivery came on after the page loaded: a charge now applies and no line price changed.
    const err = new ApiError("PRICE_CHANGED", "x", 409);
    expect(isPriceChangedError(err)).toBe(true);
    expect(getPriceChangedItems(err)).toEqual([]);
    expect(shouldRecheckDeliverySwitch(err)).toBe(true);
    const setCart = vi.fn();
    const requote = vi.fn();
    await expect(refreshAfterPriceChange({ loadCart: async () => "cart", setCart, requote })).resolves.toBe(true);
    expect(setCart).toHaveBeenCalledWith("cart");
    expect(requote).toHaveBeenCalledTimes(1);
  });
});

describe("empty cart", () => {
  const empty = {
    cartSynced: true,
    itemCount: 0,
    submitting: false,
    pendingConfirmation: false,
    outcomeUnknown: false,
  };

  it("replaces the form only for a cart the server confirmed as empty", () => {
    expect(shouldShowEmptyCart(empty)).toBe(true);
    expect(shouldShowEmptyCart({ ...empty, cartSynced: false })).toBe(false);
    expect(shouldShowEmptyCart({ ...empty, itemCount: 1 })).toBe(false);
  });

  it("never hides a payment or an order the customer still has to follow up", () => {
    expect(shouldShowEmptyCart({ ...empty, pendingConfirmation: true })).toBe(false);
    expect(shouldShowEmptyCart({ ...empty, outcomeUnknown: true })).toBe(false);
    expect(shouldShowEmptyCart({ ...empty, submitting: true })).toBe(false);
  });
});

describe("payment service unavailable", () => {
  it("suggests COD only when COD is offered", () => {
    expect(getServiceUnavailableMessage({ deliveryEnabled: true, isCodEnabled: true })).toContain("COD");
    expect(getServiceUnavailableMessage({ deliveryEnabled: true, isCodEnabled: false })).not.toContain("COD");
    expect(getServiceUnavailableMessage({ deliveryEnabled: false, isCodEnabled: true })).not.toContain("COD");
  });
});

describe("saved address prefill", () => {
  const saved: { id: string; isDefault?: boolean }[] = [{ id: "a1" }, { id: "a2", isDefault: true }];

  it("offers the default address, or the first one, on an untouched form", () => {
    expect(pickAddressToPrefill(saved, false)?.id).toBe("a2");
    expect(pickAddressToPrefill([saved[0]], false)?.id).toBe("a1");
    expect(pickAddressToPrefill([], false)).toBeNull();
  });

  it("leaves the address alone once it was typed, picked or already filled in", () => {
    expect(pickAddressToPrefill(saved, true)).toBeNull();
  });
});

describe("checkout phone number", () => {
  it("needs at least ten digits", () => {
    for (const phone of ["98765 4321", "abcdefghij", "", "+91 98765"]) {
      expect(isValidCheckoutPhone(phone)).toBe(false);
    }
    for (const phone of ["9876543210", "+91 98765 43210", "098765-43210"]) {
      expect(isValidCheckoutPhone(phone)).toBe(true);
    }
    expect(isValidCheckoutPhone("9876543210987654")).toBe(false);
  });

  it("is sent in the spelling the address book accepts", () => {
    expect(normalizeCheckoutPhone("+91 98765 43210")).toBe("+919876543210");
    expect(normalizeCheckoutPhone(" 098765-43210 ")).toBe("09876543210");
  });
});
