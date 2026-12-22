import { createHash } from 'crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { registerCartRoutes } from '@modules/cart/cart.routes';
import { CartService } from '@modules/cart/cart.service';
import { registerOrdersRoutes } from '@modules/orders/orders.routes';
import { OrdersService } from '@modules/orders/orders.service';

/**
 * The real routes with the real hooks; only the service and the table are replaced.
 * A replay must answer from the stored record and never reach the service: Fastify carries on to
 * the handler when an async hook answers without returning the reply.
 */
async function appWithStoredAnswer(
  register: (server: FastifyInstance) => Promise<void>,
  permissions: string[],
  body: unknown
) {
  const server = Fastify();
  await registerGlobalErrorHandler(server);
  server.decorate('prisma', {
    idempotencyRecord: {
      findUnique: vi.fn(async () => ({
        id: 'idem_1',
        requestHash: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
        status: 'COMPLETED',
        responsePayload: { message: 'stored answer' },
        responseStatus: 200
      })),
      update: vi.fn(async () => undefined)
    }
  } as never);
  server.decorate('checkoutRisk', {} as never);
  server.decorateRequest('jwtVerify', async function (this: { user?: unknown }) {
    this.user = { sub: 'admin_1', role: 'ADMIN', permissions };
    return this.user;
  } as never);
  await register(server);
  await server.ready();
  return server;
}

describe('a replayed idempotency key', () => {
  afterEach(() => vi.restoreAllMocks());

  it('does not refund a second time', async () => {
    const retry = vi.spyOn(OrdersService.prototype, 'adminRetryRefund').mockResolvedValue({} as never);
    const server = await appWithStoredAnswer(registerOrdersRoutes, ['orders:refund'], {});
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/order_1/refund/retry',
      headers: { 'idempotency-key': 'k1' },
      payload: {}
    });
    expect(res.headers['idempotent-replayed']).toBe('true');
    await new Promise((resolve) => setImmediate(resolve));
    expect(retry).not.toHaveBeenCalled();
    await server.close();
  });

  it('does not add the item to the cart a second time', async () => {
    const payload = { variantId: '11111111-1111-4111-8111-111111111111', quantity: 1 };
    const add = vi.spyOn(CartService.prototype, 'addItem').mockResolvedValue({} as never);
    const server = await appWithStoredAnswer(registerCartRoutes, [], payload);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/cart/items',
      headers: { 'idempotency-key': 'k1' },
      payload
    });
    expect(res.headers['idempotent-replayed']).toBe('true');
    await new Promise((resolve) => setImmediate(resolve));
    expect(add).not.toHaveBeenCalled();
    await server.close();
  });
});
