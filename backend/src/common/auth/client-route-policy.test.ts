import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { assertAdminPolicyRegistryIntegrity } from './admin-policy-registry.validation';
import { loadClientRoutePolicy } from './client-route-policy';
import { assertRouteHasPermissionGuard } from './route-permission-guards';

describe('client route policy', () => {
  let dir: string;
  const write = (body: string) => fs.writeFileSync(path.join(dir, 'admin-route-policy.ts'), body);
  const exempt = (route: Record<string, string>) =>
    write(`export const clientRoutePolicy = { withoutPermissionGuard: [${JSON.stringify(route)}] };`);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-policy-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true }));

  it('exempts exactly the client routes that are listed', async () => {
    exempt({ method: 'GET', path: '/api/v1/admin/client/feed', reason: 'Signed URL checked in the handler' });
    const policy = await loadClientRoutePolicy(dir);
    const app = Fastify();
    app.addHook('onRoute', (route) => assertRouteHasPermissionGuard(route, policy.withoutPermissionGuard));

    expect(() => app.get('/api/v1/admin/client/feed', async () => ({}))).not.toThrow();
    expect(() => app.post('/api/v1/admin/client/feed', async () => ({}))).toThrow(/no permission guard/);
    expect(() => app.get('/api/v1/admin/client/other', async () => ({}))).toThrow(/no permission guard/);
  });

  it('exempts nothing when the client has no such file', async () => {
    const policy = await loadClientRoutePolicy(dir);
    expect(policy.withoutPermissionGuard.size).toBe(0);
    expect(policy.endpoints).toEqual([]);
  });

  it.each([
    ['a file without the export', () => write('export const other = 1;'), /must export "clientRoutePolicy"/],
    ['a core route', () => exempt({ method: 'GET', path: '/api/v1/admin/orders', reason: 'x' }), /core route/],
    ['no reason', () => exempt({ method: 'GET', path: '/api/v1/admin/client/feed', reason: ' ' }), /needs a "reason"/],
    ['a route that is not privileged', () => exempt({ method: 'GET', path: '/api/v1/feed', reason: 'x' }), /not an admin or ops route/]
  ])('refuses %s', async (_name, prepare, message) => {
    prepare();
    await expect(loadClientRoutePolicy(dir)).rejects.toThrow(message);
  });

  it('checks the client endpoint entries like the core ones', () => {
    const entry = { method: 'GET', path: '/api/v1/admin/client/report', permission: 'orders:read', layer: 'A' } as const;
    expect(() => assertAdminPolicyRegistryIntegrity([entry])).not.toThrow();
    expect(() => assertAdminPolicyRegistryIntegrity([{ ...entry, layer: 'B' }])).toThrow(/layer mismatch/);
    expect(() => assertAdminPolicyRegistryIntegrity([{ ...entry, path: '/api/v1/admin/orders' }])).toThrow(/Duplicate/);
  });
});
