import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { OrdersService } from './orders.service';

function makeOrderFastify() {
  const orderFindMany = vi.fn().mockResolvedValue([]);
  const orderCount = vi.fn().mockResolvedValue(0);
  const fastify = {
    prisma: {
      order: { findMany: orderFindMany, count: orderCount },
      $transaction: vi.fn(async (queries: Array<Promise<unknown>>) => Promise.all(queries))
    }
  } as unknown as FastifyInstance;
  return { fastify, orderFindMany };
}

describe('OrdersService admin search filters', () => {
  it('filters by paymentMode=COD', async () => {
    const { fastify, orderFindMany } = makeOrderFastify();
    const service = new OrdersService(fastify);
    await service.adminListOrders({ paymentMode: 'COD' });
    const where = orderFindMany.mock.calls[0]?.[0].where as Record<string, unknown>;
    expect(where.paymentMode).toBe('COD');
  });

  it('sorts ascending when sort=oldest', async () => {
    const { fastify, orderFindMany } = makeOrderFastify();
    const service = new OrdersService(fastify);
    await service.adminListOrders({ sort: 'oldest' });
    const orderBy = orderFindMany.mock.calls[0]?.[0].orderBy as Record<string, unknown>;
    expect(orderBy.createdAt).toBe('asc');
  });

  it('defaults to descending sort', async () => {
    const { fastify, orderFindMany } = makeOrderFastify();
    const service = new OrdersService(fastify);
    await service.adminListOrders({});
    const orderBy = orderFindMany.mock.calls[0]?.[0].orderBy as Record<string, unknown>;
    expect(orderBy.createdAt).toBe('desc');
  });

  it('includes customer first/last name in adminListOrders search filter', async () => {
    const orderFindMany = vi.fn().mockResolvedValue([]);
    const orderCount = vi.fn().mockResolvedValue(0);
    const fastify = {
      prisma: {
        order: {
          findMany: orderFindMany,
          count: orderCount
        },
        $transaction: vi.fn().mockResolvedValue([[], 0])
      }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    await service.adminListOrders({ search: 'asha' });

    const firstFindManyCall = orderFindMany.mock.calls[0];
    expect(firstFindManyCall).toBeDefined();
    if (!firstFindManyCall) {
      throw new Error('Expected findMany to be called');
    }
    const where = firstFindManyCall[0].where as { OR: Array<unknown> };
    expect(where.OR).toEqual(
      expect.arrayContaining([
        { user: { firstName: { contains: 'asha', mode: 'insensitive' } } },
        { user: { lastName: { contains: 'asha', mode: 'insensitive' } } }
      ])
    );
  });

  it('includes customer first/last name in adminExportOrdersCsv search filter', async () => {
    const orderFindMany = vi.fn().mockResolvedValue([]);
    const fastify = {
      prisma: {
        order: {
          findMany: orderFindMany
        }
      }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    await service.adminExportOrdersCsv({
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-12-31T23:59:59.999Z',
      search: 'reddy'
    });

    const firstFindManyCall = orderFindMany.mock.calls[0];
    expect(firstFindManyCall).toBeDefined();
    if (!firstFindManyCall) {
      throw new Error('Expected findMany to be called');
    }
    const where = firstFindManyCall[0].where as { OR: Array<unknown> };
    expect(where.OR).toEqual(
      expect.arrayContaining([
        { user: { firstName: { contains: 'reddy', mode: 'insensitive' } } },
        { user: { lastName: { contains: 'reddy', mode: 'insensitive' } } }
      ])
    );
  });

  it('a full name matches when each word is found in one of the fields', async () => {
    const wordsOf = (where: unknown) => {
      const { AND } = where as { AND: Array<{ OR: unknown[] }> };
      return AND.map(({ OR }) => OR);
    };
    const { fastify, orderFindMany } = makeOrderFastify();
    const paymentFindMany = vi.fn().mockResolvedValue([]);
    Object.assign(fastify.prisma, { payment: { findMany: paymentFindMany, count: vi.fn() } });
    const service = new OrdersService(fastify);

    await service.adminListOrders({ search: ' Asha  Rao ' });
    await service.adminExportOrdersCsv({ from: '2026-01-01', to: '2026-02-01', search: 'Asha Rao' }).catch(() => undefined);
    await service.adminListPayments({ search: 'Asha Rao' });

    for (const [{ where }] of orderFindMany.mock.calls as Array<[{ where: unknown }]>) {
      const [first, second, ...rest] = wordsOf(where);
      expect(rest).toEqual([]);
      expect(first).toContainEqual({ user: { firstName: { contains: 'Asha', mode: 'insensitive' } } });
      expect(second).toContainEqual({ user: { lastName: { contains: 'Rao', mode: 'insensitive' } } });
    }
    expect(orderFindMany).toHaveBeenCalledTimes(2);
    const [first, second] = wordsOf(paymentFindMany.mock.calls[0]?.[0].where);
    expect(first).toContainEqual({ order: { user: { firstName: { contains: 'Asha', mode: 'insensitive' } } } });
    expect(second).toContainEqual({ order: { user: { lastName: { contains: 'Rao', mode: 'insensitive' } } } });
  });

  it('finds shipments by the customer name or phone, and by the name on the parcel (JCON-3)', async () => {
    const { fastify } = makeOrderFastify();
    const findMany = vi.fn().mockResolvedValue([]);
    Object.assign(fastify.prisma, { shipment: { findMany, count: vi.fn() } });

    await new OrdersService(fastify).adminListShipments({ search: 'Asha 98765' });

    const { AND } = findMany.mock.calls[0]?.[0].where as { AND: Array<{ OR: unknown[] }> };
    expect(AND).toHaveLength(2);
    expect(AND[0]!.OR).toEqual(
      expect.arrayContaining([
        { order: { user: { firstName: { contains: 'Asha', mode: 'insensitive' } } } },
        { order: { user: { lastName: { contains: 'Asha', mode: 'insensitive' } } } },
        { order: { shippingAddress: { path: ['fullName'], string_contains: 'Asha', mode: 'insensitive' } } }
      ])
    );
    expect(AND[1]!.OR).toEqual(
      expect.arrayContaining([
        { order: { user: { phone: { contains: '98765' } } } },
        { order: { shippingAddress: { path: ['phone'], string_contains: '98765' } } }
      ])
    );
  });

  it.each([
    [{ firstName: null, lastName: null, email: null, phone: '9876543210' }, '9876543210'],
    [{ firstName: null, lastName: null, email: 'asha@example.com', phone: null }, 'asha@example.com'],
    [{ firstName: 'Asha', lastName: null, email: 'asha@example.com', phone: null }, 'Asha']
  ])('names a customer without a full name in the orders and payments lists (JCON-11)', async (user, expected) => {
    const order = { id: 'o1', orderNumber: 'ORD-1', status: 'CONFIRMED', createdAt: new Date(), user, payment: null, shipment: null };
    const payment = { id: 'p1', createdAt: new Date(), updatedAt: new Date(), order: { orderNumber: 'ORD-1', user } };
    const service = new OrdersService({
      prisma: {
        order: { findMany: async () => [order], count: async () => 1 },
        payment: { findMany: async () => [payment], count: async () => 1 },
        $transaction: (queries: Array<Promise<unknown>>) => Promise.all(queries)
      }
    } as unknown as FastifyInstance);
    expect((await service.adminListOrders({})).items[0]?.customerName).toBe(expected);
    expect((await service.adminListPayments({})).items[0]?.customerName).toBe(expected);
  });
});
