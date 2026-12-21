export type OpsPermissionValue = 'OPS_READ' | 'OPS_WRITE';

export const OPS_PERMISSION_MAP = {
  'ops:read': 'OPS_READ',
  'ops:write': 'OPS_WRITE'
} as const satisfies Record<'ops:read' | 'ops:write', OpsPermissionValue>;

export type OpsPermissionScope = keyof typeof OPS_PERMISSION_MAP;

export function hasOpsPermission(
  permissions: readonly OpsPermissionValue[] | undefined,
  required: OpsPermissionScope
): boolean {
  if (!permissions || permissions.length === 0) {
    return false;
  }
  const resolved = OPS_PERMISSION_MAP[required];
  if (!resolved) {
    return false;
  }
  return permissions.includes(resolved);
}

/**
 * Canonical order of the two-permission ops model. Exported so that the guard,
 * the ops service and tests all agree on ordering and membership.
 */
export const OPS_PERMISSION_VALUES: readonly OpsPermissionValue[] = ['OPS_READ', 'OPS_WRITE'] as const;

/**
 * Normalises a stored/session ops permission list into the canonical set the
 * guards understand.
 *
 * Behaviour (deliberate — replaces the previous "mandatory permissions"
 * forcing that silently widened every ops user to OPS_READ + OPS_WRITE):
 * - values are trimmed and upper-cased, so `' ops_write '` still resolves;
 * - unrecognised values are dropped (they grant nothing anyway);
 * - duplicates are collapsed and the result is returned in canonical order;
 * - an effectively empty result (no permissions, or only unrecognised ones)
 *   degrades to read-only `['OPS_READ']` rather than to no access at all.
 *
 * The read-only fallback is intentional. The ops console is the surface used
 * to repair a broken platform, so a row with a missing/garbled permission list
 * must not lock the operator out of the diagnostics they need. Read-only
 * cannot mutate anything: every mutating ops route requires `ops:write`, so
 * the fallback is safe while still refusing writes until the permission set is
 * explicitly repaired.
 *
 * This function never writes to the database — a stored row that genuinely
 * says read-only stays read-only.
 */
export function normalizeStoredOpsPermissions(
  permissions: readonly string[] | undefined | null
): OpsPermissionValue[] {
  const normalized = new Set(
    (permissions ?? []).map((permission) => permission.trim().toUpperCase())
  );
  const resolved = OPS_PERMISSION_VALUES.filter((permission) => normalized.has(permission));
  return resolved.length > 0 ? [...resolved] : ['OPS_READ'];
}
