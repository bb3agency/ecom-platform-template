import { describe, expect, it } from 'vitest';
import {
  isAdminPermission,
  MERCHANT_GRANTABLE_PERMISSIONS,
  normalizeMerchantGrantablePermissions,
  resolveAdminDutyRole,
  resolveAdminPermissions
} from './admin-permissions';

type ResolveAdminPermissionsPrisma = Parameters<typeof resolveAdminPermissions>[0];

describe('admin permissions resolution', () => {
  it('uses DB permission grants when available', async () => {
    const prisma = {
      adminPermissionGrant: {
        findMany: async () => [
          { permission: 'orders:read' },
          { permission: 'orders:refund' },
          { permission: 'invalid:permission' }
        ]
      }
    } as unknown as ResolveAdminPermissionsPrisma;

    const resolved = await resolveAdminPermissions(prisma, 'admin_1');
    expect(resolved).toEqual(['orders:read', 'orders:refund']);
  });

  it('fails closed when DB permission grants are absent', async () => {
    const prisma = {
      adminPermissionGrant: {
        findMany: async () => []
      }
    } as unknown as ResolveAdminPermissionsPrisma;

    const resolved = await resolveAdminPermissions(prisma, 'admin_1');
    expect(resolved).toEqual([]);
  });

  it('maps legacy role scopes to canonical merchant/developer scope hints', async () => {
    const prisma = {
      adminPermissionGrant: {
        findMany: async () => [
          { permission: 'orders:read' },
          { permission: 'merchant:superadmin:*' },
          { permission: 'platform:ops:*' }
        ]
      }
    } as unknown as ResolveAdminPermissionsPrisma;

    const resolved = await resolveAdminPermissions(prisma, 'admin_2');
    expect(resolved).toContain('merchant:*');
    expect(resolved).toContain('developer:*');
  });

  it('resolves canonical duty role from compatibility grants', () => {
    expect(resolveAdminDutyRole(['merchant:ops:*'])).toBe('merchant');
    expect(resolveAdminDutyRole(['merchant:superadmin:*'])).toBe('merchant');
    expect(resolveAdminDutyRole(['platform:ops:*'])).toBe('developer');
    expect(resolveAdminDutyRole(['security:auditor:*'])).toBe('developer');
  });

  it('gives an admin nothing for a stored ops permission, not even a higher duty role', async () => {
    const prisma = {
      adminPermissionGrant: {
        findMany: async () => [{ permission: 'orders:read' }, { permission: 'ops:read' }, { permission: 'ops:write' }]
      }
    } as unknown as ResolveAdminPermissionsPrisma;

    const resolved = await resolveAdminPermissions(prisma, 'admin_1');

    expect(resolved).toEqual(['orders:read']);
    expect(isAdminPermission('ops:write')).toBe(false);
    expect(resolveAdminDutyRole(['orders:read', 'ops:write'])).toBe('merchant');
  });

  it('lets only merchant permissions be granted, and at least one', () => {
    expect(normalizeMerchantGrantablePermissions(['orders:read', 'orders:read'])).toEqual(['orders:read']);
    for (const refused of ['ops:read', 'ops:write', 'queues:inspect', 'developer:*', 'made:up']) {
      expect(MERCHANT_GRANTABLE_PERMISSIONS).not.toContain(refused);
      expect(() => normalizeMerchantGrantablePermissions(['orders:read', refused])).toThrow(refused);
    }
    expect(() => normalizeMerchantGrantablePermissions([])).toThrow();
  });
});
