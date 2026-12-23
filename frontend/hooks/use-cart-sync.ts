"use client";

import { useEffect } from "react";
import { syncCartFromServer } from "@/lib/cart-sync";
import { useAuthStore } from "@/stores/auth";

/**
 * Whether it is known who is using the page. After a page load the cookie sign-in takes a moment;
 * a cart request sent before that has no token and is answered with a guest's empty cart.
 */
export function useSessionKnown(): boolean {
  return useAuthStore((s) => s.accessToken !== null || s.storefrontSessionStatus !== "checking");
}

export function useCartSync(options?: { resyncKey?: unknown }) {
  const accessToken = useAuthStore((s) => s.accessToken);
  const sessionKnown = useSessionKnown();
  const resyncKey = options?.resyncKey;

  useEffect(() => {
    if (!sessionKnown) return;
    let cancelled = false;
    void syncCartFromServer(accessToken, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [accessToken, sessionKnown, resyncKey]);
}
