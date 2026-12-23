"use client";

import type { ReactNode } from "react";
import { useEffect } from "react";
import { useRouter, usePathname } from "next/navigation";
import { useAccountSessionRestore } from "@/hooks/use-account-session-restore";
import { useSessionBootstrap } from "@/hooks/use-session-bootstrap";
import { useAuthStore } from "@/stores/auth";
import { AccountScope } from "./AccountScope";

interface AccountGuardProps {
  children: ReactNode;
}

export function AccountGuard({ children }: AccountGuardProps) {
  const router = useRouter();
  const pathname = usePathname();
  useSessionBootstrap();
  const { status, accessToken } = useAccountSessionRestore();
  const storefrontSessionStatus = useAuthStore((s) => s.storefrontSessionStatus);
  // The server gave no clear answer (offline, busy): the bootstrap is about to ask once more.
  const retrying = status === "failed" && storefrontSessionStatus === "checking";

  useEffect(() => {
    if (status === "failed" && !retrying) {
      const redirect = encodeURIComponent(pathname ?? "/dashboard");
      router.replace(`/login?redirect=${redirect}`);
    }
  }, [status, retrying, router, pathname]);

  if (status === "checking" || status === "restoring" || retrying) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="size-8 animate-spin rounded-full border-2 border-primary border-t-transparent" aria-hidden />
          <p className="text-sm font-medium text-muted-foreground" role="status" aria-live="polite">
            Restoring your session…
          </p>
        </div>
      </div>
    );
  }

  if (status === "failed" || !accessToken) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <p className="text-sm text-muted-foreground" role="status" aria-live="polite">
          Redirecting to sign in…
        </p>
      </div>
    );
  }

  return <AccountScope>{children}</AccountScope>;
}
