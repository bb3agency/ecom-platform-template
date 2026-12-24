import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { UsersService } from './users.service';

describe('UsersService listOrders', () => {
  const orderOf = (id: string, userId: string, status: string) => ({
    id,
    orderNumber: id,
    userId,
    status,
    paymentMode: 'PREPAID',
    deliveryEnabled: true,
    subtotal: 100,
    shippingCharge: 0,
    discountAmount: 0,
    total: 100,
    createdAt: new Date(),
    invoice: null,
    shipment: null
  });
  const rows = [
    orderOf('confirmed', 'user_1', 'CONFIRMED'),
    orderOf('unpaid', 'user_1', 'PENDING_PAYMENT'),
    orderOf('failed', 'user_1', 'PAYMENT_FAILED'),
    orderOf('cancelled', 'user_1', 'CANCELLED'),
    orderOf('of-another-customer', 'user_2', 'CONFIRMED')
  ];
  type Where = { userId?: string; status?: { notIn: string[] } };
  const matching = ({ where }: { where: Where }) =>
    rows.filter(
      (row) =>
        (where.userId === undefined || row.userId === where.userId) && !(where.status?.notIn ?? []).includes(row.status)
    );
  const service = new UsersService({
    prisma: {
      order: {
        findMany: async (args: { where: Where }) => matching(args),
        count: async (args: { where: Where }) => matching(args).length
      },
      $transaction: (queries: Array<Promise<unknown>>) => Promise.all(queries)
    }
  } as unknown as FastifyInstance);

  it("lists the customer's own orders without those that were never paid, and counts the same ones", async () => {
    const { items, meta } = await service.listOrders('user_1', {});
    expect(items.map(({ id }) => id)).toEqual(['confirmed', 'cancelled']);
    expect(meta).toMatchObject({ total: 2, totalPages: 1 });
  });
});
