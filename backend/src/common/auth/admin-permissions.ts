import { Prisma } from '@prisma/client';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';

export const ADMIN_DUTY_ROLES = [
  'merchant',
  'developer'
] as const;
export type AdminDutyRole = (typeof ADMIN_DUTY_ROLES)[number];

export const CONTROL_LAYERS = ['A', 'B', 'C'] as const;
export type ControlLayer = (typeof CONTROL_LAYERS)[number];

/**
 * Merchant admin permissions. The ops console has its own two (`ops:read`, `ops:write`, see
 * `ops-permissions.ts`), held by ops accounts only; they are not grantable to a merchant admin.
 */
export const ADMIN_PERMISSIONS = [
  'products:read',
  'products:write',
  'categories:read',
  'categories:write',
  'inventory:read',
  'inventory:write',
  'coupons:read',
  'coupons:write',
  'settings:read',
  'settings:write',
  'reviews:read',
  'reviews:moderate',
  'dashboard:read',
  'analytics:read',
  'orders:read',
  'orders:write',
  'orders:export',
  'orders:refund',
  'orders:notify',
  'analytics:export',
  'analytics:replay',
  'users:read',
  'users:write',
  'shipments:read',
  'payments:read'
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];
const ADMIN_PERMISSION_SET = new Set<string>(ADMIN_PERMISSIONS);
export const MERCHANT_DEFAULT_PERMISSIONS: readonly AdminPermission[] = [
  'products:read',
  'products:write',
  'categories:read',
  'categories:write',
  'inventory:read',
  'inventory:write',
  'coupons:read',
  'coupons:write',
  'settings:read',
  'settings:write',
  'reviews:read',
  'reviews:moderate',
  'dashboard:read',
  'analytics:read',
  'orders:read',
  'orders:write',
  'orders:export',
  'orders:notify',
  'analytics:export',
  'users:read',
  'users:write',
  'shipments:read',
  'payments:read'
] as const;

/** What ops may grant to a merchant admin, by invite or later: every merchant admin permission. */
export const MERCHANT_GRANTABLE_PERMISSIONS: readonly AdminPermission[] = [
  ...MERCHANT_DEFAULT_PERMISSIONS,
  'orders:refund',
  'analytics:replay'
];

