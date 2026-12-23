import crypto from 'node:crypto';
import { type OrderStatus, PrismaClient, type ShippingProvider } from '@prisma/client';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { registerOrdersRoutes } from './orders.routes';
import { OrdersService } from './orders.service';

const databaseUrl = process.env.DATABASE_URL;
const trackShipment = vi.fn();
vi.mock('@modules/shipping/shipping-provider', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createShippingAdapterForProvider: () => ({ trackShipment })
}));

/** Creates its own rows and removes them again; touches no other row. The courier is a stand-in. */
describe.skipIf(!databaseUrl)('the jobs of a cancelled order, against Postgres (T6-5)', () => {
  const unique = `cancel-jobs-${crypto.randomUUID()}`;
  const base = new PrismaClient({ datasourceUrl: databaseUrl! });
  /** The job (its template for a message) whose outbox row cannot be saved. */
  let failing: string | null = null;
  const jobOf = (row: { jobName: string; payload: unknown }) =>
    (row.payload as { template?: string }).template ?? row.jobName;
  const prisma = base.$extends({
    query: {
      storeSettings: {
        findUnique: async () => ({ cancellationWindowHours: 24, contactEmail: 'owner@test.local' }) as never
      },
      opsConfigSecret: { findMany: async () => [] },
      outboxMessage: {
        create: ({ args, query }) => {
          if (jobOf(args.data as { jobName: string; payload: unknown }) === failing) throw new Error('outbox write failed');
          // Already published, so that no running worker takes these jobs on.
          return query({ ...args, data: { ...args.data, status: 'PUBLISHED' } });
        }
      }
    }
  });
  const orders = new OrdersService({
    prisma,
    // No job goes straight to a queue: Redis may be away.
    queues: {},
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    checkoutRisk: {}
  } as unknown as FastifyInstance);
  // Chosen before setup: the cleanup below must never run with an id that is not set.
  const categoryId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const variantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const orderIds: string[] = [];

  /** A paid order of one item whose stock has been taken, with a parcel unless the store delivers. */
  const paidOrder = async (provider: ShippingProvider) => {
    const orderId = crypto.randomUUID();
    const number = `${unique}-${orderIds.length}`;
    await base.order.create({
      data: {
        id: orderId,
        orderNumber: number,
        userId,
        status: 'CONFIRMED',
        paymentMode: 'PREPAID',
        selectedShippingProvider: provider,
        shippingAddress: { fullName: 'T', phone: '9876543210', line1: 'L', city: 'C', state: 'S', pincode: '560001' },
        subtotal: 1000,
        total: 1000,
        items: {
          create: { variantId, productName: 'p', variantName: 'v', sku: unique, quantity: 1, unitPrice: 1000, totalPrice: 1000 }
        },
        payment: {
          create: { provider: 'RAZORPAY', providerOrderId: number, providerPaymentId: `pay_${number}`, amount: 1000, status: 'CAPTURED' }
        },
        statusHistory: {
          create: { fromStatus: 'PENDING_PAYMENT', toStatus: 'CONFIRMED', triggeredBy: 'PREPAID_CONFIRMED', note: 'Payment confirmed' }
        }
      }
    });
    orderIds.push(orderId);
    if (provider !== 'LOCAL') {
      await base.shipment.create({ data: { orderId, provider, status: 'BOOKED', awbNumber: `AWB${orderId.slice(0, 8)}` } });
    }
    return orderId;
  };
  const jobRows = (orderId: string) =>
    base.outboxMessage.findMany({
      where: {
        OR: [
          ...[['orderId'], ['data', 'orderId']].map((path) => ({ payload: { path, equals: orderId } })),
          // The message about a return names the order by its number only.
          { payload: { path: ['data', 'orderNumber'], equals: `${unique}-${orderIds.indexOf(orderId)}` } }
        ]
      }
    });
  const jobs = async (orderId: string) => (await jobRows(orderId)).map(jobOf).sort();
  const statusOf = async (orderId: string): Promise<OrderStatus> =>
    (await base.order.findUniqueOrThrow({ where: { id: orderId } })).status;
  const history = (orderId: string) => base.orderStatusHistory.count({ where: { orderId } });
  const shipmentStatus = async (orderId: string) => (await base.shipment.findUnique({ where: { orderId } }))?.status;
  const stock = async () => (await base.inventory.findUniqueOrThrow({ where: { variantId } })).quantity;

  const REFUND = 'initiate-razorpay-refund';
  const MESSAGE = 'OrderCancelled';
  const COURIER = 'cancel-shipment';
  type Path = [name: string, provider: ShippingProvider, jobs: string[], cancel: (orderId: string) => Promise<unknown>];
  const paths: Path[] = [
    ['the customer cancels', 'DELHIVERY', [REFUND, MESSAGE, COURIER], (id) => orders.cancelMyOrder(userId, id)],
    ['an admin cancels', 'DELHIVERY', [REFUND, MESSAGE, COURIER], (id) => orders.adminCancelOrder(id)],
    [
      'an admin sets the status to cancelled',
      'DELHIVERY',
      [REFUND, MESSAGE, COURIER],
      (id) => orders.adminUpdateOrderStatus(id, { status: 'CANCELLED' })
    ],
    [
      'an admin sets the status of a store-delivered order to cancelled',
      'LOCAL',
      [REFUND, MESSAGE],
      (id) => orders.adminUpdateOrderStatus(id, { status: 'CANCELLED' })
    ],
    [
      'the courier check finds the parcel cancelled',
      'DELHIVERY',
      [REFUND, MESSAGE],
      async (id) => orders.adminSyncShipmentStatus((await base.shipment.findUniqueOrThrow({ where: { orderId: id } })).id)
    ]
  ];

  beforeAll(async () => {
    vi.stubEnv('RESEND_API_KEY', '');
    await base.user.create({ data: { id: userId, email: `${unique}@test.local`, passwordHash: 'x' } });
    await base.user.create({ data: { id: adminId, email: `admin-${unique}@test.local`, passwordHash: 'x', role: 'ADMIN' } });
    await base.category.create({ data: { id: categoryId, name: unique, slug: unique } });
    await base.product.create({ data: { id: productId, name: unique, slug: unique, description: unique, categoryId } });
    await base.productVariant.create({ data: { id: variantId, productId, sku: unique, name: 'v', price: 1000 } });
    await base.inventory.create({ data: { variantId, quantity: 0 } });
  });

  beforeEach(() => {
    failing = null;
    trackShipment.mockReset().mockResolvedValue({ status: 'CANCELLED', events: [], providerPayload: {} });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    const ofOrders = { orderId: { in: orderIds } };
    await base.idempotencyRecord.deleteMany({ where: { idempotencyKey: { startsWith: unique } } });
    await base.returnRequest.deleteMany({ where: ofOrders });
    for (const orderId of orderIds) {
      await base.outboxMessage.deleteMany({ where: { id: { in: (await jobRows(orderId)).map(({ id }) => id) } } });
    }
    await base.inventoryAdjustment.deleteMany({ where: { variantId } });
    await base.shipment.deleteMany({ where: ofOrders });
    await base.payment.deleteMany({ where: ofOrders });
    await base.orderStatusHistory.deleteMany({ where: ofOrders });
    await base.orderItem.deleteMany({ where: ofOrders });
    await base.order.deleteMany({ where: { id: { in: orderIds } } });
    await base.product.deleteMany({ where: { id: productId } });
    await base.category.deleteMany({ where: { id: categoryId } });
    await base.user.deleteMany({ where: { id: { in: [userId, adminId] } } });
    await base.$disconnect();
  });

  it.each(paths.flatMap(([name, provider, expected, cancel]) => expected.map((job) => ({ name, provider, expected, cancel, job }))))(
    '$name: when $job cannot be saved nothing is cancelled, and the repeat queues every job once',
    async ({ provider, expected, cancel, job }) => {
      const orderId = await paidOrder(provider);
      const before = [await history(orderId), await shipmentStatus(orderId), await stock()];

      failing = job;
      await expect(cancel(orderId)).rejects.toThrow('outbox write failed');
      expect(await statusOf(orderId)).toBe('CONFIRMED');
      expect(await jobs(orderId)).toEqual([]);
      expect([await history(orderId), await shipmentStatus(orderId), await stock()]).toEqual(before);

      failing = null;
      await cancel(orderId);
      expect(await statusOf(orderId)).toBe('CANCELLED');
      expect(await jobs(orderId)).toEqual([...expected].sort());
    }
  );

  it('an admin refund whose job cannot be saved leaves no debt behind and can be repeated', async () => {
    const orderId = await paidOrder('DELHIVERY');
    const refund = () => orders.adminUpdateOrderStatus(orderId, { status: 'REFUNDED', refundAmountPaise: 400 });
    const owed = async () => (await base.payment.findUniqueOrThrow({ where: { orderId } })).refundOwedPaise;
    failing = REFUND;
    await expect(refund()).rejects.toThrow('outbox write failed');
    expect(await owed()).toBe(0);
    failing = null;
    await refund();
    expect(await owed()).toBe(400);
    expect((await jobRows(orderId)).map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ orderId, refundAmountPaise: 400, recordedOwed: true })
    ]);
  });

  it.each(paths)('%s twice at the same moment: every job is queued once', async (_name, provider, expected, cancel) => {
    const orderId = await paidOrder(provider);
    await Promise.allSettled([cancel(orderId), cancel(orderId)]);
    await Promise.allSettled([cancel(orderId)]);
    expect(await statusOf(orderId)).toBe('CANCELLED');
    expect(await jobs(orderId)).toEqual([...expected].sort());
  });

  describe('the two admin routes that cancel an order (V8-1)', () => {
    const server = Fastify();
    let requests = 0;
    const send = (method: 'POST' | 'PATCH', orderId: string, payload: Record<string, unknown>) =>
      server.inject({
        method,
        url: `/api/v1/admin/orders/${orderId}/${method === 'POST' ? 'cancel' : 'status'}`,
        headers: { 'idempotency-key': `${unique}-${++requests}` },
        payload
      });

    beforeAll(async () => {
      await registerGlobalErrorHandler(server);
      server.decorate('prisma', prisma as never);
      server.decorate('checkoutRisk', {} as never);
      server.decorateRequest('jwtVerify', async function (this: { user?: unknown }) {
        this.user = { sub: adminId, role: 'ADMIN', permissions: ['orders:write', 'orders:refund'] };
        return this.user;
      } as never);
      await registerOrdersRoutes(server);
      await server.ready();
    }, 30_000);
    afterAll(() => server.close());

    it.each<[string, ShippingProvider, string | undefined]>([
      ['a courier order with a reason', 'DELHIVERY', 'Out of stock'],
      ['a courier order without a reason', 'DELHIVERY', undefined],
      ['a store-delivered order', 'LOCAL', 'Out of stock']
    ])('do the same for %s, and always refund all of it', async (_name, provider, text) => {
      const outcome = async (cancel: (orderId: string) => ReturnType<typeof send>) => {
        const orderId = await paidOrder(provider);
        const before = await stock();
        const response = await cancel(orderId);
        expect(response.statusCode).toBe(200);
        const { orderNumber } = await base.order.findUniqueOrThrow({ where: { id: orderId } });
        // The two orders differ in their id, number and parcel only.
        const neutral = (value: unknown) =>
          JSON.parse(
            JSON.stringify(value).replaceAll(orderId, 'ID').replaceAll(orderNumber, 'NUMBER').replaceAll(orderId.slice(0, 8), 'ID')
          ) as unknown;
        const answer = response.json() as { status: string; statusHistory: Array<{ toStatus: string; note: string }> };
        return {
          jobs: neutral(
            (await jobRows(orderId))
              .map(({ queueName, jobName, jobId, payload }) => ({ queueName, jobName, jobId, payload }))
              .sort((a, b) => a.jobName.localeCompare(b.jobName))
          ),
          answer: [Object.keys(answer).sort(), answer.status, answer.statusHistory.find((row) => row.toStatus === 'CANCELLED')?.note],
          history: await base.orderStatusHistory.findMany({
            where: { orderId, toStatus: 'CANCELLED' },
            select: { fromStatus: true, triggeredBy: true, note: true }
          }),
          stock: [
            (await stock()) - before,
            neutral((await base.inventoryAdjustment.findMany({ where: { orderId } })).map(({ type, delta, reason }) => ({ type, delta, reason })))
          ]
        };
      };
      const cancelled = await outcome((id) => send('POST', id, text ? { reason: text } : {}));
      const statusSet = await outcome((id) =>
        send('PATCH', id, { status: 'CANCELLED', refundAmountPaise: 200, ...(text ? { note: text } : {}) })
      );
      expect(statusSet).toEqual(cancelled);
      expect(JSON.stringify(statusSet.jobs)).not.toContain('refundAmountPaise');
    });

    it('used at the same moment give one refund, one message and one courier cancellation', async () => {
      for (const order of [['POST', 'PATCH'], ['PATCH', 'POST']] as const) {
        const orderId = await paidOrder('DELHIVERY');
        const before = await stock();
        const answers = await Promise.all(
          order.map((method) => send(method, orderId, method === 'PATCH' ? { status: 'CANCELLED' } : {}))
        );
        expect(answers.some(({ statusCode }) => statusCode === 200)).toBe(true);
        expect(await statusOf(orderId)).toBe('CANCELLED');
        expect(await jobs(orderId)).toEqual([REFUND, MESSAGE, COURIER].sort());
        expect(await stock()).toBe(before + 1);
        // Asked again: the status route shows the order, the cancel route says it is over.
        expect((await send('PATCH', orderId, { status: 'CANCELLED' })).statusCode).toBe(200);
        expect((await send('POST', orderId, {})).statusCode).toBe(409);
        expect(await jobs(orderId)).toHaveLength(3);
      }
    });

    it('the status route answers as before for an order that is past cancelling', async () => {
      const orderId = await paidOrder('DELHIVERY');
      await base.order.update({ where: { id: orderId }, data: { status: 'DELIVERED' } });
      const answer = await send('PATCH', orderId, { status: 'CANCELLED' });
      expect(answer.statusCode).toBe(409);
      expect(answer.json().error).toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
        message: 'Cannot transition order from DELIVERED to CANCELLED'
      });
      expect(await jobs(orderId)).toEqual([]);
    });
  });

  describe('the refund of a completed return (V8-3) and the message about a return (H8-4)', () => {
    const RETURN_MESSAGE = 'ReturnRequestUpdate';
    const returnWithStatus = async (status: 'REQUESTED' | 'PICKED_UP') => {
      const orderId = await paidOrder('DELHIVERY');
      await base.order.update({ where: { id: orderId }, data: { status: 'DELIVERED' } });
      const item = await base.orderItem.findFirstOrThrow({ where: { orderId } });
      const { id } = await base.returnRequest.create({
        data: { orderId, userId, items: [{ orderItemId: item.id, quantity: 1 }], reason: 'damaged', status }
      });
      return { orderId, id };
    };
    const complete = (id: string) => orders.adminUpdateReturnRequest('admin_1', id, { status: 'REFUNDED' });
    const state = async (orderId: string, id: string) => ({
      return: (await base.returnRequest.findUniqueOrThrow({ where: { id } })).status,
      owed: (await base.payment.findUniqueOrThrow({ where: { orderId } })).refundOwedPaise,
      history: await history(orderId),
      stock: await stock(),
      jobs: await jobs(orderId)
    });

    it.each([REFUND, RETURN_MESSAGE])('when %s cannot be saved the return stays open; the repeat queues both once', async (job) => {
      const { orderId, id } = await returnWithStatus('PICKED_UP');
      const before = await state(orderId, id);
      failing = job;
      await expect(complete(id)).rejects.toThrow('outbox write failed');
      expect(await state(orderId, id)).toEqual(before);

      failing = null;
      await complete(id);
      expect(await state(orderId, id)).toEqual({
        return: 'REFUNDED',
        owed: 1000,
        history: before.history + 1,
        stock: before.stock + 1,
        jobs: [RETURN_MESSAGE, REFUND]
      });
      expect((await jobRows(orderId)).filter(({ queueName }) => queueName === 'refunds')).toMatchObject([
        {
          queueName: 'refunds',
          jobId: `initiate-razorpay-refund-return-${id}`,
          payload: { orderId, refundAmountPaise: 1000, initiatedBy: 'ADMIN', recordedOwed: true }
        }
      ]);
    });

    it('a double click queues it once and tells the customer once', async () => {
      const { orderId, id } = await returnWithStatus('PICKED_UP');
      const before = await stock();
      await Promise.allSettled([complete(id), complete(id)]);
      await complete(id);
      expect(await state(orderId, id)).toMatchObject({ return: 'REFUNDED', owed: 1000, stock: before + 1, jobs: [RETURN_MESSAGE, REFUND] });
    });

    it('an approval is saved together with its message, or not at all', async () => {
      const { orderId, id } = await returnWithStatus('REQUESTED');
      const approve = () => orders.adminUpdateReturnRequest('admin_1', id, { status: 'APPROVED', adminNote: 'We collect it' });
      failing = RETURN_MESSAGE;
      await expect(approve()).rejects.toThrow('outbox write failed');
      expect(await state(orderId, id)).toMatchObject({ return: 'REQUESTED', jobs: [] });

      failing = null;
      await approve();
      // Saved again without a change of status: no second message.
      await approve();
      expect(await jobRows(orderId)).toMatchObject([
        {
          queueName: 'notifications',
          jobName: 'send-primary',
          jobId: expect.stringContaining(`return-request-update-${id}-APPROVED-`),
          payload: { email: `${unique}@test.local`, data: { returnStatus: 'APPROVED', note: 'We collect it' } }
        }
      ]);
    });
  });
});
