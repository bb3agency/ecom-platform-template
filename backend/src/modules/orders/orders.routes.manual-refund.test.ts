import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { registerOrdersRoutes } from './orders.routes';
import { OrdersService } from './orders.service';

const URL = '/api/v1/admin/orders/order_1/refund/manual';
const body = { amountPaise: 9000, method: 'UPI', reference: 'UTR1' };

async function app(permissions: string[]) {
  const server = Fastify();
  await registerGlobalErrorHandler(server);
  server.decorate('prisma', {
    idempotencyRecord: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async () => ({ id: 'idem_1' })),
      upsert: vi.fn(async () => ({ id: 'idem_1' })),
      update: vi.fn(async () => undefined),
      updateMany: vi.fn(async () => ({ count: 1 }))
    }
  } as never);
  server.decorate('checkoutRisk', {} as never);
  server.decorateRequest('jwtVerify', async function (this: { user?: unknown }) {
    this.user = { sub: 'admin_1', role: 'ADMIN', permissions };
    return this.user;
  } as never);
  await registerOrdersRoutes(server);
  await server.ready();
  return server;
}

describe('POST /admin/orders/:id/refund/manual', () => {
  afterEach(() => vi.restoreAllMocks());

  const spy = () =>
    vi.spyOn(OrdersService.prototype, 'adminRecordManualRefund').mockRejectedValue(new Error('reached the service'));

  it('needs orders:refund; orders:write is not enough', async () => {
    const record = spy();
    const server = await app(['orders:read', 'orders:write']);
    const res = await server.inject({ method: 'POST', url: URL, headers: { 'idempotency-key': 'k1' }, payload: body });
    expect(res.statusCode).toBe(403);
    expect(record).not.toHaveBeenCalled();
    await server.close();
  });

  it('refuses a request without an idempotency key, and an invalid body', async () => {
    const record = spy();
    const server = await app(['orders:refund']);
    expect((await server.inject({ method: 'POST', url: URL, payload: body })).statusCode).toBe(400);
    for (const payload of [
      { ...body, amountPaise: 0 },
      { ...body, reference: '   ' },
      { ...body, method: 'CHEQUE' }
    ]) {
      const res = await server.inject({ method: 'POST', url: URL, headers: { 'idempotency-key': 'k1' }, payload });
      expect(res.statusCode).toBe(400);
    }
    expect(record).not.toHaveBeenCalled();
    await server.close();
  });

  it('passes the admin, the body and the key to the service', async () => {
    const record = spy();
    const server = await app(['orders:refund']);
    await server.inject({ method: 'POST', url: URL, headers: { 'idempotency-key': 'k1' }, payload: body });
    expect(record).toHaveBeenCalledWith('order_1', 'admin_1', body, 'k1');
    await server.close();
  });
});
