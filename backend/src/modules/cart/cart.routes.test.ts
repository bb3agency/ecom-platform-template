import fastifyJwt from '@fastify/jwt';
import Fastify from 'fastify';
import { Role } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getCartMock = vi.fn(async () => ({
  id: 'cart_1',
  items: [],
  subtotal: 0,
  discountAmount: 0,
  total: 0,
  minOrderValuePaise: 0,
  meetsMinimumOrder: true,
  coupon: null,
  meta: {
    isGuest: false,
    reservationExpiresAt: null,
    reservedItemCount: 0
  }
}));

const addItemMock = vi.fn(getCartMock);

vi.mock('./cart.service', () => {
  class MockCartService {
    getCart = getCartMock;
    addItem = addItemMock;
    constructor(_fastify: unknown) {}
  }

  return { CartService: MockCartService };
});

import { registerCartRoutes } from './cart.routes';

function createCartApp(userRecord: { id: string; role: Role; isBanned: boolean } | null) {
  const app = Fastify();
  app.setErrorHandler((err, _request, reply) => {
    const error = err as { statusCode?: number; message?: string; code?: string };
    const statusCode = typeof error.statusCode === 'number' ? error.statusCode : 500;
    reply.status(statusCode).send({
      success: false,
      error: {
        code: error.code ?? 'INTERNAL_ERROR',
        message: error.message,
        statusCode,
        details: { kind: 'internal', hintKey: 'unknown', retryable: false, remediation: '' }
      }
    });
  });
  app.decorate('jwt', {
    verify: vi.fn(() => ({ sub: 'customer_1', role: Role.CUSTOMER }))
  } as never);
  app.decorate('prisma', {
    user: {
      findUnique: vi.fn(async () => userRecord)
    }
  } as never);

  return app;
}