/** Removes duplicates and refuses an empty list or anything a merchant admin may not hold. */
export function normalizeMerchantGrantablePermissions(permissions: readonly string[]): AdminPermission[] {
  const unique = [...new Set(permissions)];
  if (unique.length === 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Choose at least one permission', 400);
  }
  for (const permission of unique) {
    if (!(MERCHANT_GRANTABLE_PERMISSIONS as readonly string[]).includes(permission)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Permission is not allowed for a merchant admin: ${permission}`, 400);
    }
  }
  return unique as AdminPermission[];
}

export type AdminControlPolicy = {
  permission: AdminPermission;
  layer: ControlLayer;
  ownerRole: AdminDutyRole;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
};

export const ADMIN_CONTROL_POLICY_REGISTRY: Record<AdminPermission, AdminControlPolicy> = {
  'products:read': {
    permission: 'products:read',
    layer: 'A',
    ownerRole: 'merchant',
    riskLevel: 'low'
  },
  'products:write': {
    permission: 'products:write',
    layer: 'A',
    ownerRole: 'merchant',
    riskLevel: 'medium'
  },
  'categories:read': {
    permission: 'categories:read',
    layer: 'A',
    ownerRole: 'merchant',
    riskLevel: 'low'
  },
  'categories:write': {
    permission: 'categories:write',
    layer: 'A',
    ownerRole: 'merchant',
    riskLevel: 'medium'
  },
  'inventory:read': { permission: 'inventory:read', layer: 'A', ownerRole: 'merchant', riskLevel: 'low' },
  'inventory:write': { permission: 'inventory:write', layer: 'A', ownerRole: 'merchant', riskLevel: 'medium' },
  'coupons:read': { permission: 'coupons:read', layer: 'A', ownerRole: 'merchant', riskLevel: 'low' },
  'coupons:write': { permission: 'coupons:write', layer: 'A', ownerRole: 'merchant', riskLevel: 'medium' },
  'settings:read': { permission: 'settings:read', layer: 'A', ownerRole: 'merchant', riskLevel: 'low' },
  'settings:write': { permission: 'settings:write', layer: 'A', ownerRole: 'merchant', riskLevel: 'medium' },
  'reviews:read': { permission: 'reviews:read', layer: 'A', ownerRole: 'merchant', riskLevel: 'low' },
  'reviews:moderate': { permission: 'reviews:moderate', layer: 'A', ownerRole: 'merchant', riskLevel: 'medium' },
  'dashboard:read': { permission: 'dashboard:read', layer: 'A', ownerRole: 'merchant', riskLevel: 'low' },
  'analytics:read': { permission: 'analytics:read', layer: 'A', ownerRole: 'merchant', riskLevel: 'low' },
  'orders:read': { permission: 'orders:read', layer: 'A', ownerRole: 'merchant', riskLevel: 'low' },
  'orders:write': { permission: 'orders:write', layer: 'A', ownerRole: 'merchant', riskLevel: 'medium' },
  'orders:export': { permission: 'orders:export', layer: 'A', ownerRole: 'merchant', riskLevel: 'low' },
  'orders:refund': { permission: 'orders:refund', layer: 'B', ownerRole: 'merchant', riskLevel: 'high' },
  'orders:notify': { permission: 'orders:notify', layer: 'A', ownerRole: 'merchant', riskLevel: 'medium' },
  'analytics:export': { permission: 'analytics:export', layer: 'A', ownerRole: 'merchant', riskLevel: 'low' },
  'analytics:replay': { permission: 'analytics:replay', layer: 'B', ownerRole: 'merchant', riskLevel: 'high' },
  'users:read': { permission: 'users:read', layer: 'A', ownerRole: 'merchant', riskLevel: 'medium' },
  'users:write': { permission: 'users:write', layer: 'B', ownerRole: 'merchant', riskLevel: 'high' },
  'shipments:read': { permission: 'shipments:read', layer: 'A', ownerRole: 'merchant', riskLevel: 'low' },
  'payments:read': { permission: 'payments:read', layer: 'A', ownerRole: 'merchant', riskLevel: 'low' }
};

const ROLE_SCOPE_HINTS: Record<AdminDutyRole, readonly string[]> = {
  merchant: ['merchant:*'],
  developer: ['developer:*']
};
const LEGACY_SCOPE_TO_CANONICAL_ROLE: Record<string, AdminDutyRole> = {
  'merchant:ops:*': 'merchant',
  'merchant:superadmin:*': 'merchant',
  'platform:ops:*': 'developer',
  'security:auditor:*': 'developer'
};
const ROLE_SCOPE_HINT_VALUES = new Set<string>([
  ...Object.values(ROLE_SCOPE_HINTS).flat(),
  ...Object.keys(LEGACY_SCOPE_TO_CANONICAL_ROLE)
]);

export function isAdminPermission(value: string): value is AdminPermission {
  return ADMIN_PERMISSION_SET.has(value);
}

export function hasAdminPermission(permissions: readonly string[] | undefined, required: AdminPermission): boolean {
  if (!permissions) {
    return false;
  }
  return permissions.includes('*') || permissions.includes(required);
}

export function resolveAdminDutyRole(permissions: readonly string[] | undefined): AdminDutyRole {
  const entries = permissions ?? [];
  if (entries.includes('*') || entries.includes('developer:*') || entries.includes('platform:ops:*') || entries.includes('security:auditor:*')) {
    return 'developer';
  }
  if (entries.includes('merchant:*') || entries.includes('merchant:ops:*') || entries.includes('merchant:superadmin:*')) {
    return 'merchant';
  }
  return 'merchant';
}

export function hasAdminScope(permissions: readonly string[] | undefined, scope: string): boolean {
  if (!permissions) {
    return false;
  }
  return permissions.includes('*') || permissions.includes(scope);
}

export function resolveAdminControlPolicy(permission: AdminPermission): AdminControlPolicy {
  return ADMIN_CONTROL_POLICY_REGISTRY[permission];
}

export function resolveRoleScopeHints(role: AdminDutyRole): readonly string[] {
  return ROLE_SCOPE_HINTS[role];
}

export function resolveAdminPermissionsFromEnv(): AdminPermission[] {
  const configured = process.env.ADMIN_DEFAULT_PERMISSIONS?.trim();
  if (!configured) {
    return [...MERCHANT_DEFAULT_PERMISSIONS];
  }

  const requested = configured
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry): entry is AdminPermission => (ADMIN_PERMISSIONS as readonly string[]).includes(entry));

  if (requested.length === 0) {
    return [...MERCHANT_DEFAULT_PERMISSIONS];
  }

  return [...new Set(requested)];
}

// FAIL-CLOSED PROVISIONING NOTE:
// A freshly created admin user (role = ADMIN) with no rows in AdminPermissionGrant will receive
// an empty permission set in their access token.  All admin endpoints protected by
// `hasAdminPermission` / `requireAdminPermission` will return 403 until at least one grant is
// inserted.  This is intentional fail-closed behaviour — administrators must be explicitly granted
// permissions before they can act.
//
// Grants are created by accepting a merchant admin invite and changed from the ops console
// (Ops > Merchant admins > Edit permissions, POST /ops/admin-users/:adminUserId/permissions). Do not
// edit the table by hand: that leaves no audit entry. A change applies when the admin's access token
// is next issued, at the latest when the current one expires.
export async function resolveAdminPermissions(prisma: Prisma.TransactionClient, userId: string): Promise<string[]> {
  const grants = await prisma.adminPermissionGrant.findMany({
    where: { userId },
    select: { permission: true }
  });
  const scoped = grants
    .map((item: { permission: string }) => item.permission)
    .filter((permission): permission is AdminPermission => isAdminPermission(permission));
  const roleScopes = grants
    .map((item: { permission: string }) => item.permission)
    .filter((permission) => ROLE_SCOPE_HINT_VALUES.has(permission));
  const canonicalRoleScopes = roleScopes.map((scope) => {
    if (scope in LEGACY_SCOPE_TO_CANONICAL_ROLE) {
      return LEGACY_SCOPE_TO_CANONICAL_ROLE[scope];
    }
    if (scope === 'merchant:*') {
      return 'merchant';
    }
    if (scope === 'developer:*') {
      return 'developer';
    }
    return 'merchant';
  });
  const canonicalRoleHints = canonicalRoleScopes.map((role) => `${role}:*`);
  if (scoped.length > 0) {
    return [...new Set([...scoped, ...roleScopes, ...canonicalRoleHints])];
  }
  // Fail closed when grant records are absent. Admin permissions must be explicitly granted.
  return [...new Set([...roleScopes, ...canonicalRoleHints])];
}
