import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { adminPermissionGuard } from '@common/guards/admin-permissions.guard';
import { opsPermissionGuard } from '@common/guards/ops-permissions.guard';
import { assertRouteHasPermissionGuard } from './route-permission-guards';

const authOnly = async () => undefined;

function buildApp() {
  const app = Fastify();
  app.addHook('onRoute', assertRouteHasPermissionGuard);
  return app;
}

describe('assertRouteHasPermissionGuard', () => {
  it('refuses an admin or ops route that has no permission guard', () => {
    for (const url of ['/api/v1/admin/new-thing', '/api/v1/ops/new-thing', '/api/v1/auth/admin/new-thing']) {
      expect(() => buildApp().post(url, async () => ({}))).toThrow(/no permission guard/);
      // Being signed in is not a permission check.
      expect(() => buildApp().post(url, { preHandler: [authOnly] }, async () => ({}))).toThrow(url);
    }
  });

  it('accepts guarded routes, storefront routes and the listed sign-in routes', () => {
    const app = buildApp();
    expect(() => {
      app.get('/api/v1/admin/things', { preHandler: [authOnly, adminPermissionGuard('orders:read')] }, async () => ({}));
      app.post('/api/v1/ops/things', { preHandler: [authOnly, opsPermissionGuard('ops:write')] }, async () => ({}));
      app.post('/api/v1/ops/auth/login/request-otp', async () => ({}));
      app.get('/api/v1/products', async () => ({}));
    }).not.toThrow();
  });
});
