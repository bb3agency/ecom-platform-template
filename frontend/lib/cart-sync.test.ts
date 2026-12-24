import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import "./test/browser-storage";
import type { Cart, CartLineItem } from "@/types/cart";

const getCart = vi.fn();
const mergeCart = vi.fn();
vi.mock("@/lib/cart-api", () => ({
  getCart: (...args: unknown[]) => getCart(...args),
  mergeCart: (...args: unknown[]) => mergeCart(...args),
}));

import { useCartSync } from "@/hooks/use-cart-sync";
import { ApiError } from "@/lib/api";
import { syncCartFromServer } from "@/lib/cart-sync";
import { mergeGuestCartAfterAuth } from "@/lib/post-auth-cart-merge";
import { useAuthStore } from "@/stores/auth";
import { useCartStore } from "@/stores/cart";
import { useToastStore } from "@/stores/toast";

function cart(id: string, quantities: number[]): Cart {
  const items: CartLineItem[] = quantities.map((quantity, i) => ({
    id: `line_${i}`,
    variantId: `v_${i}`,
    lineTotal: 100 * quantity,
    priceSnapshot: 100,
    quantity,
    variant: { id: `v_${i}`, name: "500 g", sku: `S${i}`, price: 100 },
  }));
  return {
    id,
    items,
    subtotal: 0,
    discountAmount: 0,
    total: 0,
    coupon: null,
    meta: { isGuest: false, reservationExpiresAt: null, reservedItemCount: 0 },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const store = () => useCartStore.getState();
const toasts = () => useToastStore.getState().toasts;

describe("cart sync", () => {
  beforeEach(() => {
    getCart.mockReset();
    mergeCart.mockReset();
    store().clearCart();
    useToastStore.getState().clear();
  });

  it("stores the server cart and marks it as synced", async () => {
    getCart.mockResolvedValue(cart("a", [2]));
    await syncCartFromServer("tok");
    expect(store().items).toHaveLength(1);
    expect(store().isServerSynced).toBe(true);
    expect(toasts()).toHaveLength(0);
  });

  it("tells the shopper when the cart could not be refreshed, and keeps it", async () => {
    store().setCart(cart("a", [2]));
    getCart.mockRejectedValue(new TypeError("Failed to fetch"));
    // Header and cart page both sync: one message, not two.
    await Promise.all([syncCartFromServer(null), syncCartFromServer(null)]);
    expect(store().items).toHaveLength(1);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ variant: "warning" });
    expect(toasts()[0]?.message).toContain("could not refresh your cart");
  });

  it("stays quiet for an empty guest cart, a superseded read and an ended session", async () => {
    getCart.mockRejectedValue(new TypeError("Failed to fetch"));
    await syncCartFromServer(null);
    store().setCart(cart("a", [1]));
    await syncCartFromServer("tok", () => true);
    getCart.mockRejectedValue(new ApiError("UNAUTHORISED", "no", 401));
    await syncCartFromServer("tok");
    expect(toasts()).toHaveLength(0);
  });

  it("notes that an empty guest cart could not be read either, so the page can offer to try again (W8-7)", async () => {
    getCart.mockRejectedValue(new TypeError("Failed to fetch"));
    await syncCartFromServer(null);
    expect(store().syncFailed).toBe(true);
    expect(toasts()).toHaveLength(0);
  });

  it("drops a slow read when the shopper changed the cart meanwhile", async () => {
    const read = deferred<Cart>();
    getCart.mockReturnValue(read.promise);
    const syncing = syncCartFromServer("tok");
    store().setCart(cart("a", [5]));
    read.resolve(cart("a", [1]));
    await syncing;
    expect(store().items[0]?.quantity).toBe(5);
  });

  it("does not bring back the items of a placed order", async () => {
    store().setCart(cart("a", [5]));
    const read = deferred<Cart>();
    getCart.mockReturnValue(read.promise);
    const syncing = syncCartFromServer("tok");
    store().clearCart();
    read.resolve(cart("a", [5]));
    await syncing;
    expect(store().items).toEqual([]);
  });
});

