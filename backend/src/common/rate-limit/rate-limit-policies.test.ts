import { afterEach, describe, expect, it, vi } from 'vitest';

type MockRequest = {
  url: string;
  routeOptions: { url?: string };
  ip: string;
  method: string;
  headers: Record<string, string | undefined>;
  body?: unknown;
  server: {
    redis: {
      get: ReturnType<typeof vi.fn>;
      set: ReturnType<typeof vi.fn>;
    };
    prisma: { maintenanceState: { findUnique: ReturnType<typeof vi.fn> } };
  };
};

function buildRequest(args: {
  url: string;
  method?: string;
  ip?: string;
  headers?: Record<string, string | undefined>;
  body?: unknown;
  durableMode?: string;
}): MockRequest {
  return {
    url: args.url,
    routeOptions: { url: args.url },
    ip: args.ip ?? '127.0.0.1',
    method: args.method ?? 'GET',
    headers: args.headers ?? {},
    body: args.body,
    server: {
      redis: {
        // A stale leftover of the old Redis-only mode key; must be ignored.
        get: vi.fn(async (key: string) => (key === 'ops:load_shed:mode' ? 'normal' : null)),
        set: vi.fn(async () => 'OK')
      },
      prisma: {
        maintenanceState: {
          findUnique: vi.fn(async () =>
            args.durableMode
              ? {
                  mode: args.durableMode,
                  phase: null,
                  pendingUntil: null,
                  activatedAt: null,
                  reason: null,
                  setByOpsUserId: null,
                  setAt: new Date(),
                  updatedAt: new Date()
                }
              : null
          )
        }
      }
    }
  };
}

