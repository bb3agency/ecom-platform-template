import { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { OpsPermissionValue, normalizeStoredOpsPermissions } from '@common/auth/ops-permissions';
import { OpsService, OPS_BROWSER_SESSION_COOKIE_NAME, opsIpNotAllowedError } from '@modules/ops/ops.service';

export async function opsAuthGuard(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  // Browser httpOnly cookie session — the only supported auth mechanism.
  // Authentication flows through POST /ops/auth/login/verify-otp which sets an httpOnly cookie.
  const rawCookies = request.headers.cookie ?? '';
  const sessionTokenFromCookie = rawCookies
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith(`${OPS_BROWSER_SESSION_COOKIE_NAME}=`))
    ?.replace(`${OPS_BROWSER_SESSION_COOKIE_NAME}=`, '')
    .trim();

  if (sessionTokenFromCookie) {
    const opsService = new OpsService(request.server);
    const session = await opsService.resolveBrowserSession(sessionTokenFromCookie);
    if (!session) {
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Ops session expired or invalid — please log in again', 401, {
        kind: 'auth',
        hintKey: 'ops_session_expired',
        retryable: false,
        retryAfterSeconds: null,
        remediation: 'Log in again at /ops.'
      });
    }
    // Live isActive check — deactivated users must not retain access via stale session tokens.
    const liveUser = await request.server.prisma.opsUser.findUnique({
      where: { id: session.opsUserId },
      select: { isActive: true, ipAllowlist: true }
    });
    if (!liveUser?.isActive) {
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Ops account has been deactivated', 401);
    }
    if (
      await opsService.isBlockedByIpAllowlist({
        opsUserId: session.opsUserId,
        ipAllowlist: liveUser.ipAllowlist,
        requestIp: request.ip,
        requestPath: request.url,
        method: request.method
      })
    ) {
      throw opsIpNotAllowedError();
    }

    (request as FastifyRequest & {
      opsUser?: { id: string; email: string; name: string; permissions: OpsPermissionValue[] };
    }).opsUser = {
      id: session.opsUserId,
      email: session.email,
      name: session.name,
      // Reflects the session's real permission set. `normalizeStoredOpsPermissions`
      // only canonicalises casing/ordering and drops unknown values — it never
      // adds OPS_WRITE to a read-only operator.
      permissions: normalizeStoredOpsPermissions(session.permissions)
    };
    return;
  }

  throw new AppError(ERROR_CODES.UNAUTHORISED, 'Ops authentication required — please log in via /ops', 401, {
    kind: 'auth',
    hintKey: 'ops_login_required',
    retryable: false,
    retryAfterSeconds: null,
    remediation: 'Log in at /ops using your email and OTP.'
  });
}
