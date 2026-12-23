import { OrderStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fastJson from 'fast-json-stringify';
import { adminOrderBoardSchema } from './orders.schemas';
import { OrdersService } from './orders.service';

function buildOrder(overrides?: Partial<Record<string, unknown>>) {
  return {
    id: 'order_1',
    orderNumber: 'ORD-2026-00001',
    status: OrderStatus.CONFIRMED,
    paymentMode: 'PREPAID',
    total: 10000,
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    user: { firstName: 'Test', lastName: 'User', phone: '9999999999' },
    shipment: null,
    ...overrides
  };
}

function buildFastify(orders: unknown[]) {
  return {
    prisma: {
      order: {
        // Answers like the database: by status, in the asked order, up to the asked number.
        findMany: vi.fn(
          async (args: { where: { status: unknown }; orderBy: { createdAt: 'asc' | 'desc' }; take: number }) => {
            const { status } = args.where;
            const wanted = typeof status === 'string' ? [status] : (status as { in: string[] }).in;
            const direction = args.orderBy.createdAt === 'asc' ? 1 : -1;
            return (orders as Array<{ status: string; createdAt: Date }>)
              .filter((order) => wanted.includes(order.status))
              .sort((a, b) => direction * (a.createdAt.getTime() - b.createdAt.getTime()))
              .slice(0, args.take);
          }
        ),
        groupBy: vi.fn(async () =>
          [...new Set((orders as Array<{ status: string }>).map(({ status }) => status))].map((status) => ({
            status,
            _count: { _all: (orders as Array<{ status: string }>).filter((order) => order.status === status).length }
          }))
        )
      }
    },
    log: { error: vi.fn() }
  } as unknown as FastifyInstance;
}

describe('OrdersService adminGetOrderBoard', () => {
  it('groups orders by status into columns', async () => {
    const orders = [
      buildOrder({ id: 'o1', status: OrderStatus.CONFIRMED }),
      buildOrder({ id: 'o2', status: OrderStatus.SHIPPED, shipment: { awbNumber: 'AWB001', labelUrl: 'https://label.url/1', status: 'BOOKED' } }),
      buildOrder({ id: 'o3', status: OrderStatus.DELIVERED, paymentMode: 'COD' })
    ];
    const fastify = buildFastify(orders);
    const service = new OrdersService(fastify);

    const result = await service.adminGetOrderBoard();

    expect(result.columns).toHaveProperty('CONFIRMED');
    expect(result.columns).toHaveProperty('PROCESSING');
    expect(result.columns).toHaveProperty('SHIPPED');
    expect(result.columns).toHaveProperty('OUT_FOR_DELIVERY');
    expect(result.columns).toHaveProperty('DELIVERED');
    expect(result.columns).toHaveProperty('CANCELLED');

    expect(result.columns.CONFIRMED).toHaveLength(1);
    expect(result.columns.CONFIRMED![0]).toMatchObject({ id: 'o1', status: 'CONFIRMED', paymentMode: 'PREPAID' });

    expect(result.columns.SHIPPED).toHaveLength(1);
    expect(result.columns.SHIPPED![0]).toMatchObject({
      id: 'o2',
      awbNumber: 'AWB001',
      labelUrl: 'https://label.url/1',
      shipmentStatus: 'BOOKED'
    });

    expect(result.columns.DELIVERED).toHaveLength(1);
    expect(result.columns.DELIVERED![0]).toMatchObject({ id: 'o3', paymentMode: 'COD' });
  });

  it('returns empty arrays for columns with no orders', async () => {
    const fastify = buildFastify([]);
    const service = new OrdersService(fastify);

    const result = await service.adminGetOrderBoard();

    expect(result.columns.CONFIRMED).toEqual([]);
    expect(result.columns.PROCESSING).toEqual([]);
    expect(result.columns.SHIPPED).toEqual([]);
  });

  it('includes awbNumber null and labelUrl null when no shipment', async () => {
    const fastify = buildFastify([buildOrder({ id: 'o1', status: OrderStatus.CONFIRMED })]);
    const service = new OrdersService(fastify);

    const result = await service.adminGetOrderBoard();

    expect(result.columns.CONFIRMED![0]).toMatchObject({
      awbNumber: null,
      labelUrl: null,
      shipmentStatus: null
    });
  });

  it('caps each column at 100 orders', async () => {
    const orders = Array.from({ length: 150 }, (_, i) =>
      buildOrder({ id: `o${i}`, status: OrderStatus.CONFIRMED })
    );
    const fastify = buildFastify(orders);
    const service = new OrdersService(fastify);

    const result = await service.adminGetOrderBoard();

    expect(result.columns.CONFIRMED).toHaveLength(100);
  });

  it('formats createdAt as ISO string', async () => {
    const date = new Date('2026-05-01T12:00:00.000Z');
    const fastify = buildFastify([buildOrder({ id: 'o1', status: OrderStatus.CONFIRMED, createdAt: date })]);
    const service = new OrdersService(fastify);

    const result = await service.adminGetOrderBoard();

    expect(result.columns.CONFIRMED![0]!.createdAt).toBe(date.toISOString());
  });

  it('builds customerName from firstName and lastName', async () => {
    const fastify = buildFastify([
      buildOrder({ id: 'o1', status: OrderStatus.CONFIRMED, user: { firstName: 'John', lastName: 'Doe', phone: '9876543210' } })
    ]);
    const service = new OrdersService(fastify);

    const result = await service.adminGetOrderBoard();

    expect(result.columns.CONFIRMED![0]!.customerName).toBe('John Doe');
  });

  const daysAgo = (days: number) => new Date(Date.parse('2026-05-01T00:00:00.000Z') - days * 86_400_000);

  it('keeps the oldest open order on the board, however many newer orders there are', async () => {
    const orders = [
      buildOrder({ id: 'stuck', status: OrderStatus.CONFIRMED, createdAt: daysAgo(400) }),
      ...Array.from({ length: 120 }, (_, i) =>
        buildOrder({ id: `new_${i}`, status: OrderStatus.CONFIRMED, createdAt: daysAgo(i / 24) })
      ),
      ...Array.from({ length: 600 }, (_, i) =>
        buildOrder({ id: `done_${i}`, status: OrderStatus.DELIVERED, createdAt: daysAgo(i / 24) })
      )
    ];
    const result = await new OrdersService(buildFastify(orders)).adminGetOrderBoard();

    expect(result.columns.CONFIRMED).toHaveLength(100);
    // Shown newest first, as before.
    expect(result.columns.CONFIRMED.at(-1)?.id).toBe('stuck');
    // Finished orders: the latest ones matter.
    expect(result.columns.DELIVERED[0]?.id).toBe('done_0');
    expect(result.totals).toMatchObject({ CONFIRMED: 121, DELIVERED: 600, SHIPPED: 0 });
  });

  it('sends the totals through the response schema', async () => {
    const result = await new OrdersService(buildFastify([buildOrder()])).adminGetOrderBoard();
    const stringify = fastJson(
      adminOrderBoardSchema.response[200] as unknown as Parameters<typeof fastJson>[0]
    );
    const sent = JSON.parse(stringify(result));
    expect(sent.totals.CONFIRMED).toBe(1);
    expect(sent.columns.CONFIRMED).toHaveLength(1);
  });

  it('offers Ship again on a booking the courier refused, and not while one may be running', async () => {
    const shipment = (meta: Record<string, unknown>) => ({
      awbNumber: null,
      labelUrl: null,
      status: 'PENDING',
      webhookPayload: { bookingIntent: { clientReference: 'ORD-1', startedAt: '2026-05-01T00:00:00.000Z', sweepRequeues: 0, ...meta } }
    });
    const orders = [
      buildOrder({ id: 'refused', payment: { status: 'CAPTURED' }, shipment: shipment({ refusedAt: '2026-05-01T01:00:00.000Z' }) }),
      buildOrder({ id: 'running', payment: { status: 'CAPTURED' }, shipment: shipment({}) })
    ];
    const fastify = buildFastify(orders);
    const { columns } = await new OrdersService(fastify).adminGetOrderBoard();
    expect(Object.fromEntries((columns.CONFIRMED ?? []).map((card) => [card.id, card.canShipNow]))).toEqual({
      refused: true,
      running: false
    });
    expect(JSON.stringify(columns)).not.toContain('bookingIntent');
    const findMany = vi.mocked(fastify.prisma.order.findMany);
    expect(findMany.mock.calls[0]?.[0]?.select?.shipment).toMatchObject({ select: { webhookPayload: true } });
  });
});
