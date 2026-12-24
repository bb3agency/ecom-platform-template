import { createElement } from "react";
import { expect, it, vi } from "vitest";

import { mount } from "@/lib/test/mini-dom";

/** Theme test: the order page belongs to each client and is not synced, and neither is this file. */
const { getMyOrder } = vi.hoisted(() => ({ getMyOrder: vi.fn() }));
vi.mock("@/lib/orders-api", () => ({ getMyOrder, cancelMyOrder: vi.fn(), createReturnRequest: vi.fn() }));
vi.mock("@/stores/auth", () => ({
  useAuthStore: Object.assign((select: (state: unknown) => unknown) => select({ accessToken: "t" }), { getState: () => ({ accessToken: "t" }) }),
}));
vi.mock("@/components/providers/StoreConfigProvider", () => ({ useStoreConfig: () => ({ returnsEnabled: true, deliveryEnabled: true }) }));
vi.mock("@/components/product/OrderReviewPrompt", () => ({ OrderReviewPrompt: () => null }));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "o1" }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("next/link", () => ({ default: ({ children }: { children: React.ReactNode }) => createElement("a", {}, children) }));

import AccountOrderDetailPage from "@/app/(account)/orders/[id]/page";

it("shows tracking times in the shop's date format, whatever language the browser is set to", async () => {
  getMyOrder.mockResolvedValue({
    id: "o1",
    orderNumber: "N-1",
    status: "SHIPPED",
    paymentMode: "COD",
    shippingAddress: { fullName: "Asha", phone: "9", line1: "1", city: "Kochi", state: "Kerala", pincode: "682001" },
    subtotal: 1000,
    shippingCharge: 0,
    discountAmount: 0,
    total: 1000,
    createdAt: "2026-12-20T08:00:00",
    deliveryEnabled: true,
    items: [],
    shipment: {
      status: "IN_TRANSIT",
      provider: "DELHIVERY",
      awb: "A1",
      events: [{ status: "In transit", description: "Left the hub", location: "Hyderabad", occurredAt: "2026-12-23T08:15:17" }],
    },
  });
  // The tests' own language is English (US).
  const page = await mount(AccountOrderDetailPage, {});
  expect(page.text()).toMatch(/23 Dec 2026, 8:15\sam · Hyderabad/);
  await page.unmount();
});
