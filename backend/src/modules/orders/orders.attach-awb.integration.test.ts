import crypto from 'node:crypto';
import { type Prisma, PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShippingWorker } from '../../../queues/workers/shipping.worker';
import { OrdersService } from './orders.service';

const databaseUrl = process.env.DATABASE_URL;
const findShipmentByAwb = vi.fn();
const couriers = {
  delhivery: { trackShipment: vi.fn(), cancelShipment: vi.fn() },
  shiprocket: { trackShipment: vi.fn(), cancelShipment: vi.fn(), findShipmentByAwb }
};
vi.mock('@modules/shipping/shipping-provider', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createShippingAdapterForProvider: (key: keyof typeof couriers) => couriers[key]
}));

/** Creates its own rows and removes them again; touches no other row. The courier is a stand-in. */
describe.skipIf(!databaseUrl)('attaching an AWB, against Postgres', () => {
  const unique = `attach-awb-${crypto.randomUUID()}`;
  const base = new PrismaClient({ datasourceUrl: databaseUrl! });
  const settings = {
    notifyEmailEnabled: true,
    notifySmsEnabled: false,
    notifyWhatsappEnabled: false,
    primaryNotificationChannels: { OrderShipped: ['EMAIL'] }
  };
  const prisma = base.$extends({
    query: {
      storeSettings: { findUnique: async () => settings as never },
      opsConfigSecret: { findMany: async () => [] },
      // Already published, so that no running worker sends or books anything for these orders.
      outboxMessage: { create: ({ args, query }) => query({ ...args, data: { ...args.data, status: 'PUBLISHED' } }) }
    }
  });
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  let orders: OrdersService;
  const userIds: string[] = [];
  const orderIds: string[] = [];

  const createUser = async (contact: { email?: string; phone?: string }) => {
    const user = await base.user.create({ data: { passwordHash: 'x', ...contact } });
    userIds.push(user.id);
    return user.id;
  };
  const createOrder = async (data: Partial<Prisma.OrderUncheckedCreateInput> = {}, userId = userIds[0]!) => {
    const order = await base.order.create({
      data: {
        orderNumber: `${unique}-${orderIds.length}`,
        userId,
        status: 'PROCESSING',
        paymentMode: 'PREPAID',
        selectedShippingProvider: 'SHIPROCKET',
        shippingAddress: {},
        subtotal: 1000,
        total: 1000,
        ...data,
        payment: {
          create: { provider: 'RAZORPAY', providerOrderId: `${unique}-${orderIds.length}`, amount: 1000, status: 'CAPTURED' }
        }
      } as Prisma.OrderUncheckedCreateInput
    });
    orderIds.push(order.id);
    return order.id;
  };
  const awb = () => `AB${crypto.randomUUID().replace(/-/g, '').slice(0, 14).toUpperCase()}`;
  const shipmentOf = (orderId: string) =>
    base.shipment.findUnique({ where: { orderId }, select: { awbNumber: true, status: true } });
  const codes = (results: PromiseSettledResult<unknown>[]) =>
    results.map((result) => (result.status === 'fulfilled' ? 'OK' : ((result.reason as { code?: string }).code ?? String(result.reason))));

  beforeAll(async () => {
    vi.stubEnv('RESEND_API_KEY', 'test');
    vi.stubEnv('RESEND_FROM', 'shop@test.local');
    orders = new OrdersService({ prisma, log, checkoutRisk: {} } as unknown as FastifyInstance);
    await createUser({ email: `${unique}@test.local` });
  });

  beforeEach(() => {
    findShipmentByAwb.mockReset().mockResolvedValue({ state: 'not_found', providerPayload: {} });
    for (const courier of Object.values(couriers)) {
      courier.trackShipment.mockReset().mockResolvedValue({ status: 'In Transit', events: [] });
      courier.cancelShipment.mockReset().mockResolvedValue({ cancelled: true });
    }
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    const ofOrders = { orderId: { in: orderIds } };
    for (const orderId of orderIds) {
      await base.outboxMessage.deleteMany({
        where: { OR: [['orderId'], ['data', 'orderId']].map((path) => ({ payload: { path, equals: orderId } })) }
      });
    }
    await base.shipmentEvent.deleteMany({ where: { shipment: ofOrders } });
    await base.shipment.deleteMany({ where: ofOrders });
    await base.payment.deleteMany({ where: ofOrders });
    await base.orderStatusHistory.deleteMany({ where: ofOrders });
    await base.order.deleteMany({ where: { id: { in: orderIds } } });
    await base.user.deleteMany({ where: { id: { in: userIds } } });
    await base.$disconnect();
  });

  it('attaches nothing when the order was cancelled while the courier was asked (SX-3)', async () => {
    const orderId = await createOrder({ status: 'SHIPPED' });
    await base.shipment.create({ data: { orderId, provider: 'SHIPROCKET', status: 'CANCELLED', awbNumber: 'DEAD' } });
    findShipmentByAwb.mockImplementation(async () => {
      await base.order.update({ where: { id: orderId }, data: { status: 'CANCELLED' } });
      return { state: 'not_found', providerPayload: {} };
    });
    await expect(orders.adminAttachAwb(orderId, { awbNumber: awb() })).rejects.toMatchObject({
      code: 'INVALID_STATUS_TRANSITION',
      statusCode: 422
    });
    expect(await shipmentOf(orderId)).toEqual({ awbNumber: 'DEAD', status: 'CANCELLED' });
    expect(await base.orderStatusHistory.count({ where: { orderId } })).toBe(0);
  });

  it('records the status the order had under the lock (SX-3)', async () => {
    const orderId = await createOrder({ status: 'CONFIRMED' });
    findShipmentByAwb.mockImplementation(async () => {
      await base.order.update({ where: { id: orderId }, data: { status: 'PROCESSING' } });
      return { state: 'not_found', providerPayload: {} };
    });
    await expect(orders.adminAttachAwb(orderId, { awbNumber: awb() })).resolves.toMatchObject({ attached: true });
    expect(await base.orderStatusHistory.findMany({ where: { orderId }, select: { fromStatus: true, toStatus: true } })).toEqual([
      { fromStatus: 'PROCESSING', toStatus: 'SHIPPED' }
    ]);
  });

  it.each(['before', 'while the courier is asked'])('attaches nothing when the whole payment goes back: refund started %s (SX-4)', async (when) => {
    const orderId = await createOrder();
    const refund = () => base.payment.update({ where: { orderId }, data: { refundOwedPaise: 1000 } });
    if (when === 'before') await refund();
    else {
      findShipmentByAwb.mockImplementation(async () => {
        await refund();
        return { state: 'not_found', providerPayload: {} };
      });
    }
    await expect(orders.adminAttachAwb(orderId, { awbNumber: awb() })).rejects.toMatchObject({
      statusCode: 422,
      message: 'All the money for this order is being refunded, so it must not be shipped.'
    });
    expect(await shipmentOf(orderId)).toBeNull();
    expect(await base.order.findUnique({ where: { id: orderId }, select: { status: true } })).toEqual({ status: 'PROCESSING' });
  });

  it('still attaches when only part of the money goes back', async () => {
    const orderId = await createOrder();
    await base.payment.update({ where: { orderId }, data: { refundOwedPaise: 400 } });
    await expect(orders.adminAttachAwb(orderId, { awbNumber: awb() })).resolves.toMatchObject({ attached: true });
  });

  it('asks about one of two orders that get the same AWB at the same moment (SX-7)', async () => {
    for (let round = 0; round < 10; round += 1) {
      const pair = [await createOrder(), await createOrder()];
      const number = awb();
      const results = await Promise.allSettled([
        orders.adminAttachAwb(pair[0]!, { awbNumber: number }),
        orders.adminAttachAwb(pair[1]!, { awbNumber: number.toLowerCase() })
      ]);
      expect(codes(results).sort()).toEqual(['CONFLICT', 'OK']);
      const refused = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
      expect(refused.reason).toMatchObject({ statusCode: 409, details: { hintKey: 'awb_on_other_order' } });
    }
  }, 30_000);

  it('attaches, confirmed duplicates and cancellations at the same moment never deadlock', async () => {
    for (let round = 0; round < 10; round += 1) {
      const ids = [await createOrder(), await createOrder(), await createOrder()];
      const numbers = [awb(), awb()];
      const results = codes(
        await Promise.allSettled([
          ...ids.flatMap((id, index) => [
            orders.adminAttachAwb(id, { awbNumber: numbers[index % 2]!, confirmDuplicateAwb: true }),
            orders.adminAttachAwb(id, { awbNumber: numbers[(index + 1) % 2]! })
          ]),
          base.$transaction([
            base.order.update({ where: { id: ids[0]! }, data: { status: 'CANCELLED' } }),
            base.shipment.updateMany({ where: { orderId: ids[0]! }, data: { status: 'CANCELLED' } })
          ])
        ])
      );
      expect(results.filter((code) => !['OK', 'CONFLICT', 'VALIDATION_ERROR', 'INVALID_STATUS_TRANSITION'].includes(code))).toEqual([]);
    }
  }, 60_000);

  it('says whether the customer can be told, on the channels the store chose (OX-3)', async () => {
    const reachable = await createOrder();
    await expect(orders.adminAttachAwb(reachable, { awbNumber: awb() })).resolves.toMatchObject({ customerNotified: true });

    const phoneOnly = await createUser({ phone: `9${String(Date.now()).slice(-9)}` });
    const orderId = await createOrder({}, phoneOnly);
    await expect(orders.adminAttachAwb(orderId, { awbNumber: awb() })).resolves.toMatchObject({
      attached: true,
      customerNotified: false
    });
    await expect(orders.adminRetriggerNotification(orderId, {})).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
      message: 'Nothing was sent: this message goes by email, and the customer has no email address.'
    });
    expect(await base.outboxMessage.count({ where: { payload: { path: ['data', 'orderId'], equals: orderId } } })).toBe(0);
  });

  describe('a parcel that travels with another courier than the order was priced with (C6-2)', () => {
    const parcelOf = (orderId: string) =>
      base.shipment.findUniqueOrThrow({
        where: { orderId },
        select: { id: true, provider: true, awbNumber: true, trackingUrl: true, labelUrl: true, shiprocketShipmentId: true }
      });

    it('stores that courier with its own link, tells the customer that link, and asks that courier from then on', async () => {
      const orderId = await createOrder();
      const number = awb();
      await orders.adminAttachAwb(orderId, { awbNumber: number, provider: 'DELHIVERY', shiprocketShipmentId: '77' });

      const parcel = await parcelOf(orderId);
      const trackingUrl = `https://www.delhivery.com/track/package/${number}`;
      expect(parcel).toMatchObject({ provider: 'DELHIVERY', trackingUrl, shiprocketShipmentId: null });
      expect(findShipmentByAwb).not.toHaveBeenCalled();
      const message = await base.outboxMessage.findFirstOrThrow({
        where: { payload: { path: ['data', 'orderId'], equals: orderId } }
      });
      expect(message.payload).toMatchObject({ template: 'OrderShipped', data: { awb: number, trackingUrl } });

      await expect(orders.adminSyncShipmentStatus(parcel.id)).resolves.toMatchObject({ synced: true, shipmentStatus: 'IN_TRANSIT' });
      expect(couriers.delhivery.trackShipment).toHaveBeenCalledWith(number);
      expect(couriers.shiprocket.trackShipment).not.toHaveBeenCalled();
    });

    it('cancels the parcel at that courier', async () => {
      const orderId = await createOrder();
      const number = awb();
      await orders.adminAttachAwb(orderId, { awbNumber: number, provider: 'DELHIVERY' });
      let handler: ((job: unknown) => Promise<void>) | undefined;
      createShippingWorker({} as never, { add: async () => undefined } as never, {
        Worker: function FakeWorker(_queue: string, processor: typeof handler) {
          handler = processor;
          return { on: () => undefined };
        } as never,
        prisma: prisma as never,
        createShippingProvider: () => couriers.shiprocket as never,
        createShippingAdapterForProvider: ((key: keyof typeof couriers) => couriers[key]) as never,
        sendTechnicalFailureAlert: async () => 'sent'
      });
      await handler!({ name: 'cancel-shipment', data: { orderId, awbNumber: number } });
      expect(couriers.delhivery.cancelShipment).toHaveBeenCalledWith(number);
      expect(couriers.shiprocket.cancelShipment).not.toHaveBeenCalled();
      expect(await shipmentOf(orderId)).toEqual({ awbNumber: number, status: 'CANCELLED' });
    });

    it('replaces a cancelled booking of the first courier and keeps nothing of it, then back again', async () => {
      const orderId = await createOrder({ status: 'SHIPPED', shiprocketOrderId: 'SR-O' });
      await base.shipment.create({
        data: {
          orderId,
          provider: 'SHIPROCKET',
          status: 'CANCELLED',
          awbNumber: awb(),
          trackingUrl: 'https://old',
          labelUrl: 'https://old',
          shiprocketShipmentId: 'SR-S'
        }
      });
      const second = awb();
      await orders.adminAttachAwb(orderId, { awbNumber: second, provider: 'DELHIVERY' });
      expect(await parcelOf(orderId)).toMatchObject({
        provider: 'DELHIVERY',
        awbNumber: second,
        trackingUrl: `https://www.delhivery.com/track/package/${second}`,
        labelUrl: null,
        shiprocketShipmentId: null
      });
      expect(await base.order.findUnique({ where: { id: orderId }, select: { shiprocketOrderId: true } })).toEqual({
        shiprocketOrderId: null
      });

      await base.shipment.update({ where: { orderId }, data: { status: 'CANCELLED' } });
      const third = awb();
      await orders.adminAttachAwb(orderId, { awbNumber: third, provider: 'SHIPROCKET' });
      expect(await parcelOf(orderId)).toMatchObject({
        provider: 'SHIPROCKET',
        awbNumber: third,
        trackingUrl: `https://shiprocket.co/tracking/${third}`
      });
    });

    it('takes the courier of the cancelled parcel for its replacement when none is named (S7-5)', async () => {
      const orderId = await createOrder();
      await orders.adminAttachAwb(orderId, { awbNumber: awb(), provider: 'DELHIVERY' });
      await base.shipment.update({ where: { orderId }, data: { status: 'CANCELLED' } });
      const second = awb();
      await orders.adminAttachAwb(orderId, { awbNumber: second });
      expect(await parcelOf(orderId)).toMatchObject({
        provider: 'DELHIVERY',
        awbNumber: second,
        trackingUrl: `https://www.delhivery.com/track/package/${second}`
      });
    });

    it('asks about an AWB that another order has with the other courier, and names that courier', async () => {
      const [first, second] = [await createOrder(), await createOrder()];
      const number = awb();
      await orders.adminAttachAwb(first, { awbNumber: number, provider: 'DELHIVERY' });
      await expect(orders.adminAttachAwb(second, { awbNumber: number })).rejects.toMatchObject({
        statusCode: 409,
        details: { hintKey: 'awb_on_other_order' },
        message: expect.stringContaining('That order has it with Delhivery')
      });
      await expect(orders.adminAttachAwb(second, { awbNumber: number, provider: 'DELHIVERY' })).rejects.toMatchObject({
        message: expect.not.stringContaining('That order has it with')
      });
      await orders.adminAttachAwb(second, { awbNumber: number, provider: 'DELHIVERY', confirmDuplicateAwb: true });
      expect(await parcelOf(second)).toMatchObject({ provider: 'DELHIVERY', awbNumber: number });
    });
  });
});
