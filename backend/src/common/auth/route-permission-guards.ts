import type { RouteOptions } from 'fastify';

const permissionGuards = new WeakSet<object>();

/** Tags a guard that checks a specific permission, so the route check below can recognise it. */
export function markPermissionGuard<T extends object>(guard: T): T {
  permissionGuards.add(guard);
  return guard;
}

const GUARDED_PREFIXES = ['/api/v1/admin/', '/api/v1/ops/', '/api/v1/auth/admin/'];

/** True for a route that must have a permission guard unless it is listed as an exception. */
export function isPrivilegedRoute(url: string): boolean {
  return GUARDED_PREFIXES.some((prefix) => url.startsWith(prefix));
}

/**
 * Privileged-looking routes that deliberately have no permission guard. Each one authenticates in
 * its own way; add to this list only with a reason. A client repo lists its own routes in
 * `src/modules/client/admin-route-policy.ts` (client-route-policy.ts) instead.
 */
const ROUTES_WITHOUT_PERMISSION_GUARD = new Set([
  // Sign-in: no session exists yet.
  'POST /api/v1/ops/auth/login/request-otp',
  'POST /api/v1/ops/auth/login/verify-otp',
  'POST /api/v1/auth/admin/login/request-otp',
  'POST /api/v1/auth/admin/login/verify-otp',
  // Which channel the sign-in code arrives on; shown on the sign-in page.
  'GET /api/v1/auth/admin/otp-channel',
  // Any admin's own alert preferences: needs an admin session, no particular permission.
  'GET /api/v1/admin/me/notification-preferences',
  'PATCH /api/v1/admin/me/notification-preferences',
  // Accepting an invite: authenticated by the invite token and the code sent to the invited mailbox.
  'POST /api/v1/ops/invites/setup/send-otp',
  'POST /api/v1/ops/invites/consume',
  'POST /api/v1/admin/invites/setup/send-otp',
  'POST /api/v1/admin/invites/consume',
  // Accepts a metrics token as well as an ops session (observability.plugin.ts).
  'GET /api/v1/ops/metrics'
]);

/** Queue screens are registered by Bull Board and guarded by hooks on their own scope (queues.routes.ts). */
const HOOK_GUARDED_PREFIX = '/api/v1/ops/queues';

/**
 * Refuses to register an admin or ops route that nobody put a permission check on. Without this, a
 * forgotten guard would leave the route open (or open to every admin) and nothing would say so.
 *
 * @param clientExemptions - `METHOD /path` of the client repo's own routes that need no guard.
 */
export function assertRouteHasPermissionGuard(
  route: Pick<RouteOptions, 'method' | 'url' | 'onRequest' | 'preValidation' | 'preHandler'>,
  clientExemptions: ReadonlySet<string> = new Set()
): void {
  if (!isPrivilegedRoute(route.url)) return;
  if (route.url === HOOK_GUARDED_PREFIX || route.url.startsWith(`${HOOK_GUARDED_PREFIX}/`)) return;

  const hooks: unknown[] = [route.onRequest, route.preValidation, route.preHandler].flat();
  if (hooks.some((hook) => typeof hook === 'function' && permissionGuards.has(hook))) return;

  // Fastify adds a HEAD route for every GET with the same hooks.
  const unlisted = [route.method]
    .flat()
    .map((method) => `${method === 'HEAD' ? 'GET' : method} ${route.url}`)
    .filter((key) => !ROUTES_WITHOUT_PERMISSION_GUARD.has(key) && !clientExemptions.has(key));
  if (unlisted.length > 0) {
    throw new Error(
      `${unlisted.join(', ')} has no permission guard. Add adminPermissionGuard(...) or opsPermissionGuard(...). ` +
        'A client route that is protected another way is listed in src/modules/client/admin-route-policy.ts.'
    );
  }
}
