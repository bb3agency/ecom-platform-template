"use client";

import type { ReactNode } from "react";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { hasAdminPermission } from "@/lib/permissions";

interface AdminPermissionGateProps {
  /** The permission the API needs for what is inside. */
  permission: string;
  children: ReactNode;
}

/** Part of a screen that needs its own permission, beside the one that opens the screen. */
export function AdminPermissionGate({ permission, children }: AdminPermissionGateProps) {
  const { adminUser } = useAdminAuth();
  return hasAdminPermission(adminUser, permission) ? <>{children}</> : null;
}
