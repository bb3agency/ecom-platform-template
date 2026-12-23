"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { Cart, CartLineItem } from "@/types/cart";
import { STORAGE_PREFIX } from "@/lib/constants";
import { safeStorage } from "@/lib/safe-storage";

interface CartState {
  cart: Cart | null;
  items: CartLineItem[];
  /**
   * False until a cart response from the server has landed in THIS browser session.
   *
   * The cart is deliberately persisted to localStorage (it must survive sessions), but a
   * rehydrated snapshot is only a snapshot: stock, prices and even the lines themselves may
   * have moved on, and a returning shopper could otherwise increment a line for a variant
   * that has since gone to zero. Cart surfaces render rehydrated lines as provisional and
   * refuse mutations until this flips true — which `useCartSync` does on first load.
   * Never persisted (see `partialize`), so it always starts false after a reload.
   */
  isServerSynced: boolean;
  /** The last background `GET /cart` failed; with `isServerSynced` false, offer to try again. */
  syncFailed: boolean;
  setSyncFailed: (syncFailed: boolean) => void;
  /**
   * Counts cart writes (`setCart`, `clearCart`). A background read notes it before it
   * starts and passes it to `applySyncedCart`, so its older snapshot is dropped when a
   * write landed first. Session state, never persisted.
   */
  cartRevision: number;
  setCart: (cart: Cart | null) => void;
  /** Store a background `GET /cart` unless the cart was written since `sinceRevision`. */
  applySyncedCart: (cart: Cart, sinceRevision: number) => void;
  setItems: (items: CartLineItem[]) => void;
  clearCart: () => void;
  /** A guest added items: lib/cart-sync.ts merges them after sign-in (POST /cart/merge). */
  markPendingMerge: () => void;
  clearPendingMerge: () => void;
  pendingMerge: boolean;
}

export const useCartStore = create<CartState>()(
  persist(
    (set) => ({
      cart: null,
      items: [],
      pendingMerge: false,
      isServerSynced: false,
      syncFailed: false,
      setSyncFailed: (syncFailed) => set({ syncFailed }),
      cartRevision: 0,
      // Every caller of setCart is handling a real server cart response, so this is the
      // one place that marks the rehydrated snapshot as superseded.
      setCart: (cart) =>
        set((state) => ({
          cart,
          items: cart?.items ?? [],
          isServerSynced: true,
          cartRevision: state.cartRevision + 1,
        })),
      applySyncedCart: (cart, sinceRevision) =>
        set((state) =>
          state.cartRevision === sinceRevision
            ? { cart, items: cart.items ?? [], isServerSynced: true }
            : state,
        ),
      setItems: (items) => set({ items }),
      clearCart: () =>
        set((state) => ({
          cart: null,
          items: [],
          pendingMerge: false,
          isServerSynced: false,
          cartRevision: state.cartRevision + 1,
        })),
      markPendingMerge: () => set({ pendingMerge: true }),
      clearPendingMerge: () => set({ pendingMerge: false }),
    }),
    {
      name: `${STORAGE_PREFIX}-cart`,
      version: 2,
      storage: createJSONStorage(() => safeStorage),
      // `isServerSynced` (and `cartRevision`) is session state, not cart data — persisting it would defeat
      // the whole point of the stale-snapshot guard.
      partialize: (state) => ({
        cart: state.cart,
        items: state.items,
        pendingMerge: state.pendingMerge,
      }),
      migrate: (persisted, version) => {
        if (version < 2) {
          return { cart: null, items: [], pendingMerge: false };
        }
        return persisted as CartState;
      },
    },
  ),
);
