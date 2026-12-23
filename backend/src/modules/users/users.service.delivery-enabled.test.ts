import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import * as schemas from './users.schemas';
import { UsersService } from './users.service';

/** Order lists must say whether each order has delivery, and the schemas must not strip it. */
describe('deliveryEnabled on order lists', () => {
  const row = {
    id: 'order_1',
    orderNumber: 'ORD-1',
    status: 'CONFIRMED',
    paymentMode: 'PREPAID',
    deliveryEnabled: false,
    subtotal: 100,
    shippingCharge: 0,
    discountAmount: 0,
    total: 100,
    createdAt: new Date(),
    invoice: null,
    shipment: null
  };
  const service = new UsersService({
    prisma: {
      // Returns only the selected columns, as Prisma does.
      order: {
        findMany: async ({ select }: { select?: Record<string, unknown> }) => [
          select ? Object.fromEntries(Object.entries(row).filter(([key]) => key in select)) : row
        ],
        count: async () => 1
      },
      user: { findFirst: async () => ({ id: 'user_1' }) },
      $transaction: (queries: Array<Promise<unknown>>) => Promise.all(queries)
    }
  } as unknown as FastifyInstance);

  it.each([
    ['customer list', schemas.listOrdersSchema.response[200], () => service.listOrders('user_1', {})],
    ['admin customer orders', schemas.adminGetCustomerOrdersSchema.response[200], () => service.adminGetCustomerOrders('user_1', {})]
  ])('%s', async (_name, schema, run) => {
    const app = Fastify();
    app.get('/orders', { schema: { response: { 200: schema } } }, run);
    const response = await app.inject({ url: '/orders' });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { items: unknown[] }).items[0]).toMatchObject({ deliveryEnabled: false });
    // The customer's list needs the payment mode as well (JCON-9).
    if (_name === 'customer list') {
      expect((response.json() as { items: unknown[] }).items[0]).toMatchObject({ paymentMode: 'PREPAID' });
    }
    await app.close();
  });
});
