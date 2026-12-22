import { FastifyReply, FastifyRequest } from 'fastify';
import { Role } from '@prisma/client';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { markPermissionGuard } from '@common/auth/route-permission-guards';
import {
  AdminPermission,
  resolveAdminControlPolicy,
  resolveAdminDutyRole
} from '@common/auth/admin-permissions';

function isScopeEnforcementEnabled(): boolean {
  const env = (process.env.NODE_ENV ?? 'development').toLowerCase();
  if (env === 'production') {
    return true;
  }
  const configured = process.env.ADMIN_SCOPE_ENFORCEMENT?.trim().toLowerCase();
  if (configured === 'false') {
    // Allow bypass only in explicit local development sessions.
    const explicitBypass = process.env.ALLOW_ADMIN_SCOPE_BYPASS?.trim().toLowerCase() === 'true';
    return !(env === 'development' && explicitBypass);
  }
  if (configured !== undefined) {
    return true;
  }
  return true;
}

export function adminPermissionGuard(...requiredPermissions: AdminPermission[]) {
  const [primaryPermission] = requiredPermissions;
  if (!primaryPermission) {
    throw new Error('adminPermissionGuard requires at least one permission');
  }

  return markPermissionGuard(async function enforceAdminPermission(
    request: FastifyRequest,
    _reply: FastifyReply
  ): Promise<void> {
    if (!isScopeEnforcementEnabled()) {
      return;
    }
    if (!request.user || request.user.role !== Role.ADMIN) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'Insufficient permissions', 403);
    }

    const permissions = request.user.permissions ?? [];
    const policy = resolveAdminControlPolicy(primaryPermission);
    const dutyRole = resolveAdminDutyRole(permissions);

    const hasRequiredPermission =
      permissions.includes('*') ||
      requiredPermissions.some((permission) => permissions.includes(permission));

    if (!hasRequiredPermission) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'Insufficient permissions', 403, {
        kind: 'permission',
        hintKey: 'permission_missing',
        requiredPermission: primaryPermission,
        role: dutyRole
      });
    }

    request.adminControlDecision = {
      permission: primaryPermission,
      layer: policy.layer,
      role: dutyRole
    };
  });
}
