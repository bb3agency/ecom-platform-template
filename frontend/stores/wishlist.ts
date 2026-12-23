"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { STORAGE_PREFIX } from "@/lib/constants";
import { safeStorage } from "@/lib/safe-storage";
import { useAuthStore } from "@/stores/auth";

const STORAGE_KEY = `${STORAGE_PREFIX}-wishlist`;

interface WishlistState {
  items: Set<string>;
  /** Products added while signed out and not sent to an account yet (lib/post-auth-wishlist-merge.ts). */
  guestAdded: string[];
  /**
   * Changes to the account's list: on their way to the server, and answered since the page
   * loaded (lib/wishlist-api.ts counts them). A list read meanwhile may not have them yet, so
   * useWishlistSync drops it. Never persisted.
   */
  savesPending: number;
  savesDone: number;
  startSave: () => void;
  endSave: () => void;
  toggleItem: (productId: string, inWishlist: boolean) => void;
  setItems: (productIds: string[]) => void;
  clearGuestAdded: (productIds: string[]) => void;
  clear: () => void;
}

export const useWishlistStore = create<WishlistState>()(
  persist(
    (set) => ({
      items: new Set<string>(),
      guestAdded: [],
      savesPending: 0,
      savesDone: 0,
      startSave: () => set((state) => ({ savesPending: state.savesPending + 1 })),
      endSave: () => set((state) => ({ savesPending: state.savesPending - 1, savesDone: state.savesDone + 1 })),
      toggleItem: (productId, inWishlist) =>
        set((state) => {
          const next = new Set(state.items);
          if (inWishlist) {
            next.add(productId);
          } else {
            next.delete(productId);
          }
          const guestAdded = state.guestAdded.filter((id) => id !== productId);
          if (inWishlist && !useAuthStore.getState().accessToken) guestAdded.push(productId);
          return { items: next, guestAdded };
        }),
      setItems: (productIds) => set({ items: new Set(productIds) }),
      clearGuestAdded: (productIds) =>
        set((state) => ({ guestAdded: state.guestAdded.filter((id) => !productIds.includes(id)) })),
      clear: () => set({ items: new Set<string>(), guestAdded: [] }),
    }),
    {
      name: STORAGE_KEY,
      partialize: (state) => ({ items: state.items, guestAdded: state.guestAdded }),
      storage: {
        getItem: (name) => {
          const str = safeStorage.getItem(name);
          if (!str) return null;
          const { state } = JSON.parse(str);
          // A list saved before `guestAdded` existed may be a guest's: send it once.
          const guestAdded = state.guestAdded ?? state.items;
          return { state: { ...state, items: new Set(state.items), guestAdded } };
        },
        setItem: (name, value) => {
          const state = { ...value.state, items: Array.from(value.state.items) };
          safeStorage.setItem(name, JSON.stringify({ state }));
        },
        removeItem: (name) => safeStorage.removeItem(name),
      },
    },
  ),
);

// Another tab saved its list: take it over, so the next change here adds to it instead of
// writing this tab's older list over it.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY) void useWishlistStore.persist.rehydrate();
  });
}
