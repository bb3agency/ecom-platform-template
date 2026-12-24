import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  cart: {} as Record<string, unknown>,
}));
vi.mock("@/stores/auth", () => ({
  useAuthStore: Object.assign((select: (s: unknown) => unknown) => select(state.auth), {
    getState: () => state.auth,
  }),
}));
vi.mock("@/stores/cart", () => ({
  useCartStore: Object.assign((select: (s: unknown) => unknown) => select(state.cart), {
    getState: () => state.cart,
  }),
}));
vi.mock("@/components/providers/StoreConfigProvider", async () => {
  const { parsePublicStoreConfig } = await import("@/lib/storefront-settings");
  const config = parsePublicStoreConfig({ deliveryEnabled: true, isCodEnabled: true, minOrderValuePaise: 0 });
  return { useStoreConfig: () => config, useRefreshStoreConfig: () => async () => config };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { CheckoutForm } from "@/components/checkout/CheckoutForm";

const render = () => renderToStaticMarkup(createElement(CheckoutForm));

beforeEach(() => {
  state.auth = {
    accessToken: "token",
    storefrontSessionStatus: "authenticated",
    user: { id: "u1", firstName: "Asha", lastName: "Rao", email: null },
  };
  state.cart = { cart: null, items: [], isServerSynced: true };
});

describe("checkout with an empty cart", () => {
  it("says so and links to the shop instead of offering Place Order", () => {
    const html = render();
    expect(html).toContain("Your cart is empty");
    expect(html).toContain('href="/products"');
    expect(html).not.toContain("Place Order");
  });

  it("shows the form until the server has confirmed the cart", () => {
    state.cart = { ...state.cart, isServerSynced: false };
    expect(render()).not.toContain("Your cart is empty");
  });
});
