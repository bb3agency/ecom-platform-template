"use client";

import { useMemo } from "react";
import { createAuthenticatedApiClient, type AuthenticatedApiDeps } from "@/lib/authenticated-api";
import { createFileDownloader } from "@/lib/authenticated-download";
import { redirectToAdminLogin } from "@/lib/admin-auth-navigation";
import { useAuthStore } from "@/stores/auth";

/** Store reads use getState, so these never go stale and the clients below stay stable. */
const sessionDeps: AuthenticatedApiDeps = {
  getAccessToken: () => useAuthStore.getState().accessToken,
  setAccessToken: (token) => useAuthStore.getState().setAccessToken(token),
  onAuthFailure: () => {
    const path = window.location.pathname;
    if (path.startsWith("/admin")) {
      // Read before clearing: a request still running after sign-out has no session to lose.
      const sessionEnded = useAuthStore.getState().accessToken !== null;
      useAuthStore.getState().logoutLocalSession();
      redirectToAdminLogin({ sessionEnded });
    } else {
      useAuthStore.getState().clearSession();
      window.location.assign("/login");
    }
  },
};

/** Stable authenticated client (HMR-safe: the hook count is fixed). */
export function useAuthenticatedApi() {
  return useMemo(() => createAuthenticatedApiClient(sessionDeps), []);
}

/** Same session handling for files (invoice PDFs, CSV exports). */
export function useFileDownloader() {
  return useMemo(() => createFileDownloader(sessionDeps), []);
}