describe('cart routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCartMock.mockResolvedValue({
      id: 'cart_1',
      items: [],
      subtotal: 0,
      discountAmount: 0,
      total: 0,
      minOrderValuePaise: 0,
      meetsMinimumOrder: true,
      coupon: null,
      meta: {
        isGuest: false,
        reservationExpiresAt: null,
        reservedItemCount: 0
      }
    });
  });

  it('registers cart routes with schema and idempotency on mutations', async () => {
    const app = Fastify();
    app.decorate('jwt', {
      verify: vi.fn(() => ({ sub: 'user_1', role: 'CUSTOMER' }))
    } as never);
    app.decorate('prisma', {
      user: {
        findUnique: vi.fn(async () => ({ id: 'user_1', role: Role.CUSTOMER, isBanned: false }))
      }
    } as never);

    const routes: Array<{ method: string | string[]; url: string; schema?: unknown; preHandler?: unknown }> = [];
    app.addHook('onRoute', (routeOptions) => {
      routes.push({
        method: routeOptions.method,
        url: routeOptions.url,
        schema: routeOptions.schema,
        preHandler: routeOptions.preHandler
      });
    });

    await registerCartRoutes(app);

    const getCart = routes.find((route) => route.url === '/api/v1/cart' && route.method === 'GET');
    expect(getCart).toBeDefined();
    expect((getCart?.schema as { response?: Record<number, unknown> }).response?.[200]).toBeDefined();

    const addItem = routes.find((route) => route.url === '/api/v1/cart/items' && route.method === 'POST');
    expect(addItem).toBeDefined();
    expect(addItem?.preHandler).toBeDefined();

    const applyCoupon = routes.find((route) => route.url === '/api/v1/cart/coupon' && route.method === 'POST');
    expect(applyCoupon).toBeDefined();
    expect(applyCoupon?.preHandler).toBeDefined();

    const merge = routes.find((route) => route.url === '/api/v1/cart/merge' && route.method === 'POST');
    expect(merge).toBeDefined();
    expect((merge?.schema as { body?: unknown }).body).toBeDefined();

    const deliveryRates = routes.find((route) => route.url === '/api/v1/cart/delivery-rates' && route.method === 'GET');
    expect(deliveryRates).toBeDefined();

    await app.close();
  });

  it('rejects banned customers with a valid bearer token', async () => {
    const app = createCartApp({ id: 'customer_1', role: Role.CUSTOMER, isBanned: true });
    await registerCartRoutes(app);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/cart',
      headers: {
        authorization: 'Bearer valid-token'
      }
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.message).toContain('suspended');
    expect(getCartMock).not.toHaveBeenCalled();

    await app.close();
  });

  it('rejects deleted customer accounts with a valid bearer token', async () => {
    const app = createCartApp(null);
    await registerCartRoutes(app);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/cart',
      headers: {
        authorization: 'Bearer valid-token'
      }
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.message).toBe('Authentication required');
    expect(getCartMock).not.toHaveBeenCalled();

    await app.close();
  });

  it('allows active customers with a valid bearer token', async () => {
    const app = createCartApp({ id: 'customer_1', role: Role.CUSTOMER, isBanned: false });
    await registerCartRoutes(app);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/cart',
      headers: {
        authorization: 'Bearer valid-token'
      }
    });

    expect(response.statusCode).toBe(200);
    expect(getCartMock).toHaveBeenCalledWith('customer_1', undefined);

    await app.close();
  });

  describe('with a real access token check', () => {
    type StoredKey = { id: string; status: string; requestHash: string; responsePayload: unknown; responseStatus: number };

    async function createAppWithRealTokens() {
      const app = Fastify();
      app.setErrorHandler((err, _request, reply) => {
        const { statusCode = 500, code, message } = err as { statusCode?: number; code?: string; message: string };
        const details = { kind: 'internal', hintKey: 'unknown', retryable: false, remediation: '' };
        reply.status(statusCode).send({ success: false, error: { code, message, statusCode, details } });
      });
      await app.register(fastifyJwt, { secret: 'test-secret' });
      const keys = new Map<string, StoredKey>();
      const findUser = vi.fn(async () => ({ id: 'customer_1', role: Role.CUSTOMER, isBanned: false }));
      app.decorate('prisma', {
        user: { findUnique: findUser },
        idempotencyRecord: {
          findUnique: async ({ where }: { where: { scopeKey_route_method_idempotencyKey: { idempotencyKey: string } } }) =>
            keys.get(where.scopeKey_route_method_idempotencyKey.idempotencyKey) ?? null,
          create: async ({ data }: { data: StoredKey & { idempotencyKey: string } }) => {
            keys.set(data.idempotencyKey, { ...data, id: data.idempotencyKey });
            return { id: data.idempotencyKey };
          },
          update: async ({ where, data }: { where: { id: string }; data: Partial<StoredKey> }) =>
            Object.assign(keys.get(where.id)!, data)
        }
      } as never);
      await registerCartRoutes(app);
      await app.ready();
      const now = Math.floor(Date.now() / 1000);
      const token = (exp: number) => `Bearer ${app.jwt.sign({ sub: 'customer_1', role: 'CUSTOMER', exp } as never)}`;
      return { app, findUser, fresh: token(now + 900), expired: token(now - 60) };
    }

    it('answers 401 when the token sent has expired', async () => {
      const { app, expired } = await createAppWithRealTokens();
      const response = await app.inject({ method: 'GET', url: '/api/v1/cart', headers: { authorization: expired } });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('UNAUTHORISED');
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(getCartMock).not.toHaveBeenCalled();
      await app.close();
    });

    it('serves a guest cart when no token is sent', async () => {
      const { app } = await createAppWithRealTokens();
      const response = await app.inject({ method: 'GET', url: '/api/v1/cart' });
      expect(response.statusCode).toBe(200);
      expect(response.headers['set-cookie']).toContain('cart_session=');
      expect(getCartMock).toHaveBeenCalledWith(undefined, expect.any(String));
      await app.close();
    });

    it('lets the same idempotency key succeed once the token was refreshed', async () => {
      const { app, expired, fresh } = await createAppWithRealTokens();
      const add = (authorization: string) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/cart/items',
          headers: { authorization, 'idempotency-key': 'add-1' },
          payload: { variantId: 'variant_1', quantity: 1 }
        });
      expect((await add(expired)).statusCode).toBe(401);
      expect((await add(fresh)).statusCode).toBe(200);
      expect(addItemMock).toHaveBeenCalledTimes(1);
      expect(addItemMock).toHaveBeenCalledWith('customer_1', undefined, { variantId: 'variant_1', quantity: 1 });
      await app.close();
    });

    it('does not turn a signed-in shopper into a guest when the account cannot be read', async () => {
      const { app, findUser, fresh } = await createAppWithRealTokens();
      findUser.mockRejectedValueOnce(new Error('database unavailable'));
      const response = await app.inject({ method: 'GET', url: '/api/v1/cart', headers: { authorization: fresh } });
      expect(response.statusCode).toBe(500);
      expect(getCartMock).not.toHaveBeenCalled();
      await app.close();
    });
  });

  it('returns the product slug of every cart line', async () => {
    getCartMock.mockResolvedValue({
      id: 'cart_1',
      items: [
        {
          id: 'item_1',
          variantId: 'variant_1',
          quantity: 1,
          priceSnapshot: 1000,
          lineTotal: 1000,
          product: { name: 'Ghee', slug: 'ghee-500-ml', metaDescription: null, imageUrl: null, imageAlt: null },
          variant: { id: 'variant_1', name: '500 ml', sku: 'GHEE', price: 1000 }
        }
      ],
      subtotal: 1000,
      discountAmount: 0,
      total: 1000,
      minOrderValuePaise: 0,
      meetsMinimumOrder: true,
      coupon: null,
      meta: { isGuest: true, reservationExpiresAt: null, reservedItemCount: 0 }
    } as never);
    const app = createCartApp(null);
    await registerCartRoutes(app);
    const response = await app.inject({ method: 'GET', url: '/api/v1/cart' });
    expect(response.json().items[0].product.slug).toBe('ghee-500-ml');
    await app.close();
  });
});
