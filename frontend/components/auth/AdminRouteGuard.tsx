"use client";

import type { ReactNode } from "react";
import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { getPermittedAdminNavItems } from "@/components/admin/admin-nav-config";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { redirectToAdminHome } from "@/lib/admin-auth-navigation";
import { canViewAdminPath } from "@/lib/permissions";

interface AdminRouteGuardProps {
  children: ReactNode;
}

export function AdminRouteGuard({ children }: AdminRouteGuardProps) {
  const pathname = usePathname();
  const { adminUser } = useAdminAuth();
  const allowed = canViewAdminPath(adminUser, pathname);

  // The first screen this admin may open: without dashboard:read that is not the dashboard.
  const home = getPermittedAdminNavItems(adminUser)[0].href;

  useEffect(() => {
    if (!allowed) {
      redirectToAdminHome(home);
    }
  }, [allowed, home]);

  if (!allowed) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        Redirecting…
      </p>
    );
  }

  return <>{children}</>;
}
