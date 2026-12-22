"use client";

import { useEffect } from "react";
import { syncCartFromServer } from "@/lib/cart-sync";
import { useAuthStore } from "@/stores/auth";

export function useCartSync(options?: { resyncKey?: unknown }) {
  const accessToken = useAuthStore((s) => s.accessToken);
  const resyncKey = options?.resyncKey;

  useEffect(() => {
    let cancelled = false;
    void syncCartFromServer(accessToken, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [accessToken, resyncKey]);
}
