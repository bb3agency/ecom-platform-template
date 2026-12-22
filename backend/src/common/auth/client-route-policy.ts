import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ADMIN_ENDPOINT_POLICY_REGISTRY, type EndpointPolicy } from './admin-endpoint-policy-registry';
import { isPrivilegedRoute } from './route-permission-guards';

/**
 * What a client repo declares about its own admin and ops routes, in
 * `src/modules/client/admin-route-policy.ts` as `export const clientRoutePolicy`. Core sync never
 * touches that folder. The file must hold plain data (`import type` only): CI scripts read it too.
 */
export type ClientRoutePolicy = {
  /** Client routes behind `adminPermissionGuard` / `opsPermissionGuard`, like the core registry. */
  endpoints?: readonly EndpointPolicy[];
  /** Client routes that are protected some other way. `reason` says how. */
  withoutPermissionGuard?: ReadonlyArray<Pick<EndpointPolicy, 'method' | 'path'> & { reason: string }>;
};

export type LoadedClientRoutePolicy = {
  endpoints: readonly EndpointPolicy[];
  /** `METHOD /path` of the routes that need no permission guard. */
  withoutPermissionGuard: ReadonlySet<string>;
};

const POLICY_FILE = 'admin-route-policy';

/**
 * Reads the client's declarations. No file means no exemptions; a file that cannot be understood
 * stops the start, because guessing could leave a route open.
 *
 * @param clientModuleDir - Only tests pass this.
 */
export async function loadClientRoutePolicy(
  clientModuleDir = path.resolve(__dirname, '../../modules/client')
): Promise<LoadedClientRoutePolicy> {
  const file = ['.ts', '.js'].map((ext) => path.join(clientModuleDir, POLICY_FILE + ext)).find((name) => fs.existsSync(name));
  if (!file) return { endpoints: [], withoutPermissionGuard: new Set() };

  // In dist this compiles to require(), which takes a path; tsx and Vitest import source by URL.
  const loaded = (await import(file.endsWith('.ts') ? pathToFileURL(file).href : file)) as {
    clientRoutePolicy?: ClientRoutePolicy;
  };
  const policy = loaded.clientRoutePolicy;
  if (!policy || typeof policy !== 'object') {
    throw new Error(`${file} must export "clientRoutePolicy"`);
  }

  const coreRoutes = new Set(ADMIN_ENDPOINT_POLICY_REGISTRY.map((entry) => `${entry.method} ${entry.path}`));
  const withoutPermissionGuard = new Set<string>();
  for (const { method, path: url, reason } of policy.withoutPermissionGuard ?? []) {
    const route = `${method} ${url}`;
    if (!url || !isPrivilegedRoute(url)) {
      throw new Error(`${file}: ${route} is not an admin or ops route, so it needs no exemption`);
    }
    if (coreRoutes.has(route)) {
      throw new Error(`${file}: ${route} is a core route and cannot be exempted`);
    }
    if (!reason?.trim()) {
      throw new Error(`${file}: ${route} needs a "reason" that says how the route is protected`);
    }
    withoutPermissionGuard.add(route);
  }
  return { endpoints: policy.endpoints ?? [], withoutPermissionGuard };
}
