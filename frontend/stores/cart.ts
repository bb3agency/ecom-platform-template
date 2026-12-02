"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Cart, CartLineItem } from "@/types/cart";
import { STORAGE_PREFIX } from "@/lib/constants";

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
  setCart: (cart: Cart | null) => void;
  setItems: (items: CartLineItem[]) => void;
  clearCart: () => void;
  /** Called after login — Tier 6 wires POST /cart/merge */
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
      // Every caller of setCart is handling a real server cart response, so this is the
      // one place that marks the rehydrated snapshot as superseded.
      setCart: (cart) =>
        set({ cart, items: cart?.items ?? [], isServerSynced: true }),
      setItems: (items) => set({ items }),
      clearCart: () =>
        set({ cart: null, items: [], pendingMerge: false, isServerSynced: false }),
      markPendingMerge: () => set({ pendingMerge: true }),
      clearPendingMerge: () => set({ pendingMerge: false }),
    }),
    {
      name: `${STORAGE_PREFIX}-cart`,
      version: 2,
      // `isServerSynced` is session state, not cart data — persisting it would defeat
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
