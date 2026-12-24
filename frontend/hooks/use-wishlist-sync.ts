"use client";

import { useEffect } from "react";
import { useAuthStore } from "@/stores/auth";
import { useWishlistStore } from "@/stores/wishlist";
import { getWishlist } from "@/lib/wishlist-api";
import { mergeGuestWishlistAfterAuth } from "@/lib/post-auth-wishlist-merge";
import { useStoreConfig } from "@/components/providers/StoreConfigProvider";

/** Resolves when no change to the account's list is on its way to the server. */
function savesAnswered(): Promise<void> {
  return new Promise((resolve) => {
    if (useWishlistStore.getState().savesPending === 0) return resolve();
    const stop = useWishlistStore.subscribe((state) => {
      if (state.savesPending > 0) return;
      stop();
      resolve();
    });
  });
}

export function useWishlistSync() {
  const { wishlistEnabled } = useStoreConfig();
  const accessToken = useAuthStore((s) => s.accessToken);
  const setItems = useWishlistStore((s) => s.setItems);
  const clear = useWishlistStore((s) => s.clear);

  useEffect(() => {
    if (!wishlistEnabled) {
      clear();
      return;
    }

    // Guests keep their locally-saved favourites (persisted in localStorage);
    // they merge into the account on login. Do NOT clear here — clearing only
    // happens on explicit sign-out. (Logged-out ≠ wipe the guest's favourites.)
    if (!accessToken) {
      return;
    }
    const token = accessToken;

    let cancelled = false;

    async function sync() {
      try {
        // Push any guest-saved favourites into the account, then load the
        // server wishlist as the source of truth for the signed-in session.
        await mergeGuestWishlistAfterAuth(token);
        for (let read = 0; read < 3 && !cancelled; read += 1) {
          const { savesDone } = useWishlistStore.getState();
          const wishlist = await getWishlist(token, { limit: 100 });
          if (cancelled) return;
          const now = useWishlistStore.getState();
          if (now.savesPending === 0 && now.savesDone === savesDone) {
            const items = Array.isArray(wishlist.items) ? wishlist.items : [];
            setItems(items.map((i) => i.product.id));
            return;
          }
          // A heart clicked meanwhile may be missing from this answer, so what is shown stays.
          // The list is read again once that change is saved.
          await savesAnswered();
        }
      } catch {
        // Ignore failure, retain local state
      }
    }

    void sync();

    return () => {
      cancelled = true;
    };
  }, [accessToken, setItems, clear, wishlistEnabled]);
}
