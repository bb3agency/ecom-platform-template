import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { registerOrdersRoutes } from './orders.routes';

type Row = Record<string, unknown>;

/** Applies a Prisma `where` to plain rows. Throws on anything it does not know, so it cannot pass by ignoring a filter. */
function matches(row: unknown, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'AND' || key === 'OR') {
      const results = (condition as Row[]).map((part) => matches(row, part));
      return key === 'AND' ? results.every(Boolean) : results.some(Boolean);
    }
    if (!row || typeof row !== 'object' || !(key in row)) {
      throw new Error(`test row has no field "${key}"`);
    }
    const value = (row as Row)[key];
    if (condition === null || typeof condition !== 'object' || condition instanceof Date) {
      return value === condition;
    }
    const time = (input: unknown) => (input instanceof Date ? input.getTime() : (input as number));
    const operators: Record<string, (expected: unknown) => boolean> = {
      gte: (expected) => value !== null && time(value) >= time(expected),
      gt: (expected) => value !== null && time(value) > time(expected),
      lte: (expected) => value !== null && time(value) <= time(expected),
      lt: (expected) => value !== null && time(value) < time(expected),
      in: (expected) => (expected as unknown[]).includes(value),
      not: (expected) => value !== expected,
      is: (expected) => value !== null && matches(value, expected as Row)
    };
    const entries = Object.entries(condition as Row);
    if (entries.every(([operator]) => operator in operators)) {
      return entries.every(([operator, expected]) => operators[operator]!(expected));
    }
    // A related record: a missing one matches nothing.
    return value !== null && matches(value, condition as Row);
  });
}

const OLD = new Date('2026-10-01T10:00:00.000Z');

function order(orderNumber: string, overrides: Row = {}, payment: Row = {}): Row {
  return {
    id: orderNumber,
    orderNumber,
    userId: 'user_1',
    status: 'CONFIRMED',
    paymentMode: 'PREPAID',
    deliveryEnabled: true,
    selectedShippingProvider: null,
    subtotal: 1000,
    shippingCharge: 0,
    discountAmount: 0,
    total: 1000,
    createdAt: OLD,
    updatedAt: OLD,
    user: { firstName: 'A', lastName: 'B', email: 'a@example.test', phone: null },
    shipment: null,
    statusHistory: [],
    payment: {
      method: 'upi',
      status: 'CAPTURED',
      providerPaymentId: 'pay_1',
      amount: 1000,
      refundedAmountPaise: 0,
      refundPendingAmountPaise: 0,
      refundOwedPaise: 0,
      refundOwedSince: null,
      ...payment
    },
    ...overrides
  };
}

/** Owed and not owed, delivered and not delivered, in every combination. */
const ORDERS = [
  order('PAID-DELIVERY'),
  order('PAID-NO-DELIVERY', { deliveryEnabled: false }),
  order('OWED-DELIVERY', { status: 'CANCELLED' }),
  order('OWED-NO-DELIVERY', { status: 'CANCELLED', deliveryEnabled: false }),
  order('REFUNDED-DELIVERY', { status: 'CANCELLED' }, { status: 'REFUNDED', refundedAmountPaise: 1000 }),
  order('OWED-CASH', { status: 'DELIVERED', paymentMode: 'COD' }, { providerPaymentId: null, refundOwedPaise: 500 }),
  order('OWED-OUTSIDE-RANGE', { status: 'CANCELLED', createdAt: new Date('2026-08-01T00:00:00.000Z') })
];

describe('admin orders: the export holds the orders of the filtered list', () => {
  let server: FastifyInstance;

  beforeAll(async () => {
    server = Fastify();
    await registerGlobalErrorHandler(server);
    const select = ({ where }: { where: Row }) => ORDERS.filter((row) => matches(row, where));
    server.decorate('prisma', {
      order: {
        findMany: async (args: { where: Row }) => select(args),
        count: async (args: { where: Row }) => select(args).length
      },
      $transaction: async (queries: Array<Promise<unknown>>) => Promise.all(queries)
    } as never);
    server.decorate('checkoutRisk', {} as never);
    server.decorateRequest('jwtVerify', async function (this: { user?: unknown }) {
      this.user = { sub: 'admin_1', role: 'ADMIN', permissions: ['orders:read', 'orders:export'] };
      return this.user;
    } as never);
    await registerOrdersRoutes(server);
    await server.ready();
  });
  afterAll(() => server.close());

  const range = 'from=2026-09-01T00:00:00.000Z&to=2026-11-01T00:00:00.000Z';
  async function listed(filter: string): Promise<string[]> {
    const res = await server.inject({ method: 'GET', url: `/api/v1/admin/orders?${range}${filter}` });
    expect(res.statusCode).toBe(200);
    return res.json<{ items: Array<{ orderNumber: string }> }>().items.map((item) => item.orderNumber);
  }
  async function exported(filter: string): Promise<string[]> {
    const res = await server.inject({ method: 'GET', url: `/api/v1/admin/orders/export?${range}${filter}` });
    expect(res.statusCode).toBe(200);
    const [header, ...lines] = res.body.trim().split(/\r?\n/);
    const column = header!.split(',').indexOf('orderNumber');
    return lines.map((line) => line.split(',')[column]!.replace(/"/g, ''));
  }

  it.each([
    ['', ['PAID-DELIVERY', 'PAID-NO-DELIVERY', 'OWED-DELIVERY', 'OWED-NO-DELIVERY', 'REFUNDED-DELIVERY', 'OWED-CASH']],
    ['&refund=owed', ['OWED-DELIVERY', 'OWED-NO-DELIVERY', 'OWED-CASH']],
    ['&deliveryEnabled=true', ['PAID-DELIVERY', 'OWED-DELIVERY', 'REFUNDED-DELIVERY', 'OWED-CASH']],
    ['&deliveryEnabled=false', ['PAID-NO-DELIVERY', 'OWED-NO-DELIVERY']],
    ['&refund=owed&deliveryEnabled=false', ['OWED-NO-DELIVERY']]
  ])('filter "%s"', async (filter, expected) => {
    expect(await listed(filter)).toEqual(expected);
    expect(await exported(filter)).toEqual(expected);
  });

  it('starts with a byte order mark, so Excel reads the names as UTF-8 (N6-2)', async () => {
    const res = await server.inject({ method: 'GET', url: `/api/v1/admin/orders/export?${range}` });
    expect([...res.rawPayload.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(res.rawPayload.subarray(3, 14).toString()).toBe('orderNumber');
  });

  it('refuses a refund filter it does not know instead of exporting everything', async () => {
    const res = await server.inject({ method: 'GET', url: `/api/v1/admin/orders/export?${range}&refund=all` });
    expect(res.statusCode).toBe(400);
  });
});
