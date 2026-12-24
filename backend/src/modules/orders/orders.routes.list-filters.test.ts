import { PaymentStatus, ShipmentStatus } from '@prisma/client';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { adminListPaymentsSchema, adminListShipmentsSchema } from './orders.schemas';

describe('filters of the admin lists of shipments and payments', () => {
  const asked = vi.fn();
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await registerGlobalErrorHandler(app);
    for (const [url, schema] of [['/shipments', adminListShipmentsSchema], ['/payments', adminListPaymentsSchema]] as const) {
      app.get(url, { schema }, async (request) => {
        asked(request.query);
        return { items: [], meta: { page: 1, limit: 20, total: 0, totalPages: 0 } };
      });
    }
  });
  afterAll(() => app.close());

  it.each(['shipments', 'payments'])('%s: a filter the list does not know is a 400', async (list) => {
    for (const query of ['status=NOPE', 'from=yesterday', 'to=2026-13-45', 'page=99999999999999999999']) {
      const { statusCode } = await app.inject({ url: `/${list}?${query}` });
      expect(statusCode, query).toBe(400);
    }
    expect(asked).not.toHaveBeenCalled();
  });

  it('every real status and the dates of the admin pages are accepted', async () => {
    const dates = 'from=2026-12-01T18:30:00.000Z&to=2026-12-02T18:29:59.999Z&page=2';
    for (const [list, statuses] of [['shipments', ShipmentStatus], ['payments', PaymentStatus]] as const) {
      for (const status of Object.values(statuses)) {
        const { statusCode } = await app.inject({ url: `/${list}?status=${status}&${dates}` });
        expect(statusCode, status).toBe(200);
      }
    }
  });
});
