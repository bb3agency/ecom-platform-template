import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { registerOrdersRoutes } from './orders.routes';
import { OrdersService } from './orders.service';

type Other = { awbNumber: string; order: { orderNumber: string } };

/** The real route, schema, service and error handler. `others`: what the database returns for other orders. */
async function app(others: Other[]) {
  const upsert = vi.fn(async () => undefined);
  const findMany = vi.fn(async (_args: { where: Record<string, unknown> }) => others);
  const tx = {
    $queryRaw: async () => [],
    $executeRaw: async () => 1,
    shipment: { findMany, upsert },
    order: {
      findUniqueOrThrow: async () => ({ status: 'SHIPPED', payment: null, shipment: null }),
      update: async () => undefined
    },
    orderStatusHistory: { create: async () => undefined }
  };
  const server = Fastify();
  await registerGlobalErrorHandler(server);
  server.decorate('prisma', {
    idempotencyRecord: {
      findUnique: async () => null,
      create: async () => ({ id: 'idem_1' }),
      upsert: async () => ({ id: 'idem_1' }),
      update: async () => undefined,
      updateMany: async () => ({ count: 1 })
    },
    order: {
      findUnique: async () => ({ id: 'o1', status: 'SHIPPED', selectedShippingProvider: 'DELHIVERY', shipment: null })
    },
    $transaction: async (fn: (arg: typeof tx) => Promise<unknown>) => fn(tx)
  } as never);
  server.decorate('checkoutRisk', {} as never);
  server.decorateRequest('jwtVerify', async function (this: { user?: unknown }) {
    this.user = { sub: 'admin_1', role: 'ADMIN', permissions: ['orders:write'] };
    return this.user;
  } as never);
  vi.spyOn(OrdersService.prototype, 'adminRetriggerNotification').mockResolvedValue({ queuedJobs: 1 } as never);
  await registerOrdersRoutes(server);
  await server.ready();
  const attach = (payload: Record<string, unknown>) =>
    server.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/o1/attach-awb',
      headers: { 'idempotency-key': 'k1' },
      payload
    });
  return { server, attach, upsert, findMany };
}

describe('POST /admin/orders/:id/attach-awb with an AWB another order already has', () => {
  afterEach(() => vi.restoreAllMocks());
  const taken = [{ awbNumber: 'ab_123', order: { orderNumber: 'ORD-2026-00007' } }];

  it('asks first, naming the other order, and attaches nothing', async () => {
    const { server, attach, upsert, findMany } = await app(taken);
    const res = await attach({ awbNumber: ' AB_123 ' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      success: false,
      error: {
        code: 'CONFLICT',
        message: expect.stringContaining('ORD-2026-00007'),
        details: { hintKey: 'awb_on_other_order', kind: 'business_rule' }
      }
    });
    expect(upsert).not.toHaveBeenCalled();
    expect(findMany.mock.calls[0]?.[0].where).toMatchObject({
      orderId: { not: 'o1' },
      status: { not: 'CANCELLED' }
    });
    await server.close();
  });

  it('attaches it when the merchant confirms that both orders are in one parcel', async () => {
    const { server, attach, upsert } = await app(taken);
    const res = await attach({ awbNumber: 'AB_123', confirmDuplicateAwb: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ attached: true, awbNumber: 'AB_123' });
    expect(upsert).toHaveBeenCalledTimes(1);
    await server.close();
  });

  it('is not stopped by an AWB that only looks alike', async () => {
    // "_" matches any character in the database's comparison without letter case.
    const { server, attach, upsert } = await app([{ awbNumber: 'ABx123', order: { orderNumber: 'ORD-2026-00008' } }]);
    expect((await attach({ awbNumber: 'AB_123' })).statusCode).toBe(200);
    expect(upsert).toHaveBeenCalledTimes(1);
    await server.close();
  });
});

describe('POST /admin/orders/:id/attach-awb with a courier', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [{}, 'DELHIVERY', 'https://www.delhivery.com/track/package/AB_123'],
    [{ provider: 'SHIPROCKET', shiprocketShipmentId: '7' }, 'SHIPROCKET', 'https://shiprocket.co/tracking/AB_123']
  ])('%j on an order priced with Delhivery is stored as %s', async (choice, provider, trackingUrl) => {
    const { server, attach, upsert } = await app([]);
    const res = await attach({ awbNumber: 'AB_123', ...choice });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ trackingUrl });
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ provider, trackingUrl }) }));
    await server.close();
  });

  it.each(['LOCAL', 'BLUEDART', ''])('refuses the courier "%s"', async (provider) => {
    const { server, attach, upsert } = await app([]);
    expect((await attach({ awbNumber: 'AB_123', provider })).statusCode).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
    await server.close();
  });
});
