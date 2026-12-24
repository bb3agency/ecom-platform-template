import crypto from 'node:crypto';
import { PrismaClient, type OrderStatus, type Prisma, type ShipmentStatus, type ShippingProvider } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ShippingProviderAdapter } from '@common/interfaces/shipping-provider.interface';
import { OrdersService } from '@modules/orders/orders.service';
import { bookingContentKey, isBookingRefused } from './booking-intent';
import { CourierRefusalError } from './courier-refusal';
import { isCourierCancellationLeftToMerchant, isMerchantOnlyShipmentNote } from './shipment-review';
import { wasShipmentAnnounced } from './shipment-status-notification';
import { createCartCleanupWorker } from '../../../queues/workers/cart-cleanup.worker';
import { createShippingWorker } from '../../../queues/workers/shipping.worker';

/** Only Postgres itself shows which of two writers wins and what the other one then sees. */
const databaseUrl = process.env.DATABASE_URL;

/** Creates its own orders and removes them again. Its sweep only looks at those. */
describe.skipIf(!databaseUrl)('booking a parcel, against Postgres', () => {
  const unique = `ship-test-${crypto.randomUUID()}`;
  // Chosen here and not read back from the inserts: Prisma ignores an undefined filter, so after a
  // failed setup the clean-up below would otherwise match every row in the database.
  const userId = crypto.randomUUID();
  const categoryId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const variantId = crypto.randomUUID();
  const orderIds: string[] = [];
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    await prisma.user.create({ data: { id: userId, email: `${unique}@example.com`, passwordHash: 'x' } });
    await prisma.category.create({ data: { id: categoryId, name: unique, slug: unique } });
    await prisma.product.create({
      data: { id: productId, name: unique, slug: unique, description: unique, categoryId }
    });
    await prisma.productVariant.create({
      data: { id: variantId, productId, sku: unique, name: 'v', price: 50000, weight: 300 }
    });
  });

  /** Outbox rows of one order: jobs name it at the top of the payload, messages under `data`. */
  const outboxOf = (orderId: string) => ({
    OR: [
      { payload: { path: ['orderId'], equals: orderId } },
      { payload: { path: ['data', 'orderId'], equals: orderId } }
    ]
  });

  afterAll(async () => {
    const ofOrders = { where: { orderId: { in: orderIds } } };
    for (const id of orderIds) {
      await prisma.outboxMessage.deleteMany({ where: outboxOf(id) });
    }
    await prisma.orderStatusHistory.deleteMany(ofOrders);
    await prisma.shipmentEvent.deleteMany({ where: { shipment: { orderId: { in: orderIds } } } });
    await prisma.shipment.deleteMany(ofOrders);
    await prisma.payment.deleteMany(ofOrders);
    await prisma.orderItem.deleteMany(ofOrders);
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.productVariant.deleteMany({ where: { id: variantId } });
    await prisma.product.deleteMany({ where: { id: productId } });
    await prisma.category.deleteMany({ where: { id: categoryId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  const createOrder = async (
    shipment?: {
      awbNumber: string | null;
      status?: ShipmentStatus;
      webhookPayload?: Prisma.InputJsonObject;
      provider?: ShippingProvider;
      updatedAt?: Date;
    },
    status: OrderStatus = 'PROCESSING'
  ) => {
    const id = crypto.randomUUID();
    orderIds.push(id);
    return prisma.order.create({
      data: {
        id,
        orderNumber: `${unique}-${crypto.randomUUID()}`,
        userId,
        status,
        selectedShippingProvider: 'DELHIVERY',
        subtotal: 50000,
        total: 50000,
        shippingAddress: {
          fullName: 'Asha Rao',
          phone: '9999999999',
          line1: 'Street 1',
          city: 'Hyderabad',
          state: 'Telangana',
          pincode: '500001'
        },
        items: {
          create: {
            variantId, productName: unique, variantName: 'v', sku: unique, quantity: 1, unitPrice: 50000, totalPrice: 50000
          }
        },
        payment: {
          create: { provider: 'RAZORPAY', providerOrderId: unique, providerPaymentId: unique, amount: 50000, status: 'CAPTURED' }
        },
        ...(shipment ? { shipment: { create: { provider: 'DELHIVERY', status: 'BOOKED', ...shipment } } } : {})
      }
    });
  };

  const courier = {
    createShipment: vi.fn(),
    cancelShipment: vi.fn(),
    trackShipment: vi.fn(),
    findShipmentByReference: vi.fn()
  };

  /** A worker process of its own. `gate` runs once it has read the order and not written anything. */
  const startWorker = (orderId: string | string[], gate: () => Promise<unknown> = async () => undefined) => {
    let run: ((job: { name: string; data: unknown }) => Promise<void>) | undefined;
    function FakeWorker(_name: string, processor: typeof run) {
      run = processor;
      return { on: () => undefined };
    }
    const overrides: Record<string, unknown> = {
      storeSettings: {
        findUnique: async () => {
          await gate();
          return { pickupPincode: '500001', gstin: '29ABCDE1234F1Z5', contactEmail: null };
        }
      },
      shipment: {
        findMany: (args: { where: object }) =>
          // Only the sweeps look at every row; the rest names its order.
          prisma.shipment.findMany(
            'orderId' in args.where ? args : { ...args, where: { AND: [args.where, { orderId: { in: [orderId].flat() } }] } }
          ),
        findFirst: prisma.shipment.findFirst.bind(prisma.shipment),
        updateMany: prisma.shipment.updateMany.bind(prisma.shipment)
      }
    };
    const client = new Proxy(prisma, {
      get: (target, key) => {
        if (typeof key === 'string' && key in overrides) return overrides[key];
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
    type Deps = NonNullable<Parameters<typeof createShippingWorker>[2]>;
    createShippingWorker({} as Parameters<typeof createShippingWorker>[0], { add: vi.fn() } as never, {
      Worker: FakeWorker as unknown as NonNullable<Deps['Worker']>,
      prisma: client,
      createShippingProvider: () => courier as unknown as ShippingProviderAdapter,
      createShippingAdapterForProvider: () => courier as unknown as ShippingProviderAdapter,
      sendTechnicalFailureAlert: vi.fn().mockResolvedValue(undefined)
    });
    return async (name: string, data: Record<string, unknown> = {}) => run?.({ name, data: { orderId, ...data } });
  };

  const messages = async (orderId: string) =>
    (await prisma.outboxMessage.findMany({ where: outboxOf(orderId) })).map(
      (row) => (row.payload as { template?: string }).template ?? row.jobName
    );

  it('two booking jobs at the same moment call the courier once', async () => {
    const order = await createOrder();
    courier.createShipment.mockResolvedValue({ awbNumber: `${unique}-1`, providerPayload: {} });
    let waiting = 0;
    let open: () => void = () => undefined;
    const bothHaveRead = new Promise<void>((resolve) => (open = resolve));
    const gate = async () => {
      if (++waiting === 2) open();
      await bothHaveRead;
    };
    const workers = [startWorker(order.id, gate), startWorker(order.id, gate)];
    const results = await Promise.allSettled(workers.map((run) => run('create-shipment')));

    // The one that lost fails before it reaches the courier, and its retry finds the work done.
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    await startWorker(order.id)('create-shipment');

    expect(courier.createShipment).toHaveBeenCalledTimes(1);
    expect(courier.cancelShipment).not.toHaveBeenCalled();
    expect(await prisma.order.findUnique({ where: { id: order.id }, include: { shipment: true } })).toMatchObject({
      status: 'SHIPPED',
      shipment: { status: 'BOOKED', awbNumber: `${unique}-1` }
    });
    expect(await messages(order.id)).toEqual(['OrderShipped']);
  });

  it('stores on the order why it was not booked, and removes that once it is (E6-5)', async () => {
    const order = await createOrder();
    const read = () => prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    courier.createShipment.mockResolvedValue({ awbNumber: `${unique}-weight`, providerPayload: {} });
    await prisma.productVariant.update({ where: { id: variantId }, data: { weight: null } });
    try {
      await expect(startWorker(order.id)('create-shipment')).rejects.toThrow(order.orderNumber);
      expect((await read()).shipmentBookingError).toContain(`Order ${order.orderNumber}: No weight is saved for ${unique} – v.`);
    } finally {
      await prisma.productVariant.update({ where: { id: variantId }, data: { weight: 300 } });
    }
    await startWorker(order.id)('create-shipment');
    expect(await read()).toMatchObject({ status: 'SHIPPED', shipmentBookingError: null, shipmentBookingFailedAt: null });
  });

  it('the sweep and a retried booking job ship a booked parcel once and never cancel it', async () => {
    const order = await createOrder({ awbNumber: `${unique}-2` });
    await Promise.allSettled([
      startWorker(order.id)('reconcile-booking-intents'),
      startWorker(order.id)('create-shipment'),
      startWorker(order.id)('reconcile-booking-intents')
    ]);

    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('SHIPPED');
    expect(await messages(order.id)).toEqual(['OrderShipped']);
    expect(await prisma.orderStatusHistory.count({ where: { orderId: order.id } })).toBe(1);
  });

  const intentPayload = (meta: Record<string, string | number>) => ({
    bookingIntent: { clientReference: 'x', startedAt: '2026-01-01T00:00:00.000Z', sweepRequeues: 0, ...meta }
  });

  it('two presses on "Ship order" after a refusal start one booking, which asks the courier first', async () => {
    const contentKey = bookingContentKey({ total: 50000, paymentMode: 'PREPAID', items: [{ variantId, quantity: 1, totalPrice: 50000 }] });
    const order = await createOrder({
      awbNumber: null,
      status: 'PENDING',
      webhookPayload: intentPayload({ refusedAt: '2026-01-01T01:00:00.000Z', contentKey })
    });
    const ordersService = () => {
      const service = new OrdersService({ prisma, queues: {}, log: { error: vi.fn() } } as unknown as FastifyInstance);
      vi.spyOn(service as unknown as { resolvePickupPincode: () => Promise<string> }, 'resolvePickupPincode').mockResolvedValue('500001');
      return service;
    };
    const presses = await Promise.allSettled([
      ordersService().adminShipOrder(order.id),
      ordersService().adminShipOrder(order.id)
    ]);
    expect(presses.map((press) => press.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await prisma.outboxMessage.count({ where: outboxOf(order.id) })).toBe(1);

    courier.createShipment.mockReset();
    courier.findShipmentByReference.mockReset().mockResolvedValue({ state: 'not_found', providerPayload: {} });
    courier.createShipment.mockResolvedValue({ awbNumber: `${unique}-3`, providerPayload: {} });
    await startWorker(order.id)('create-shipment');
    await startWorker(order.id)('create-shipment');
    expect(courier.findShipmentByReference).toHaveBeenCalledExactlyOnceWith('x');
    expect(courier.createShipment).toHaveBeenCalledTimes(1);
  });

  it('a refusal on the last attempt is stored, and the "shipped" message is found again by its parcel', async () => {
    const refused = await createOrder();
    courier.createShipment.mockReset().mockRejectedValueOnce(new CourierRefusalError('wallet is empty'));
    await expect(startWorker(refused.id)('create-shipment')).rejects.toThrow('wallet');
    const row = await prisma.shipment.findUniqueOrThrow({ where: { orderId: refused.id } });
    expect(row).toMatchObject({ status: 'PENDING', awbNumber: null });
    expect(isBookingRefused(row)).toBe(true);

    const shipped = await createOrder();
    courier.createShipment.mockResolvedValueOnce({ awbNumber: `${unique}-4`, providerPayload: {} });
    await startWorker(shipped.id)('create-shipment');
    expect(await wasShipmentAnnounced(prisma, shipped.id, `${unique}-4`)).toBe(true);
    expect(await wasShipmentAnnounced(prisma, shipped.id, `${unique}-other`)).toBe(false);
    expect(await wasShipmentAnnounced(prisma, refused.id, `${unique}-4`)).toBe(false);
  });

  const readOrder = (id: string) =>
    prisma.order.findUniqueOrThrow({ where: { id }, include: { shipment: true, statusHistory: true } });
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  describe('two orders in one parcel', () => {
    const cancel = async (id: string, awbNumber: string) => {
      await prisma.order.update({ where: { id }, data: { status: 'CANCELLED' } });
      await startWorker(id)('cancel-shipment', { awbNumber });
    };

    it('cancelling one leaves the parcel and the other order alone; cancelling the last one cancels the parcel', async () => {
      const kept = await createOrder({ awbNumber: `${unique}-Shared_1` }, 'SHIPPED');
      const cancelled = await createOrder({ awbNumber: `${unique}-SHARED_1` }, 'SHIPPED');
      // "_" is a wildcard in the query, so this AWB of another parcel is found by it as well.
      await createOrder({ awbNumber: `${unique}-SHAREDx1` }, 'SHIPPED');
      courier.cancelShipment.mockReset().mockResolvedValue({ cancelled: true, providerPayload: {} });

      await cancel(cancelled.id, `${unique}-SHARED_1`);
      expect(courier.cancelShipment).not.toHaveBeenCalled();
      const left = await readOrder(cancelled.id);
      // No longer in that parcel: nothing polls it, and its page offers no courier action.
      expect(left.shipment?.status).toBe('CANCELLED');
      expect(left.statusHistory).toHaveLength(1);
      expect(left.statusHistory[0]?.note).toContain(kept.orderNumber);
      expect(isMerchantOnlyShipmentNote(left.statusHistory[0]!.note)).toBe(true);
      expect(isCourierCancellationLeftToMerchant(left.statusHistory, `${unique}-SHARED_1`)).toBe(false);

      courier.trackShipment.mockReset().mockResolvedValue({ status: 'In Transit', events: [], providerPayload: {} });
      await startWorker([kept.id, cancelled.id])('poll-shipment-statuses');
      expect(courier.trackShipment).toHaveBeenCalledExactlyOnceWith(`${unique}-Shared_1`);
      expect(await readOrder(kept.id)).toMatchObject({ status: 'SHIPPED', shipment: { status: 'IN_TRANSIT' } });

      // The courier's own report goes to the order that is still in the parcel.
      await startWorker(kept.id)('update-shipment-status', {
        awb: `${unique}-Shared_1`, status: 'Delivered', description: '', location: null, occurredAt: null
      });
      expect((await readOrder(kept.id)).status).toBe('DELIVERED');
      await prisma.order.update({ where: { id: kept.id }, data: { status: 'SHIPPED' } });
      await prisma.shipment.update({ where: { orderId: kept.id }, data: { status: 'BOOKED' } });

      await cancel(kept.id, `${unique}-Shared_1`);
      expect(courier.cancelShipment).toHaveBeenCalledExactlyOnceWith(`${unique}-Shared_1`);
      expect((await readOrder(kept.id)).shipment?.status).toBe('CANCELLED');
    });

    it('both cancelled before either job ran: the parcel is cancelled', async () => {
      const first = await createOrder({ awbNumber: `${unique}-both` }, 'CANCELLED');
      const second = await createOrder({ awbNumber: `${unique}-both` }, 'CANCELLED');
      courier.cancelShipment.mockReset().mockResolvedValue({ cancelled: true, providerPayload: {} });
      await Promise.all([first, second].map(({ id }) => cancel(id, `${unique}-both`)));
      expect(courier.cancelShipment).toHaveBeenCalled();
      for (const { id } of [first, second]) {
        expect(await readOrder(id)).toMatchObject({ shipment: { status: 'CANCELLED' }, statusHistory: [] });
      }
    });

    it('a refunded order does not hold the parcel back', async () => {
      await createOrder({ awbNumber: `${unique}-refunded` }, 'REFUNDED');
      const last = await createOrder({ awbNumber: `${unique}-refunded` }, 'SHIPPED');
      courier.cancelShipment.mockReset().mockResolvedValue({ cancelled: true, providerPayload: {} });
      await cancel(last.id, `${unique}-refunded`);
      expect(courier.cancelShipment).toHaveBeenCalledTimes(1);
    });

    it('a webhook is applied to the order that still ships, not to the cancelled one', async () => {
      const cancelled = await createOrder({ awbNumber: `${unique}-hook`, status: 'CANCELLED' }, 'CANCELLED');
      const live = await createOrder({ awbNumber: `${unique}-hook` }, 'SHIPPED');
      await startWorker(live.id)('update-shipment-status', {
        awb: `${unique}-hook`, status: 'Out For Delivery', description: '', location: null, occurredAt: null
      });
      expect((await readOrder(live.id)).status).toBe('OUT_FOR_DELIVERY');
      expect((await readOrder(cancelled.id)).shipment?.status).toBe('CANCELLED');
    });
  });

  it('the poll leaves Delhivery parcels nothing touched for 30 days alone, and Shiprocket ones not', async () => {
    const parcels = [
      await createOrder({ awbNumber: `${unique}-old`, updatedAt: daysAgo(31) }, 'SHIPPED'),
      await createOrder({ awbNumber: `${unique}-old-delivered`, status: 'DELIVERED', updatedAt: daysAgo(31) }, 'SHIPPED'),
      await createOrder({ awbNumber: `${unique}-recent`, updatedAt: daysAgo(29) }, 'SHIPPED'),
      await createOrder({ awbNumber: `${unique}-old-sr`, provider: 'SHIPROCKET', updatedAt: daysAgo(120) }, 'SHIPPED')
    ];
    courier.trackShipment.mockReset().mockResolvedValue({ status: 'Delivered', events: [], providerPayload: {} });
    await startWorker(parcels.map(({ id }) => id))('poll-shipment-statuses');

    expect(courier.trackShipment.mock.calls.flat().sort()).toEqual([`${unique}-old-sr`, `${unique}-recent`]);
    const statuses = await Promise.all(parcels.map(async ({ id }) => (await readOrder(id)).status));
    expect(statuses).toEqual(['SHIPPED', 'SHIPPED', 'DELIVERED', 'DELIVERED']);
    expect(await messages(parcels[0]!.id)).toEqual([]);
  });

  it('the sweep does not ship an order whose parcel nothing touched for 30 days', async () => {
    const old = await createOrder({ awbNumber: `${unique}-sweep-old`, updatedAt: daysAgo(31) });
    const recent = await createOrder({ awbNumber: `${unique}-sweep-recent`, updatedAt: daysAgo(29) });
    await startWorker([old.id, recent.id])('reconcile-booking-intents');
    expect((await readOrder(old.id)).status).toBe('PROCESSING');
    expect(await messages(old.id)).toEqual([]);
    expect((await readOrder(recent.id)).status).toBe('SHIPPED');
  });

  describe('a second courier booking for an order that has a live AWB', () => {
    const staleIntent = () =>
      createOrder({ awbNumber: null, status: 'PENDING', webhookPayload: intentPayload({}), updatedAt: daysAgo(1) });

    it('does not replace the AWB an admin attached while the sweep waited for the courier', async () => {
      const order = await staleIntent();
      const service = new OrdersService({ prisma, queues: {}, log: { error: vi.fn() } } as unknown as FastifyInstance);
      courier.cancelShipment.mockReset();
      courier.findShipmentByReference.mockReset().mockImplementation(async () => {
        await service.adminAttachAwb(order.id, { awbNumber: `${unique}-attached` });
        return { state: 'found', awbNumber: `${unique}-found`, providerPayload: {} };
      });
      await startWorker(order.id)('reconcile-booking-intents');

      const after = await readOrder(order.id);
      expect(after).toMatchObject({ status: 'SHIPPED', shipment: { status: 'BOOKED', awbNumber: `${unique}-attached` } });
      const notes = after.statusHistory.map(({ note }) => note).filter(isMerchantOnlyShipmentNote);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain(`${unique}-attached`);
      expect(notes[0]).toContain(`${unique}-found`);
      // The customer has the attached AWB, and neither parcel is cancelled for the merchant.
      const queued = await messages(order.id);
      expect(queued.filter((name) => name === 'OrderShipped')).toHaveLength(1);
      expect(queued).not.toContain('cancel-shipment');
      expect(courier.cancelShipment).not.toHaveBeenCalled();
    });

    it('takes over the same AWB when the admin attached exactly the parcel that was found', async () => {
      const order = await staleIntent();
      const service = new OrdersService({ prisma, queues: {}, log: { error: vi.fn() } } as unknown as FastifyInstance);
      courier.findShipmentByReference.mockReset().mockImplementation(async () => {
        await service.adminAttachAwb(order.id, { awbNumber: `${unique}-same` });
        return { state: 'found', awbNumber: `${unique}-SAME`, providerPayload: {} };
      });
      await startWorker(order.id)('reconcile-booking-intents');
      const after = await readOrder(order.id);
      expect(after).toMatchObject({ status: 'SHIPPED', shipment: { awbNumber: `${unique}-SAME` } });
      expect(after.statusHistory.filter(({ note }) => isMerchantOnlyShipmentNote(note))).toEqual([]);
    });

    it('two worker processes that both booked keep the first AWB and report the other', async () => {
      const contentKey = bookingContentKey({ total: 50000, paymentMode: 'PREPAID', items: [{ variantId, quantity: 1, totalPrice: 50000 }] });
      const order = await createOrder({ awbNumber: null, status: 'PENDING', webhookPayload: intentPayload({ contentKey }) });
      courier.cancelShipment.mockReset();
      courier.findShipmentByReference.mockReset().mockResolvedValue({ state: 'not_found', providerPayload: {} });
      let bookings = 0;
      let open: () => void = () => undefined;
      const bothBooked = new Promise<void>((resolve) => (open = resolve));
      courier.createShipment.mockReset().mockImplementation(async () => {
        const awbNumber = `${unique}-double-${++bookings}`;
        if (bookings === 2) open();
        await bothBooked;
        return { awbNumber, providerPayload: {} };
      });
      await Promise.all([startWorker(order.id)('create-shipment'), startWorker(order.id)('create-shipment')]);

      expect(bookings).toBe(2);
      const after = await readOrder(order.id);
      expect(after.status).toBe('SHIPPED');
      const kept = after.shipment!.awbNumber!;
      const lost = [`${unique}-double-1`, `${unique}-double-2`].find((awb) => awb !== kept)!;
      const notes = after.statusHistory.map(({ note }) => note).filter(isMerchantOnlyShipmentNote);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain(kept);
      expect(notes[0]).toContain(lost);
      expect(await wasShipmentAnnounced(prisma, order.id, kept)).toBe(true);
      expect(await wasShipmentAnnounced(prisma, order.id, lost)).toBe(false);
      expect(await messages(order.id)).not.toContain('cancel-shipment');
    });
  });

  it('the clean-up keeps the row of a "shipped" message for 60 days, so its parcel is announced once', async () => {
    const order = await createOrder({ awbNumber: `${unique}-late` }, 'SHIPPED');
    const row = (template: string | null, age: number, queueName = 'notifications') =>
      prisma.outboxMessage.create({
        data: {
          queueName,
          jobName: 'send-primary',
          status: 'PUBLISHED',
          createdAt: daysAgo(age),
          payload: { ...(template ? { template } : {}), data: { orderId: order.id, awb: `${unique}-late`, age } }
        }
      });
    await row('OrderShipped', 8);
    await row('OrderShipped', 61);
    await row('OrderDelivered', 8);
    await row(null, 8, 'shipping');
    await row('OrderDelivered', 6);

    let run: ((job: { name: string; data: unknown }) => Promise<void>) | undefined;
    function FakeWorker(_name: string, processor: typeof run) {
      run = processor;
      return { on: () => undefined };
    }
    // The real clean-up, limited to the rows of this order.
    const scoped = {
      outboxMessage: {
        deleteMany: ({ where }: { where: Prisma.OutboxMessageWhereInput }) =>
          prisma.outboxMessage.deleteMany({ where: { AND: [where, outboxOf(order.id)] } })
      }
    };
    type CleanupDeps = NonNullable<Parameters<typeof createCartCleanupWorker>[1]>;
    createCartCleanupWorker({} as Parameters<typeof createCartCleanupWorker>[0], {
      Worker: FakeWorker,
      prisma: scoped
    } as unknown as CleanupDeps);
    await run?.({ name: 'purge-published-outbox-messages', data: {} });

    const left = await prisma.outboxMessage.findMany({ where: outboxOf(order.id), orderBy: { createdAt: 'asc' } });
    expect(left.map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ template: 'OrderShipped', data: expect.objectContaining({ age: 8 }) }),
      expect.objectContaining({ template: 'OrderDelivered', data: expect.objectContaining({ age: 6 }) })
    ]);

    courier.trackShipment.mockReset().mockResolvedValue({ status: 'In Transit', events: [], providerPayload: {} });
    await startWorker(order.id)('poll-shipment-statuses');
    expect((await readOrder(order.id)).shipment?.status).toBe('IN_TRANSIT');
    expect((await messages(order.id)).filter((name) => name === 'OrderShipped')).toHaveLength(1);
  });
});
