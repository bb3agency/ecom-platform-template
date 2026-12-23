"use client";

import { create } from "zustand";
import { resetAuthSessionRestoreState } from "@/hooks/use-auth-session-restore";
import { isTokenOfAccount, noteAccessTokenReceived } from "@/lib/jwt-utils";
import { withTokenPermissions } from "@/lib/permissions";
import { registerStorefrontAuth } from "@/lib/storefront-api-client";
import type { User } from "@/types/user";

export type StorefrontSessionStatus = "checking" | "authenticated" | "guest";

interface AuthState {
  accessToken: string | null;
  user: User | null;
  permissions: string[];
  /** Storefront cookie-restore lifecycle — drives mobile nav account section. */
  storefrontSessionStatus: StorefrontSessionStatus;
  /** Bumped on logoutLocalSession and when the token turns out to be another account's, so restore hooks re-run even when tokens were already null. */
  sessionRestoreNonce: number;
  setSession: (accessToken: string, user: User) => void;
  setAccessToken: (accessToken: string) => void;
  setStorefrontSessionStatus: (status: StorefrontSessionStatus) => void;
  clearSession: () => void;
  logoutLocalSession: () => void;
  hasPermission: (permission: string) => boolean;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  accessToken: null,
  user: null,
  permissions: [],
  storefrontSessionStatus: "checking",
  sessionRestoreNonce: 0,
  setSession: (accessToken, profile) => {
    noteAccessTokenReceived(accessToken);
    const user = withTokenPermissions(profile, accessToken);
    set({
      accessToken,
      user,
      permissions: user.permissions ?? [],
      storefrontSessionStatus: "authenticated",
    });
  },
  /**
   * After a refresh: the new token may carry changed admin permissions. All tabs share the
   * refresh cookie, so after a sign-in in another tab it can also belong to another account or
   * role: then the shown user is dropped and the restore hooks load the right one.
   */
  setAccessToken: (accessToken) => {
    noteAccessTokenReceived(accessToken);
    set((state) => {
      if (!state.user) return { accessToken };
      if (!isTokenOfAccount(accessToken, state.user)) {
        return {
          accessToken,
          user: null,
          permissions: [],
          sessionRestoreNonce: state.sessionRestoreNonce + 1,
        };
      }
      const user = withTokenPermissions(state.user, accessToken);
      return { accessToken, user, permissions: user.permissions ?? [] };
    });
  },
  setStorefrontSessionStatus: (status) => set({ storefrontSessionStatus: status }),
  /** Clears in-memory session only. Does not reset cookie-restore guards (see `logoutLocalSession`). */
  clearSession: () =>
    set({
      accessToken: null,
      user: null,
      permissions: [],
      storefrontSessionStatus: "guest",
    }),
  /** Logout / sign-in-again: allow a fresh cookie restore attempt. */
  logoutLocalSession: () => {
    resetAuthSessionRestoreState();
    set((state) => ({
      accessToken: null,
      user: null,
      permissions: [],
      storefrontSessionStatus: "guest",
      sessionRestoreNonce: state.sessionRestoreNonce + 1,
    }));
  },
  hasPermission: (permission) => {
    const perms = get().permissions;
    return perms.includes(permission) || perms.includes("*");
  },
}));

// Wire the storefront API modules (orders, payments, cart, addresses, reviews,
// wishlist) to this in-memory session so they refresh-on-401 and retry once.
// On refresh failure the session is cleared and the page's own auth guard
// (checkout sign-in prompt, account layout, payment page) takes over.
registerStorefrontAuth({
  getAccessToken: () => useAuthStore.getState().accessToken,
  setAccessToken: (token) => useAuthStore.getState().setAccessToken(token),
  onAuthFailure: () => {
    if (useAuthStore.getState().accessToken) {
      useAuthStore.getState().clearSession();
    }
  },
});
