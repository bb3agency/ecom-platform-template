"use client";

import { Fragment, useState, type ReactNode } from "react";
import { parseAccessTokenClaims } from "@/lib/jwt-utils";
import { useAuthStore } from "@/stores/auth";

/** The account the session belongs to. The token knows it before the profile is loaded. */
export function sessionAccountId(session: {
  accessToken: string | null;
  user: { id: string } | null;
}): string | null {
  const fromToken = session.accessToken ? parseAccessTokenClaims(session.accessToken)?.sub : null;
  return fromToken ?? session.user?.id ?? null;
}

interface AccountScopeProps {
  children: ReactNode;
}

/**
 * Starts its children again when the session passes from one customer to another (all tabs share
 * one sign-in), so nothing typed or loaded for the first is left for the second. A session that
 * ends, the same customer signing in again and a guest's first sign-in keep everything.
 */
export function AccountScope({ children }: AccountScopeProps) {
  const accountId = useAuthStore(sessionAccountId);
  const [scope, setScope] = useState({ accountId, key: 0 });
  if (accountId && accountId !== scope.accountId) {
    setScope({ accountId, key: scope.accountId ? scope.key + 1 : scope.key });
  }
  return <Fragment key={scope.key}>{children}</Fragment>;
}
