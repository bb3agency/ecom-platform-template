import { act } from "react";
import { expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import "./test/browser-storage";
import { ApiError } from "@/lib/api";

const api = vi.hoisted(() => ({ getMyOrder: vi.fn(), retryPayment: vi.fn(), verifyPayment: vi.fn() }));
vi.mock("@/lib/orders-api", () => api);
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn(), trackEventOnce: vi.fn() }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("orderId=order-1") }));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("next/script", () => ({ default: () => null }));
vi.mock("@/lib/use-safe-router", () => {
  const router = { push: vi.fn(), replace: vi.fn(), isReady: true };
  return { useSafeRouter: () => router };
});

import CheckoutPaymentPage from "@/app/(storefront)/checkout/payment/page";
import CheckoutSuccessPage from "@/app/(storefront)/checkout/success/page";
import { useAuthStore } from "@/stores/auth";

const tokenOf = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.s`;

it.each([
  ["success", CheckoutSuccessPage, "CONFIRMED"],
  ["payment", CheckoutPaymentPage, "PAYMENT_FAILED"],
])("the %s page does not keep the first customer's order for the second", async (_name, Page, status) => {
  api.getMyOrder.mockImplementation(async (_id: string, token: string) => {
    if (token !== tokenOf("u1")) throw new ApiError("ORDER_NOT_FOUND", "Order not found", 404);
    return { id: "order-1", orderNumber: "N-1", status, paymentMode: "PREPAID", total: 1000, items: [] };
  });
  useAuthStore.setState({ accessToken: tokenOf("u1"), storefrontSessionStatus: "authenticated" });
  const page = await mount(Page, {});
  await settle();
  expect(page.text()).toContain("N-1");

  await act(async () => useAuthStore.setState({ accessToken: tokenOf("u2") }));
  await settle();
  expect(page.text()).not.toContain("N-1");
  await page.unmount();
});

it.each([
  ["asha@example.com", "send you a confirmation email", "follow it under My orders"],
  [null, "follow it under My orders", "confirmation email"],
])("the success page promises an email only to a customer who has an address (%s) (C6-10)", async (email, shown, hidden) => {
  api.getMyOrder.mockResolvedValue({ id: "order-1", orderNumber: "N-1", status: "CONFIRMED", paymentMode: "COD", total: 1000, items: [] });
  useAuthStore.setState({
    accessToken: tokenOf("u1"),
    storefrontSessionStatus: "authenticated",
    user: { id: "u1", email, phone: "9876543210", firstName: "Asha", lastName: "Rao", isVerified: true },
  });
  const page = await mount(CheckoutSuccessPage, {});
  await settle();
  expect(page.text()).toContain(shown);
  expect(page.text()).not.toContain(hidden);
  await page.unmount();
});
