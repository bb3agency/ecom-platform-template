import crypto from 'node:crypto';
import { PrismaClient, type Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrdersService } from './orders.service';

const databaseUrl = process.env.DATABASE_URL;

/** Creates its own rows and removes them again; the lists are searched by its own customer. */
describe.skipIf(!databaseUrl)('the payments list, against Postgres (M8-2)', () => {
  const unique = `payments-${crypto.randomUUID()}`;
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
  const orders = new OrdersService({ prisma } as unknown as FastifyInstance);
  // Chosen before setup: the cleanup below must never run with an id that is not set.
  const userId = crypto.randomUUID();
  const orderIds: string[] = [];

  const at = (indianTime: string) => new Date(`2027-${indianTime}+05:30`);
  const march = { from: at('03-01T00:00:00').toISOString(), to: at('03-31T23:59:59.999').toISOString() };
  const april = { from: at('04-01T00:00:00').toISOString(), to: at('04-30T23:59:59.999').toISOString() };

  /** The payments of this test's customer, by the names given in beforeAll. */
  const listed = async (query: Parameters<OrdersService['adminListPayments']>[0]) => {
    const { items, meta } = await orders.adminListPayments({ search: `Asha ${unique}`, ...query });
    return { names: items.map((item) => item.providerOrderId.replace(`${unique}-`, '')), total: meta.total };
  };

  beforeAll(async () => {
    await prisma.user.create({
      data: { id: userId, email: `${unique}@test.local`, passwordHash: 'x', firstName: 'Asha', lastName: 'Rao' }
    });
    const pay = async (name: string, data: Partial<Prisma.PaymentUncheckedCreateInput>) => {
      const orderId = crypto.randomUUID();
      await prisma.order.create({
        data: { id: orderId, orderNumber: orderId, userId, status: 'DELIVERED', shippingAddress: {}, subtotal: 1000, total: 1000 }
      });
      orderIds.push(orderId);
      await prisma.payment.create({
        data: { orderId, provider: 'RAZORPAY', providerOrderId: `${unique}-${name}`, amount: 1000, status: 'CAPTURED', ...data }
      });
    };
    await pay('cod-march-cash-april', { createdAt: at('03-31T23:45:00'), capturedAt: at('04-04T12:00:00') });
    await pay('cod-refunded', {
      createdAt: at('03-28T10:00:00'),
      capturedAt: at('04-01T00:00:00'),
      status: 'PARTIALLY_REFUNDED',
      refundedAmountPaise: 100
    });
    await pay('prepaid-march', { createdAt: at('03-31T23:59:50'), capturedAt: at('03-31T23:59:55'), method: 'upi' });
    await pay('prepaid-april', { createdAt: at('04-02T10:00:00'), capturedAt: at('04-02T10:00:03'), method: 'upi' });
    await pay('failed-april', { createdAt: at('04-03T10:00:00'), status: 'FAILED', method: 'upi' });
    await pay('unpaid-march', { createdAt: at('03-30T10:00:00'), status: 'CREATED' });
  });

  afterAll(async () => {
    await prisma.payment.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it('puts a payment in the range in which its money came in, and one without money in the range it was created', async () => {
    expect(await listed(march)).toEqual({ names: ['prepaid-march', 'unpaid-march'], total: 2 });
    expect(await listed(april)).toEqual({
      names: ['cod-march-cash-april', 'failed-april', 'prepaid-april', 'cod-refunded'],
      total: 4
    });
    expect(await listed({ from: april.from })).toEqual(await listed(april));
    expect(await listed({ to: march.to })).toEqual(await listed(march));
  });

  it('keeps the status and method filters', async () => {
    expect((await listed({ ...april, status: 'CAPTURED' })).names).toEqual(['cod-march-cash-april', 'prepaid-april']);
    expect((await listed({ ...april, status: 'PARTIALLY_REFUNDED' })).names).toEqual(['cod-refunded']);
    expect((await listed({ ...april, method: 'upi' })).names).toEqual(['failed-april', 'prepaid-april']);
  });

  it('shows every payment once over the pages, latest date first, without a range too', async () => {
    const all = ['cod-march-cash-april', 'failed-april', 'prepaid-april', 'cod-refunded', 'prepaid-march', 'unpaid-march'];
    expect(await listed({})).toEqual({ names: all, total: 6 });
    const pages = await Promise.all([1, 2, 3, 4].map((page) => listed({ page, limit: 2 })));
    expect(pages.map(({ names }) => names)).toEqual([all.slice(0, 2), all.slice(2, 4), all.slice(4), []]);
    expect(pages.every(({ total }) => total === 6)).toBe(true);
  });
});