describe("guest cart merge", () => {
  beforeEach(() => {
    getCart.mockReset();
    mergeCart.mockReset();
    store().clearCart();
    useToastStore.getState().clear();
  });

  it("shows the merged cart, even when an older read lands afterwards", async () => {
    const read = deferred<Cart>();
    getCart.mockReturnValue(read.promise);
    const syncing = syncCartFromServer("tok");
    mergeCart.mockResolvedValue(cart("user", [1, 1]));
    await mergeGuestCartAfterAuth("tok");
    expect(store().items).toHaveLength(2);
    read.resolve(cart("user", [1]));
    await syncing;
    expect(store().items).toHaveLength(2);
  });

  it("ignores a merge that finishes after logout cleared the cart", async () => {
    const merge = deferred<Cart>();
    mergeCart.mockReturnValue(merge.promise);
    const merging = mergeGuestCartAfterAuth("tok");
    store().clearCart();
    merge.resolve(cart("user", [1]));
    await merging;
    expect(store().items).toEqual([]);
  });

  describe("when the cart is written while the merge runs (F9-3)", () => {
    const signIn = (accessToken: string | null) => useAuthStore.setState({ accessToken });
    /** A merge for "tok" that answers after `meanwhile`. */
    async function mergeDuring(meanwhile: () => void) {
      signIn("tok");
      const merge = deferred<Cart>();
      mergeCart.mockReturnValue(merge.promise);
      const merging = mergeGuestCartAfterAuth("tok");
      meanwhile();
      merge.resolve(cart("user", [1, 1]));
      await merging;
      await settle();
    }
    afterEach(() => signIn(null));

    it("reads the cart once more, so the merged lines are shown", async () => {
      getCart.mockResolvedValue(cart("user", [1, 1]));
      // The answer of the coupon reset at checkout: the cart as it was before the merge.
      await mergeDuring(() => store().setCart(cart("user", [])));
      expect(getCart.mock.calls).toEqual([["tok"]]);
      expect(store().items).toHaveLength(2);
      expect(store().isServerSynced).toBe(true);
    });

    it("leaves the cart of a visitor who has signed out meanwhile alone", async () => {
      await mergeDuring(() => {
        signIn(null);
        store().clearCart();
        store().setCart(cart("guest", [3]));
      });
      expect(getCart).not.toHaveBeenCalled();
      expect(store().cart?.id).toBe("guest");
    });

    it("reads only the cart of the account that is signed in now", async () => {
      getCart.mockResolvedValue(cart("other", [4]));
      await mergeDuring(() => {
        store().clearCart();
        signIn("other-tok");
      });
      expect(getCart.mock.calls).toEqual([["other-tok"]]);
      expect(store().cart?.id).toBe("other");
    });

    it("drops that read when the customer signs out before it answers", async () => {
      const read = deferred<Cart>();
      getCart.mockReturnValue(read.promise);
      await mergeDuring(() => store().setCart(cart("user", [])));
      signIn(null);
      read.resolve(cart("user", [1, 1]));
      await settle();
      expect(store().items).toEqual([]);
    });
  });

  it("reports a failed merge once, and only when guest items were added", async () => {
    mergeCart.mockRejectedValue(new ApiError("INSUFFICIENT_STOCK", "x", 409));
    await mergeGuestCartAfterAuth("tok");
    expect(toasts()).toHaveLength(0);
    store().markPendingMerge();
    await mergeGuestCartAfterAuth("tok");
    expect(toasts()).toHaveLength(1);
    expect(store().pendingMerge).toBe(false);
  });
});

describe("the first cart read of a page load (W8-1)", () => {
  /** The customer's cart for the token, a guest's empty one without it. */
  const serve = async (token: string | null) => (token ? cart("customer", [2]) : cart("guest", []));
  const Header = () => {
    useCartSync();
    return null;
  };
  type Session = Partial<ReturnType<typeof useAuthStore.getState>>;
  /** A reload with one line saved in the browser, before the cookie sign-in has answered. */
  async function reload(session: Session) {
    getCart.mockReset().mockImplementation(serve);
    useAuthStore.setState({ accessToken: null, user: null, storefrontSessionStatus: "checking", ...session });
    useCartStore.setState({ cart: cart("customer", [1]), items: cart("customer", [1]).items, isServerSynced: false });
    return mount(Header, {});
  }
  const change = async (session: Session) => {
    await act(async () => useAuthStore.setState(session));
    await settle();
  };

  it("waits for the sign-in check, so a customer's saved lines are never replaced by a guest's cart", async () => {
    const page = await reload({});
    expect(getCart).not.toHaveBeenCalled();
    expect(store().items).toHaveLength(1);
    expect(store().isServerSynced).toBe(false);

    await change({ accessToken: "tok", storefrontSessionStatus: "authenticated" });
    expect(getCart.mock.calls).toEqual([["tok"]]);
    expect(store().items[0]?.quantity).toBe(2);
    await page.unmount();
  });

  it("reads a visitor's cart once the check has found nobody", async () => {
    const page = await reload({});
    await change({ storefrontSessionStatus: "guest" });
    expect(getCart.mock.calls).toEqual([[null]]);
    expect(store().isServerSynced).toBe(true);
    await page.unmount();
  });

  it("does not wait while a signed-in customer's profile is loaded again", async () => {
    const page = await reload({ accessToken: "tok" });
    expect(getCart.mock.calls).toEqual([["tok"]]);
    await page.unmount();
  });
});