describe('rate-limit policies', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('resolves route tiers consistently', async () => {
    const { resolveRateLimitTier } = await import('./rate-limit-policies');

    expect(resolveRateLimitTier(buildRequest({ url: '/api/v1/health' }) as never)).toBe('health');
    expect(resolveRateLimitTier(buildRequest({ url: '/api/v1/auth/login' }) as never)).toBe('auth');
    expect(resolveRateLimitTier(buildRequest({ url: '/api/v1/products' }) as never)).toBe('catalog');
    expect(resolveRateLimitTier(buildRequest({ url: '/api/v1/cart' }) as never)).toBe('cart');
    expect(resolveRateLimitTier(buildRequest({ url: '/api/v1/orders' }) as never)).toBe('checkout');
    expect(resolveRateLimitTier(buildRequest({ url: '/api/v1/notifications/webhook/meta-whatsapp' }) as never)).toBe('webhook');
    expect(resolveRateLimitTier(buildRequest({ url: '/api/v1/admin/users' }) as never)).toBe('admin');
    expect(resolveRateLimitTier(buildRequest({ url: '/random-path' }) as never)).toBe('default');
  });

  it('builds webhook key from provider signature/event id and hashes sensitive values', async () => {
    const { rateLimitKeyGenerator } = await import('./rate-limit-policies');
    const request = buildRequest({
      url: '/api/v1/payments/webhook',
      headers: {
        'x-razorpay-event-id': 'evt_123'
      }
    });

    const key = rateLimitKeyGenerator(request as never);

    expect(key).toContain('tier:webhook');
    expect(key).toContain('path:/api/v1/payments/webhook');
    expect(key).toContain('provider:');
    expect(key).not.toContain('evt_123');
  });

  it('builds webhook key for Meta webhook endpoint with hashed source', async () => {
    const { rateLimitKeyGenerator } = await import('./rate-limit-policies');
    const request = buildRequest({
      url: '/api/v1/notifications/webhook/meta-whatsapp',
      headers: {
        authorization: 'Token meta-webhook'
      }
    });

    const key = rateLimitKeyGenerator(request as never);

    expect(key).toContain('tier:webhook');
    expect(key).toContain('path:/api/v1/notifications/webhook/meta-whatsapp');
    expect(key).toContain('provider:');
    expect(key).not.toContain('meta-webhook');
  });

  it('uses auth identifier in auth key generation', async () => {
    const { rateLimitKeyGenerator } = await import('./rate-limit-policies');
    const request = buildRequest({
      url: '/api/v1/auth/login',
      body: { email: 'Customer@Example.com' }
    });

    const key = rateLimitKeyGenerator(request as never);

    expect(key).toContain('tier:auth');
    expect(key).toContain('path:/api/v1/auth/login');
    expect(key).toContain(':id:');
    expect(key).toContain(':ip:127.0.0.1');
    expect(key).not.toContain('Customer@Example.com');
  });

  it('lets a customer check their identifier after someone else at the address used up the limit', async () => {
    const { default: Fastify } = await import('fastify');
    const { registerGlobalErrorHandler } = await import('@common/errors/error-handler');
    const { registerRateLimitPlugin } = await import('@common/plugins/rate-limit.plugin');
    const { registerAuthRoutes } = await import('@modules/auth/auth.routes');
    const { AuthService } = await import('@modules/auth/auth.service');
    vi.spyOn(AuthService.prototype, 'checkIdentifier').mockResolvedValue({ exists: true, identifierType: 'email' });
    const app = Fastify();
    await registerGlobalErrorHandler(app);
    await registerRateLimitPlugin(app);
    await registerAuthRoutes(app);
    const check = (identifier: string) =>
      app.inject({ method: 'POST', url: '/api/v1/auth/check-identifier', payload: { identifier } });

    const statuses: number[] = [];
    for (let i = 0; i < 10; i += 1) statuses.push((await check('attacker@example.com')).statusCode);

    expect(statuses).toContain(429);
    expect((await check('customer@example.com')).statusCode).toBe(200);
    await app.close();
    vi.restoreAllMocks();
  });

  async function buildAuthApp() {
    const { default: Fastify } = await import('fastify');
    const { registerGlobalErrorHandler } = await import('@common/errors/error-handler');
    const { registerRateLimitPlugin } = await import('@common/plugins/rate-limit.plugin');
    const { registerAuthRoutes } = await import('@modules/auth/auth.routes');
    const { AuthService } = await import('@modules/auth/auth.service');
    const { AppError } = await import('@common/errors/app-error');
    vi.spyOn(AuthService.prototype, 'refresh').mockImplementation(async (token) => {
      if (!token) throw new AppError('UNAUTHORISED', 'Invalid refresh token', 401);
      return { accessToken: 'access', refreshToken: 'next' };
    });
    vi.spyOn(AuthService.prototype, 'login').mockRejectedValue(new AppError('INVALID_CREDENTIALS', 'Invalid credentials', 401));
    const app = Fastify();
    app.decorate('prisma', {} as never);
    await registerGlobalErrorHandler(app);
    await registerRateLimitPlugin(app);
    await registerAuthRoutes(app);
    return app;
  }

  it('refreshes a signed-in customer however many visitors share their address', async () => {
    const app = await buildAuthApp();
    const refresh = async (cookie?: string) =>
      (await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', ...(cookie ? { headers: { cookie } } : {}), payload: {} }))
        .statusCode;

    for (let i = 0; i < 40; i += 1) expect(await refresh()).toBe(401);
    for (let i = 0; i < 20; i += 1) expect(await refresh(`refresh_token=other-${i}`)).toBe(200);
    expect(await refresh('refresh_token=mine')).toBe(200);

    const repeated: number[] = [];
    for (let i = 0; i < 15; i += 1) repeated.push(await refresh('refresh_token=same'));
    expect(repeated).toContain(429);
    await app.close();
    vi.restoreAllMocks();
  });

  it('limits password sign-in per account, not for everyone at the address together', async () => {
    const app = await buildAuthApp();
    const login = async (identifier: string) =>
      (await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { identifier, password: 'some-password' } })).statusCode;

    const statuses: number[] = [];
    for (const identifier of ['9876543210', '+91 98765 43210']) {
      for (let i = 0; i < 7; i += 1) statuses.push(await login(identifier));
    }
    expect(statuses).toContain(429);
    expect(await login('customer@example.com')).toBe(401);
    await app.close();
    vi.restoreAllMocks();
  });

  it('uses ops_session cookie as per-user key for admin-tier ops routes with no Bearer token', async () => {
    const { rateLimitKeyGenerator } = await import('./rate-limit-policies');
    const request = buildRequest({
      url: '/api/v1/ops/config/overview',
      headers: {
        cookie: 'ops_session=super-secret-session-token'
      }
    });

    const key = rateLimitKeyGenerator(request as never);

    expect(key).toContain('tier:admin');
    expect(key).toContain('path:/api/v1/ops/config/overview');
    expect(key).toContain(':ops:');
    expect(key).not.toContain('super-secret-session-token');
  });

  it('ops_session key differs per distinct session (per-user granularity)', async () => {
    const { rateLimitKeyGenerator } = await import('./rate-limit-policies');

    const req1 = buildRequest({
      url: '/api/v1/ops/config/overview',
      headers: { cookie: 'ops_session=session-user-a' }
    });
    const req2 = buildRequest({
      url: '/api/v1/ops/config/overview',
      headers: { cookie: 'ops_session=session-user-b' }
    });

    const key1 = rateLimitKeyGenerator(req1 as never);
    const key2 = rateLimitKeyGenerator(req2 as never);

    expect(key1).not.toBe(key2);
    expect(key1).toContain(':ops:');
    expect(key2).toContain(':ops:');
  });

  it('reduces admin max in emergency mode but keeps checkout max unchanged', async () => {
    vi.stubEnv('LOAD_SHED_MODE', 'emergency');
    const { resolveRateLimitMax } = await import('./rate-limit-policies');

    const adminRequest = buildRequest({ url: '/api/v1/admin/users' });
    const checkoutRequest = buildRequest({ url: '/api/v1/orders', method: 'POST' });

    const adminMax = await resolveRateLimitMax(adminRequest as never);
    const checkoutMax = await resolveRateLimitMax(checkoutRequest as never);

    // 30% of the admin class limit (180/min since the console-starvation fix).
    expect(adminMax).toBe(54);
    expect(checkoutMax).toBe(30);
  });

  it('tightens limits by the durable mode, not by the old Redis key', async () => {
    const { resolveRateLimitMax } = await import('./rate-limit-policies');
    const request = buildRequest({ url: '/api/v1/admin/users', durableMode: 'emergency' });
    expect(await resolveRateLimitMax(request as never)).toBe(54);
  });
});
