import { beforeEach, describe, expect, it, vi } from "vitest";

import "./test/mini-dom";

const { getCart } = vi.hoisted(() => ({ getCart: vi.fn() }));
vi.mock("@/lib/cart-api", () => ({ getCart, mergeCart: vi.fn() }));

const refuse = () => {
  throw new DOMException("full", "QuotaExceededError");
};
const cart = {
  id: "c1", items: [{ id: "l1", variantId: "v1", quantity: 2 }], subtotal: 100, discountAmount: 0, total: 100, coupon: null,
  meta: { isGuest: true, reservationExpiresAt: null, reservedItemCount: 0 },
};

describe.each<[string, unknown]>([
  ["is full", { getItem: () => null, setItem: refuse, removeItem: refuse }],
  ["is switched off", null],
  ["may not be read", { getItem: refuse, setItem: refuse, removeItem: refuse }],
])("a shop visit when the browser storage %s (P6-7)", (_name, localStorage) => {
  beforeEach(() => {
    vi.resetModules();
    Object.defineProperty(globalThis, "localStorage", { value: localStorage, configurable: true });
    Object.assign(window, { localStorage });
    getCart.mockReset().mockResolvedValue(cart);
  });

  it("still shows the cart the server holds", async () => {
    const { syncCartFromServer } = await import("@/lib/cart-sync");
    const { useCartStore } = await import("@/stores/cart");
    await syncCartFromServer(null);
    expect(getCart).toHaveBeenCalledTimes(1);
    expect(useCartStore.getState()).toMatchObject({ isServerSynced: true, items: cart.items });
    useCartStore.getState().clearCart();
    expect(useCartStore.getState().items).toEqual([]);
  });

  it("still keeps favourites for this visit", async () => {
    const { useWishlistStore } = await import("@/stores/wishlist");
    useWishlistStore.getState().toggleItem("rice", true);
    expect([...useWishlistStore.getState().items]).toEqual(["rice"]);
  });
});
