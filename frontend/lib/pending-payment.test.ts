import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import {
  clearPendingConfirmation,
  clearPendingPayment,
  confirmPendingPayment,
  isConfirmationRefused,
  loadPendingConfirmation,
  loadPendingPayment,
  resolvePaymentPageView,
  savePendingConfirmation,
  savePendingPayment,
  type PendingPayment,
  type PendingPrepaidConfirmation,
} from "@/lib/pending-payment";

const payment: PendingPayment = {
  orderId: "o1",
  razorpayPaymentId: "pay_1",
  razorpaySignature: "sig",
  verifyKey: "key-1",
};
const unpaid = { status: "PENDING_PAYMENT", paymentMode: "PREPAID" };
const retry = { delaysMs: [0, 0], sleep: async () => undefined };

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

describe("payment page after a payment was made", () => {
  it("never offers a second payment while the first is unconfirmed", () => {
    expect(resolvePaymentPageView(unpaid, payment)).toBe("confirming");
    expect(resolvePaymentPageView({ ...unpaid, status: "PAYMENT_FAILED" }, payment)).toBe("confirming");
  });

  it("offers payment only when nothing was paid", () => {
    expect(resolvePaymentPageView(unpaid, null)).toBe("pay");
    expect(resolvePaymentPageView({ ...unpaid, status: "CONFIRMED" }, payment)).toBe("closed");
    expect(resolvePaymentPageView({ ...unpaid, paymentMode: "COD" }, null)).toBe("cod");
  });

  it("still knows about the payment after a reload", () => {
    const storage = memoryStorage();
    savePendingPayment(payment, storage);
    expect(loadPendingPayment("o1", storage)).toEqual(payment);
    expect(loadPendingPayment("o2", storage)).toBeNull();
    clearPendingPayment("o1", storage);
    expect(loadPendingPayment("o1", storage)).toBeNull();
  });

  it("ignores a damaged or foreign record", () => {
    const storage = memoryStorage();
    storage.setItem("pending-payment:o1", "{oops");
    expect(loadPendingPayment("o1", storage)).toBeNull();
    storage.setItem("pending-payment:o1", JSON.stringify({ ...payment, orderId: "o2" }));
    expect(loadPendingPayment("o1", storage)).toBeNull();
  });
});

describe("confirmPendingPayment", () => {
  it("sends the same key on every attempt, across separate checks", async () => {
    const keys: string[] = [];
    const verify = async (p: PendingPayment) => {
      keys.push(p.verifyKey);
      throw new ApiError("INTERNAL_ERROR", "x", 502);
    };
    const loadOrder = async () => unpaid;
    expect(await confirmPendingPayment(payment, { verify, loadOrder, retry })).toEqual({ kind: "unconfirmed" });
    await confirmPendingPayment(payment, { verify, loadOrder, retry });
    expect(keys).toEqual(Array(6).fill("key-1"));
  });

  it("stays unconfirmed when verify is refused or the order cannot be read", async () => {
    const verify = async () => {
      throw new ApiError("PAYMENT_VERIFICATION_FAILED", "Invalid payment signature", 401);
    };
    expect(await confirmPendingPayment(payment, { verify, loadOrder: async () => unpaid, retry })).toEqual({
      kind: "unconfirmed",
    });
    const offline = async (): Promise<typeof unpaid> => {
      throw new TypeError("Failed to fetch");
    };
    expect(await confirmPendingPayment(payment, { verify, loadOrder: offline, retry })).toEqual({
      kind: "unconfirmed",
    });
  });

  it("reports the real order when a webhook settled it first", async () => {
    const cancelled = { status: "CANCELLED", paymentMode: "PREPAID" };
    const result = await confirmPendingPayment(payment, {
      verify: async () => {
        throw new ApiError("CONFLICT", "x", 409);
      },
      loadOrder: async () => cancelled,
      retry,
    });
    expect(result).toEqual({ kind: "settled", order: cancelled });
  });

  it("does not read the order when verify is accepted", async () => {
    const loadOrder = vi.fn(async () => unpaid);
    expect(await confirmPendingPayment(payment, { verify: async () => ({}), loadOrder, retry })).toEqual({
      kind: "accepted",
    });
    expect(loadOrder).not.toHaveBeenCalled();
  });
});

describe("checkout payment that is not confirmed yet", () => {
  const pending: PendingPrepaidConfirmation = {
    userId: "u1",
    input: {
      checkoutSessionId: "checkout:1",
      razorpayOrderId: "order_1",
      razorpayPaymentId: "pay_1",
      razorpaySignature: "sig",
    },
    confirmKey: "key-1",
  };

  it("is still known after a reload, with the same key", () => {
    const storage = memoryStorage();
    savePendingConfirmation(pending, storage);
    expect(loadPendingConfirmation("u1", storage)).toEqual(pending);
    clearPendingConfirmation("u1", storage);
    expect(loadPendingConfirmation("u1", storage)).toBeNull();
  });

  it("is not shown to another customer in the same tab", () => {
    const storage = memoryStorage();
    savePendingConfirmation(pending, storage);
    expect(loadPendingConfirmation("u2", storage)).toBeNull();
  });

  it("ignores a damaged record", () => {
    const storage = memoryStorage();
    storage.setItem("pending-checkout:u1", "{oops");
    expect(loadPendingConfirmation("u1", storage)).toBeNull();
    storage.setItem("pending-checkout:u1", JSON.stringify({ ...pending, input: { razorpayOrderId: "order_1" } }));
    expect(loadPendingConfirmation("u1", storage)).toBeNull();
  });

  it("is dropped only when the backend refuses it for good", () => {
    expect(isConfirmationRefused(new ApiError("NOT_FOUND", "x", 404))).toBe(true);
    expect(isConfirmationRefused(new ApiError("PAYMENT_VERIFICATION_FAILED", "x", 401))).toBe(true);
    for (const error of [
      new TypeError("Failed to fetch"),
      new ApiError("REQUEST_TIMEOUT", "x", 408),
      new ApiError("INTERNAL_ERROR", "x", 503),
      new ApiError("RATE_LIMIT_EXCEEDED", "x", 429),
      new ApiError("UNAUTHORISED", "x", 401),
      new ApiError("CONFLICT", "x", 409, { hintKey: "request_in_progress" }),
      new Error("boom"),
    ]) {
      expect(isConfirmationRefused(error)).toBe(false);
    }
  });
});
