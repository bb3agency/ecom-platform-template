import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";

import { mount, settle } from "./test/mini-dom";
import "./test/browser-storage";
import { ApiError } from "@/lib/api";

const api = vi.hoisted(() => ({
  getMyOrder: vi.fn(),
  retryPayment: vi.fn(),
  verifyPayment: vi.fn(),
}));
vi.mock("@/lib/orders-api", () => api);
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("orderId=order-1") }));
vi.mock("@/lib/use-safe-router", () => {
  const router = { push: vi.fn(), replace: vi.fn(), isReady: true };
  return { useSafeRouter: () => router };
});
vi.mock("next/script", () => ({ default: () => null }));

import CheckoutPaymentPage from "@/app/(storefront)/checkout/payment/page";
import { useAuthStore } from "@/stores/auth";

let openedWith: string[] = [];
let paid: ((response: Record<string, string>) => Promise<void>) | undefined;
let page: Awaited<ReturnType<typeof mount>> | undefined;

beforeEach(() => {
  vi.resetAllMocks();
  openedWith = [];
  vi.stubEnv("NEXT_PUBLIC_RAZORPAY_KEY_ID", "rzp_test_x");
  Object.assign(window, {
    sessionStorage: {
      getItem: () => null,
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => undefined,
    },
    Razorpay: class {
      constructor(options: { key: string; handler: typeof paid }) {
        openedWith.push(options.key);
        paid = options.handler;
      }
      open() {}
    },
  });
  useAuthStore.setState({ accessToken: "token-1", storefrontSessionStatus: "authenticated" });
});
afterEach(async () => page?.unmount());

it("does not offer to pay again after the session is renewed, with browser storage blocked", async () => {
  api.getMyOrder.mockResolvedValue({
    id: "order-1",
    orderNumber: "N-1",
    status: "PAYMENT_FAILED",
    paymentMode: "PREPAID",
    total: 1000,
  });
  api.retryPayment.mockResolvedValue({ amount: 1000, currency: "INR", providerOrderId: "order_rzp" });
  api.verifyPayment.mockRejectedValue(new ApiError("VALIDATION_ERROR", "not yet", 400));

  page = await mount(CheckoutPaymentPage, {});
  await page.click("Pay Now");
  await act(async () => paid?.({ razorpay_payment_id: "pay_1", razorpay_signature: "s" }));
  await settle();
  expect(page.text()).toContain("Confirming your payment");

  await act(async () => useAuthStore.setState({ accessToken: "token-2" }));
  await settle();
  expect(page.text()).toContain("Confirming your payment");
  expect(page.hasButton("Pay Now")).toBe(false);
});

it.each([
  ["rzp_test_rotated", "rzp_test_rotated"],
  [undefined, "rzp_test_x"],
])("opens the payment window with the key of the server (%s) before its own (C6-1)", async (razorpayKeyId, used) => {
  api.getMyOrder.mockResolvedValue({ id: "order-1", orderNumber: "N-1", status: "PAYMENT_FAILED", paymentMode: "PREPAID", total: 1000 });
  api.retryPayment.mockResolvedValue({ amount: 1000, currency: "INR", providerOrderId: "order_rzp", razorpayKeyId });
  page = await mount(CheckoutPaymentPage, {});
  await page.click("Pay Now");
  await settle();
  expect(openedWith).toEqual([used]);
});
