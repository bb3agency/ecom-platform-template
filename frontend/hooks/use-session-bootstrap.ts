"use client";

import { useEffect } from "react";
import { restoreAuthSessionFromCookie } from "@/lib/restore-auth-session";
import { mergeGuestCartAfterAuth } from "@/lib/post-auth-cart-merge";
import { useAuthStore } from "@/stores/auth";
import { isAccessTokenUsable } from "@/lib/jwt-utils";

/** Single storefront bootstrap — shared across Header, MainNav, MobileNav. */
let storefrontBootstrapInFlight: Promise<void> | null = null;

/** Waits before asking again when the server gave no clear answer (offline, 429, 5xx). */
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 60_000];

async function runStorefrontSessionBootstrap(): Promise<void> {
  const { accessToken, user, sessionRestoreNonce, setSession, clearSession, setStorefrontSessionStatus } =
    useAuthStore.getState();

  if (accessToken && user && isAccessTokenUsable(accessToken)) {
    setStorefrontSessionStatus("authenticated");
    return;
  }
  // Token is absent, expired or without a profile (another account) — fall through to refresh

  setStorefrontSessionStatus("checking");
  for (let attempt = 0; ; attempt += 1) {
    const result = await restoreAuthSessionFromCookie();
    if (result.ok) {
      setSession(result.accessToken, result.user);
      await mergeGuestCartAfterAuth(result.accessToken);
      return;
    }
    if (hasNewerSession(sessionRestoreNonce)) return;
    if (result.reason !== "timeout") {
      clearSession();
      return;
    }

    // No answer is not a sign-out. Pages stop waiting after the second try; the rest run behind them.
    if (attempt > 0) {
      setStorefrontSessionStatus(useAuthStore.getState().accessToken ? "authenticated" : "guest");
    }
    const delay = RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (hasNewerSession(sessionRestoreNonce)) return;
  }
}

/** True when the customer signed in or out, or another request got a new token, meanwhile. */
function hasNewerSession(nonceAtStart: number): boolean {
  const { accessToken, sessionRestoreNonce, setStorefrontSessionStatus } = useAuthStore.getState();
  if (accessToken && isAccessTokenUsable(accessToken)) {
    setStorefrontSessionStatus("authenticated");
    return true;
  }
  return sessionRestoreNonce !== nonceAtStart;
}

export function bootstrapStorefrontSessionOnce(): Promise<void> {
  if (!storefrontBootstrapInFlight) {
    storefrontBootstrapInFlight = runStorefrontSessionBootstrap().finally(() => {
      storefrontBootstrapInFlight = null;
    });
  }
  return storefrontBootstrapInFlight;
}

/** Reset singleton after logout so a fresh restore can run on next mount. */
export function resetStorefrontSessionBootstrap(): void {
  storefrontBootstrapInFlight = null;
}

/**
 * Storefront session bootstrap: restore access token from refresh cookie,
 * hydrate full profile, and merge any guest cart into the authenticated cart.
 * Safe to call from multiple components — only one restore runs per page load.
 */
export function useSessionBootstrap() {
  const accessToken = useAuthStore((s) => s.accessToken);
  const sessionRestoreNonce = useAuthStore((s) => s.sessionRestoreNonce);

  useEffect(() => {
    const { user, setStorefrontSessionStatus } = useAuthStore.getState();
    if (accessToken && user && isAccessTokenUsable(accessToken)) {
      setStorefrontSessionStatus("authenticated");
      return;
    }
    void bootstrapStorefrontSessionOnce();
  }, [accessToken, sessionRestoreNonce]);
}
