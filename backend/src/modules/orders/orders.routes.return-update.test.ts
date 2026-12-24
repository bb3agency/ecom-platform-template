import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { registerOrdersRoutes } from './orders.routes';

type ReturnRow = { id: string; orderId: string; status: string; adminNote: string | null; updatedAt: Date };

/** The real route, schema and service on one stored return. */
const server = Fastify();
let row: ReturnRow;

const store = (status: string) => {
  row = { id: 'rr_1', orderId: 'order_1', status, adminNote: 'We collect it on Monday [admin:admin_1]', updatedAt: new Date() };
};
const save = (payload: Record<string, unknown>) =>
  server.inject({ method: 'PATCH', url: '/api/v1/admin/return-requests/rr_1', headers: { 'idempotency-key': 'k1' }, payload });

beforeAll(async () => {
  await registerGlobalErrorHandler(server);
  const prisma = {
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
    idempotencyRecord: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async () => ({ id: 'idem_1' })),
      upsert: vi.fn(async () => ({ id: 'idem_1' })),
      update: vi.fn(async () => undefined),
      updateMany: vi.fn(async () => ({ count: 1 }))
    },
    returnRequest: {
      findUnique: async () => ({ ...row }),
      findUniqueOrThrow: async () => ({ ...row }),
      updateMany: async ({ where, data }: { where: { status: string }; data: Partial<ReturnRow> }) => {
        if (where.status !== row.status) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }
    },
    order: { findUnique: async () => null }
  };
  server.decorate('prisma', prisma as never);
  server.decorate('queues', { notifications: { add: vi.fn() } } as never);
  server.decorate('checkoutRisk', {} as never);
  server.decorateRequest('jwtVerify', async function (this: { user?: unknown }) {
    this.user = { sub: 'admin_2', role: 'ADMIN', permissions: ['orders:write'] };
    return this.user;
  } as never);
  await registerOrdersRoutes(server);
  await server.ready();
}, 30_000);

afterAll(() => server.close());

describe('PATCH /admin/return-requests/:id from a page that was left open (B5-5)', () => {
  it.each(['REJECTED', 'APPROVED'])('refuses %s when the return has moved on since the page was loaded', async (status) => {
    store('APPROVED');
    const res = await save({ status, expectedStatus: 'REQUESTED' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: 'CONFLICT',
      message: 'This return was changed meanwhile. Reload the page.'
    });
    expect(row).toMatchObject({ status: 'APPROVED', adminNote: 'We collect it on Monday [admin:admin_1]' });
  });

  it('says so instead of naming a step that is not allowed', async () => {
    store('REJECTED');
    expect((await save({ status: 'APPROVED', expectedStatus: 'REQUESTED' })).json().error.code).toBe('CONFLICT');
    expect((await save({ status: 'APPROVED', expectedStatus: 'REJECTED' })).json().error.code).toBe('INVALID_STATUS_TRANSITION');
  });

  it('saves when the return is still as shown, and for a client that does not send what it showed', async () => {
    for (const shown of [{ expectedStatus: 'REQUESTED' }, {}]) {
      store('REQUESTED');
      expect((await save({ status: 'APPROVED', ...shown })).statusCode).toBe(200);
      expect(row).toMatchObject({ status: 'APPROVED', adminNote: 'We collect it on Monday [admin:admin_2]' });
    }
  });

  it('refuses a status that does not exist', async () => {
    store('REQUESTED');
    expect((await save({ status: 'APPROVED', expectedStatus: 'OPEN' })).statusCode).toBe(400);
  });
});
