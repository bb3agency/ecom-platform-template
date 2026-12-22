import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShippingProviderAdapter } from '@common/interfaces/shipping-provider.interface';
import { bookingContentKey } from '@common/shipping/booking-intent';
import { createShippingWorker } from './shipping.worker';

/**
 * Shipping worker against an in-memory store that HONOURS `where` and rolls back a failed
 * transaction. The unit tests next door stub `updateMany -> { count: 1 }`, which proves
 * nothing about the compare-and-set conditions these flows depend on.
 */

type Row = Record<string, unknown>;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === 'OR') return (expected as Row[]).some((part) => matches(row, part));
    const value = row[key] ?? null;
    if (expected === undefined) return true;
    if (expected !== null && typeof expected === 'object' && !(expected instanceof Date)) {
      const filter = expected as { in?: unknown[]; notIn?: unknown[]; not?: unknown; lte?: Date };
      if (filter.in) return filter.in.includes(value);
      if (filter.notIn) return !filter.notIn.includes(value);
      if (filter.lte) return (value as Date) <= filter.lte;
      if ('not' in filter) return value !== filter.not;
      throw new Error(`Unsupported filter on ${key}: ${JSON.stringify(expected)}`);
    }
    return value === expected;
  });
}

function createStore(seed: {
  order?: Row;
  shipment?: Row;
  payment?: Row;
  /** Runs when a job takes the order's row lock: what another writer committed just before. */
  beforeLock?: (db: { order: Row }) => void;
}) {
  const db = {
    order: {
      id: 'o1',
      orderNumber: 'ORD-1',
      status: 'SHIPPED',
      paymentMode: 'PREPAID',
      total: 50000,
      subtotal: 50000,
      shippingCharge: 0,
      discountAmount: 0,
      selectedShippingProvider: 'SHIPROCKET',
      shiprocketOrderId: null,
      shipmentBookingAttempt: 0,
      courierCompanyId: null,
      shippingAddress: {
        fullName: 'Asha Rao',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      ...seed.order
    } as Row,
    shipment: {
      id: 's1',
      orderId: 'o1',
      provider: 'SHIPROCKET',
      status: 'BOOKED',
      awbNumber: 'AWB-1',
      trackingUrl: null,
      labelUrl: null,
      estimatedDelivery: null,
      shiprocketShipmentId: null,
      pickupScheduledDate: null,
      webhookPayload: null,
      ...seed.shipment
    } as Row,
    payment: { orderId: 'o1', status: 'CAPTURED', providerPaymentId: 'pay_1', amount: 50000, ...seed.payment } as Row,
    events: [] as Row[],
    history: [] as Row[],
    outbox: [] as Row[]
  };
  let live = structuredClone(db);

  const fullOrder = () => ({
    ...live.order,
    payment: { ...live.payment },
    shipment: { ...live.shipment },
    user: { email: 'customer@example.com', phone: null },
    items: [
      { variantId: 'v1', quantity: 1, productName: 'Ghee', sku: 'G1', unitPrice: 50000, totalPrice: 50000 }
    ],
    statusHistory: live.history.map((entry) => ({ ...entry }))
  });
  const fullShipment = () => ({
    ...live.shipment,
    order: fullOrder(),
    events: [...live.events].sort((a, b) => Number(b.occurredAt) - Number(a.occurredAt)).slice(0, 1)
  });
  const cas = (name: 'order' | 'shipment' | 'payment') => async ({ where, data }: { where: Row; data: Row }) => {
    if (!matches(live[name], where)) return { count: 0 };
    Object.assign(live[name], data);
    return { count: 1 };
  };
  const updateById = (name: 'order' | 'shipment') => async ({ data }: { data: Row }) => {
    const { shipmentBookingAttempt, ...rest } = data as { shipmentBookingAttempt?: { increment: number } } & Row;
    Object.assign(live[name], rest);
    if (shipmentBookingAttempt) {
      live.order.shipmentBookingAttempt = Number(live.order.shipmentBookingAttempt) + shipmentBookingAttempt.increment;
    }
    return live[name];
  };

  const client = {
    order: { findUnique: async () => fullOrder(), updateMany: cas('order'), update: updateById('order') },
    shipment: {
      findFirst: async ({ where }: { where: Row }) => (matches(live.shipment, where) ? fullShipment() : null),
      findMany: async ({ where }: { where: Row }) => {
        const row = { ...live.shipment };
        const hits = (part: Row): boolean => {
          const { order, OR, ...own } = part as { order?: Row; OR?: Row[] } & Row;
          return matches(row, own) && (!order || matches(live.order, order)) && (!OR || OR.some(hits));
        };
        return hits(where) ? [fullShipment()] : [];
      },
      updateMany: cas('shipment'),
      update: updateById('shipment'),
      deleteMany: async () => {
        // FK onDelete: Restrict: a row with events is only spared when the caller filters it out.
        if (live.events.length > 0) return { count: 0 };
        throw new Error('not expected in these tests');
      }
    },
    shipmentEvent: {
      create: async ({ data }: { data: Row }) => live.events.push(data),
      findMany: async () => live.events,
      createMany: async ({ data }: { data: Row[] }) => live.events.push(...data)
    },
    payment: { updateMany: cas('payment'), findUnique: async () => ({ ...live.payment }) },
    orderStatusHistory: { create: async ({ data }: { data: Row }) => live.history.push(data) },
    outboxMessage: { create: async ({ data }: { data: Row }) => live.outbox.push(data) },
    storeSettings: {
      findUnique: async () => ({ pickupPincode: '500001', contactEmail: 'owner@example.com', gstin: '29ABCDE1234F1Z5' })
    },
    productVariant: {
      findMany: async () => [{ id: 'v1', weight: 300, hsnCode: '1001', product: { attributes: {} } }]
    },
    couponUsage: { findMany: async () => [] },
    inventory: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: async () => ({ quantity: 10, lowStockThreshold: 1, lowStockAlerted: false })
    },
    inventoryAdjustment: { create: async () => undefined },
    $queryRaw: async () => {
      seed.beforeLock?.(live);
      return [];
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const snapshot = structuredClone(live);
      try {
        return await fn(client);
      } catch (error) {
        live = snapshot;
        throw error;
      }
    }
  };
  return { client, state: () => live, restocked: () => client.inventory.updateMany.mock.calls.length > 0 };
}

const adapter = {
  createShipment: vi.fn(),
  trackShipment: vi.fn(),
  cancelShipment: vi.fn(),
  findShipmentByReference: vi.fn(),
  findShipmentByAwb: vi.fn(),
  checkServiceability: vi.fn(),
  calculateDeliveryRate: vi.fn()
};

function boot(store: ReturnType<typeof createStore>) {
  let run: ((job: { name: string; data: unknown }) => Promise<void>) | undefined;
  function FakeWorker(_name: string, processor: typeof run) {
    run = processor;
    return { on: () => undefined };
  }
  type Deps = NonNullable<Parameters<typeof createShippingWorker>[2]>;
  createShippingWorker({} as Parameters<typeof createShippingWorker>[0], { add: vi.fn() } as never, {
    Worker: FakeWorker as unknown as NonNullable<Deps['Worker']>,
    prisma: store.client as unknown as NonNullable<Deps['prisma']>,
    createShippingProvider: () => adapter as unknown as ShippingProviderAdapter,
    createShippingAdapterForProvider: () => adapter as unknown as ShippingProviderAdapter,
    sendTechnicalFailureAlert: vi.fn().mockResolvedValue(undefined)
  });
  return async (name: string, data: unknown = {}) => run?.({ name, data });
}

const webhook = (status: string, occurredAt: string | null, awb = 'AWB-1') => ({
  awb,
  status,
  description: status,
  occurredAt,
  payload: '{}'
});
const templates = (store: ReturnType<typeof createStore>) =>
  store.state().outbox.map((row) => (row.payload as { template?: string }).template);

beforeEach(() => {
  vi.stubEnv('SHIPPING_PICKUP_PINCODE', '500001');
  Object.values(adapter).forEach((mock) => mock.mockReset());
});

describe('re-shipping after the courier cancelled the booking', () => {
  const cancelled = () =>
    createStore({
      order: { shiprocketOrderId: 'SR-OLD', shipmentBookingAttempt: 1 },
      shipment: {
        status: 'CANCELLED',
        awbNumber: 'AWB-DEAD',
        labelUrl: 'https://label/old',
        shiprocketShipmentId: 'SH-OLD',
        pickupScheduledDate: new Date()
      }
    });

  it('books a new parcel and drops everything that belonged to the dead one', async () => {
    const store = cancelled();
    adapter.createShipment.mockResolvedValue({
      awbNumber: 'AWB-NEW',
      shiprocketOrderId: 'SR-NEW',
      shiprocketShipmentId: 'SH-NEW',
      providerPayload: {}
    });

    await boot(store)('create-shipment', { orderId: 'o1', rebook: true });

    expect(adapter.createShipment).toHaveBeenCalledWith(expect.objectContaining({ orderNumber: 'ORD-1-R2' }));
    expect(store.state().shipment).toMatchObject({
      status: 'BOOKED',
      awbNumber: 'AWB-NEW',
      shiprocketShipmentId: 'SH-NEW',
      labelUrl: null,
      pickupScheduledDate: null
    });
    expect(store.state().order).toMatchObject({ status: 'SHIPPED', shiprocketOrderId: 'SR-NEW' });
    // The fresh parcel must not be cancelled again by the finalize step.
    expect(adapter.cancelShipment).not.toHaveBeenCalled();
  });

  it('announces the new parcel although the dead one was announced too', async () => {
    const store = createStore({ order: { status: 'CONFIRMED' }, shipment: { awbNumber: 'AWB-DEAD' } });
    const run = boot(store);
    await run('create-shipment', { orderId: 'o1' });
    await run('update-shipment-status', webhook('In Transit', '2026-12-01T10:00:00Z', 'AWB-DEAD'));
    Object.assign(store.state().shipment, { status: 'CANCELLED' });
    adapter.createShipment.mockResolvedValue({ awbNumber: 'AWB-NEW', providerPayload: {} });
    await run('create-shipment', { orderId: 'o1', rebook: true });
    await run('update-shipment-status', webhook('In Transit', '2026-12-03T10:00:00Z', 'AWB-NEW'));

    const sent = store.state().outbox.filter((row) => (row.payload as Row).template === 'OrderShipped');
    // The queue keeps one job per id, so equal ids mean the customer never hears of the new AWB.
    expect(new Set(sent.map((row) => row.jobId)).size).toBe(4);
    expect(sent.map((row) => ((row.payload as Row).data as Row).awb)).toEqual([
      'AWB-DEAD', 'AWB-DEAD', 'AWB-NEW', 'AWB-NEW'
    ]);
  });

  it('a failed re-ship can be retried: the row stays an intent, never a deleted shipment', async () => {
    const store = cancelled();
    store.state().events.push({ shipmentId: 's1', status: 'Picked up', occurredAt: new Date() });
    adapter.createShipment.mockRejectedValueOnce(new Error('courier down'));
    const run = boot(store);
    await expect(run('create-shipment', { orderId: 'o1', rebook: true })).rejects.toThrow('courier down');
    expect(store.state().shipment).toMatchObject({ status: 'PENDING', awbNumber: null });

    adapter.findShipmentByReference.mockResolvedValue({ state: 'not_found', providerPayload: {} });
    adapter.createShipment.mockResolvedValue({ awbNumber: 'AWB-NEW', providerPayload: {} });
    await run('create-shipment', { orderId: 'o1', rebook: true });

    expect(store.state().shipment).toMatchObject({ status: 'BOOKED', awbNumber: 'AWB-NEW' });
  });

  it('does not book over a cancelled shipment without the explicit re-ship flag', async () => {
    const store = cancelled();
    await boot(store)('create-shipment', { orderId: 'o1' });
    expect(adapter.createShipment).not.toHaveBeenCalled();
  });

  it('looks an interrupted booking up under the reference that was sent, not the current one', async () => {
    const store = createStore({
      order: { shipmentBookingAttempt: 2 },
      shipment: {
        status: 'PENDING',
        awbNumber: null,
        webhookPayload: {
          bookingIntent: { clientReference: 'ORD-1-R2', startedAt: '2026-12-01T00:00:00.000Z', sweepRequeues: 0 }
        }
      }
    });
    adapter.findShipmentByReference.mockImplementation(async (reference: string) =>
      reference === 'ORD-1-R2'
        ? { state: 'found', awbNumber: 'AWB-REAL', providerPayload: {} }
        : { state: 'not_found', providerPayload: {} }
    );

    await boot(store)('create-shipment', { orderId: 'o1' });

    expect(adapter.createShipment).not.toHaveBeenCalled();
    expect(store.state().shipment).toMatchObject({ status: 'BOOKED', awbNumber: 'AWB-REAL' });
  });
});

describe('an order whose whole payment is being refunded', () => {
  const refund = { refundedAmountPaise: 0, refundPendingAmountPaise: 0, refundOwedPaise: 0 };
  const store = (payment: Row) =>
    createStore({
      order: { status: 'CONFIRMED' },
      shipment: { status: 'CANCELLED', awbNumber: 'AWB-DEAD' },
      payment: { ...refund, ...payment }
    });

  it('is never booked', async () => {
    const s = store({ refundOwedPaise: 50000 });
    await boot(s)('create-shipment', { orderId: 'o1', rebook: true });
    expect(adapter.createShipment).not.toHaveBeenCalled();
    expect(s.state().order.status).toBe('CONFIRMED');
  });

  it('is cancelled at the courier when the refund was requested during the booking', async () => {
    const s = store({});
    adapter.createShipment.mockImplementation(async () => {
      Object.assign(s.state().payment, { refundOwedPaise: 50000 });
      return { awbNumber: 'AWB-NEW', shiprocketOrderId: 'SR-NEW', providerPayload: {} };
    });
    adapter.cancelShipment.mockResolvedValue({ cancelled: true, providerPayload: {} });
    await boot(s)('create-shipment', { orderId: 'o1', rebook: true });

    expect(adapter.cancelShipment).toHaveBeenCalledTimes(1);
    expect(s.state().order.status).toBe('CONFIRMED');
    expect(s.state().shipment).toMatchObject({ status: 'CANCELLED', awbNumber: 'AWB-NEW' });
    expect(templates(s)).not.toContain('OrderShipped');
  });
});

describe('a Shiprocket order that never got its AWB', () => {
  const line = { variantId: 'v1', quantity: 1, totalPrice: 50000 };
  const interrupted = (sent: { total: number } | null, beforeLock?: (db: { order: Row }) => void) =>
    createStore({
      order: { status: 'CONFIRMED', paymentMode: 'COD', total: 50000 },
      payment: { status: 'CREATED' },
      shipment: {
        status: 'PENDING',
        awbNumber: null,
        webhookPayload: {
          bookingIntent: {
            clientReference: 'ORD-1',
            startedAt: '2026-12-01T00:00:00.000Z',
            sweepRequeues: 0,
            ...(sent ? { contentKey: bookingContentKey({ total: sent.total, paymentMode: 'COD', items: [line] }) } : {})
          }
        }
      },
      ...(beforeLock ? { beforeLock } : {})
    });
  beforeEach(() => {
    adapter.findShipmentByReference.mockResolvedValue({
      state: 'found',
      shiprocketOrderId: 'SR-OLD',
      shiprocketShipmentId: 'SH-OLD',
      providerPayload: {}
    });
    adapter.createShipment.mockResolvedValue({ awbNumber: 'AWB-NEW', shiprocketOrderId: 'SR-X', providerPayload: {} });
    adapter.cancelShipment.mockResolvedValue({ cancelled: true, providerPayload: {} });
  });

  it('is resumed while it still collects the right amount', async () => {
    await boot(interrupted({ total: 50000 }))('create-shipment', { orderId: 'o1' });
    expect(adapter.cancelShipment).not.toHaveBeenCalled();
    expect(adapter.createShipment).toHaveBeenCalledWith(
      expect.objectContaining({
        orderNumber: 'ORD-1',
        existingProviderOrder: { shiprocketOrderId: 'SR-OLD', shiprocketShipmentId: 'SH-OLD' }
      })
    );
  });

  it.each([
    ['was made for another total', { total: 90000 }],
    ['has no record of what it was made for', null]
  ])('is cancelled and booked anew when it %s', async (_label, sent) => {
    const store = interrupted(sent);
    await boot(store)('create-shipment', { orderId: 'o1' });

    expect(adapter.cancelShipment).toHaveBeenCalledExactlyOnceWith('SR-OLD');
    const [booked] = adapter.createShipment.mock.calls[0] as [Row];
    expect(booked).toMatchObject({ orderNumber: 'ORD-1-R2', amountRupees: 500, paymentMode: 'COD' });
    expect(booked).not.toHaveProperty('existingProviderOrder');
    expect(store.state().shipment).toMatchObject({ status: 'BOOKED', awbNumber: 'AWB-NEW' });
  });

  it('books nothing while Shiprocket has not confirmed that the outdated order is cancelled', async () => {
    const store = interrupted({ total: 90000 });
    adapter.cancelShipment.mockRejectedValue(new Error('still active'));
    await expect(boot(store)('create-shipment', { orderId: 'o1' })).rejects.toThrow('still active');
    expect(adapter.createShipment).not.toHaveBeenCalled();
  });

  it('does not tell the courier an amount the admin changed a moment ago', async () => {
    const store = interrupted({ total: 50000 }, (db) => {
      db.order.total = 30000;
    });
    await expect(boot(store)('create-shipment', { orderId: 'o1' })).rejects.toThrow('was edited');
    expect(adapter.createShipment).not.toHaveBeenCalled();
  });
});

describe('courier webhooks', () => {
  const cod = (order: Row = {}, shipment: Row = {}) =>
    createStore({
      order: { status: 'OUT_FOR_DELIVERY', paymentMode: 'COD', ...order },
      shipment: { status: 'OUT_FOR_DELIVERY', ...shipment },
      payment: { status: 'CREATED', providerPaymentId: null }
    });

  it('a cancellation request does not cancel, refund or restock', async () => {
    const store = createStore({ shipment: { status: 'IN_TRANSIT' } });
    await boot(store)('update-shipment-status', webhook('CANCELLATION REQUESTED', '2026-12-01T10:00:00Z'));

    expect(store.state().order.status).toBe('SHIPPED');
    expect(store.state().shipment.status).toBe('IN_TRANSIT');
    expect(store.restocked()).toBe(false);
    expect(store.state().outbox).toEqual([]);
    expect(store.state().history).toHaveLength(1);
  });

  it('a partial delivery collects no cash and asks the merchant, once', async () => {
    const store = cod();
    const run = boot(store);
    await run('update-shipment-status', webhook('PARTIAL_DELIVERED', '2026-12-01T10:00:00Z'));
    await run('update-shipment-status', webhook('PARTIAL_DELIVERED', '2026-12-01T10:00:00Z'));

    expect(store.state().payment.status).toBe('CREATED');
    expect(store.state().order.status).toBe('OUT_FOR_DELIVERY');
    expect(templates(store)).toEqual(['AdminShipmentReview']);
    expect(store.state().history).toHaveLength(1);
  });

  it('a parcel cancelled while out for delivery is reported to the merchant, by webhook and by poll', async () => {
    const viaWebhook = cod();
    await boot(viaWebhook)('update-shipment-status', webhook('Cancelled', '2026-12-01T10:00:00Z'));
    const viaPoll = cod();
    adapter.trackShipment.mockResolvedValue({ status: 'Cancelled', events: [], providerPayload: {} });
    await boot(viaPoll)('poll-shipment-statuses');

    for (const store of [viaWebhook, viaPoll]) {
      expect(store.state().shipment.status).toBe('CANCELLED');
      expect(store.state().order.status).toBe('OUT_FOR_DELIVERY');
      expect(store.restocked()).toBe(false);
      expect(templates(store)).toEqual(['AdminShipmentReview']);
      expect(store.state().history[0]?.note).toContain('cancelled a parcel that was out for delivery');
    }
  });

  it('a returned parcel is reported to the merchant and moves no money or stock', async () => {
    const store = createStore({ shipment: { status: 'RTO_INITIATED' } });
    await boot(store)('update-shipment-status', webhook('RTO Delivered', '2026-12-01T10:00:00Z'));

    expect(store.state().shipment.status).toBe('RTO_DELIVERED');
    expect(store.state().order.status).toBe('SHIPPED');
    expect(store.restocked()).toBe(false);
    expect(templates(store)).toEqual(['AdminShipmentReview']);
  });

  it('delivery collects COD exactly when the order becomes delivered', async () => {
    const store = cod();
    await boot(store)('update-shipment-status', webhook('Delivered', '2026-12-01T10:00:00Z'));
    expect(store.state().order.status).toBe('DELIVERED');
    expect(store.state().payment.status).toBe('CAPTURED');
  });

  it.each(['REFUNDED', 'PARTIALLY_REFUNDED'])('a delivery webhook never turns a %s COD payment back into captured', async (status) => {
    const viaWebhook = cod();
    viaWebhook.state().payment.status = status;
    await boot(viaWebhook)('update-shipment-status', webhook('Delivered', '2026-12-01T10:00:00Z'));
    expect(viaWebhook.state().order.status).toBe('DELIVERED');
    expect(viaWebhook.state().payment.status).toBe(status);
  });

  it.each(['REFUNDED', 'PARTIALLY_REFUNDED'])('the status poll never turns a %s COD payment back into captured', async (status) => {
    const viaPoll = cod();
    viaPoll.state().payment.status = status;
    adapter.trackShipment.mockResolvedValue({ status: 'Delivered', events: [], providerPayload: {} });
    await boot(viaPoll)('poll-shipment-statuses');
    expect(viaPoll.state().order.status).toBe('DELIVERED');
    expect(viaPoll.state().payment.status).toBe(status);
  });

  it('a delivery on a cancelled order collects nothing and tells the merchant', async () => {
    const store = cod({ status: 'CANCELLED' });
    await boot(store)('update-shipment-status', webhook('Delivered', '2026-12-01T10:00:00Z'));

    expect(store.state().payment.status).toBe('CREATED');
    expect(store.state().order.status).toBe('CANCELLED');
    expect(templates(store)).toEqual(['AdminShipmentReview']);
  });

  it('a late scan is recorded but does not walk the shipment back', async () => {
    const store = createStore({ shipment: { status: 'DELIVERED' }, order: { status: 'DELIVERED' } });
    store.state().events.push({ shipmentId: 's1', status: 'Delivered', occurredAt: new Date('2026-12-02T10:00:00Z') });
    await boot(store)('update-shipment-status', webhook('In Transit', '2026-12-01T10:00:00Z'));

    expect(store.state().shipment.status).toBe('DELIVERED');
    expect(store.state().events).toHaveLength(2);
    expect(store.state().outbox).toEqual([]);
  });

  it('a return after a failed attempt still gets through', async () => {
    const store = createStore({ shipment: { status: 'FAILED_DELIVERY' } });
    store.state().events.push({ shipmentId: 's1', status: 'Undelivered', occurredAt: new Date('2026-12-01T10:00:00Z') });
    await boot(store)('update-shipment-status', webhook('RTO Initiated', '2026-12-02T10:00:00Z'));
    expect(store.state().shipment.status).toBe('RTO_INITIATED');
  });

  it('an event without a time is dated now, not 1970', async () => {
    const store = createStore({});
    await boot(store)('update-shipment-status', webhook('In Transit', null));
    expect((store.state().events[0]?.occurredAt as Date).getFullYear()).toBeGreaterThan(2000);
    expect(store.state().shipment.status).toBe('IN_TRANSIT');
  });
});

describe('background poll', () => {
  /** Another writer changes the row between the poll's read and its write. */
  const raceDuringTracking = (status: string, change: () => void) =>
    adapter.trackShipment.mockImplementation(async () => {
      change();
      return { status, events: [], providerPayload: {} };
    });

  it('does not overwrite an order that was cancelled while it was asking the courier', async () => {
    const store = createStore({
      order: { paymentMode: 'COD' },
      shipment: { status: 'IN_TRANSIT' },
      payment: { status: 'CREATED' }
    });
    raceDuringTracking('Delivered', () => {
      store.state().order.status = 'CANCELLED';
    });
    await boot(store)('poll-shipment-statuses');

    expect(store.state().order.status).toBe('CANCELLED');
    expect(store.state().payment.status).toBe('CREATED');
    expect(store.state().shipment.status).toBe('IN_TRANSIT');
    expect(store.state().outbox).toEqual([]);
  });

  it('does not write the old parcel status onto a shipment that was re-booked meanwhile', async () => {
    const store = createStore({ shipment: { status: 'BOOKED' } });
    raceDuringTracking('Out For Delivery', () => {
      store.state().shipment.awbNumber = 'AWB-NEW';
    });
    await boot(store)('poll-shipment-statuses');

    expect(store.state().shipment).toMatchObject({ status: 'BOOKED', awbNumber: 'AWB-NEW' });
    expect(store.state().order.status).toBe('SHIPPED');
    expect(store.restocked()).toBe(false);
  });

  it('touches a shipment that did not change, so it does not block the next batch', async () => {
    const store = createStore({ shipment: { status: 'IN_TRANSIT', updatedAt: new Date(0) } });
    adapter.trackShipment.mockResolvedValue({ status: 'In Transit', events: [], providerPayload: {} });
    await boot(store)('poll-shipment-statuses');
    expect(Number(store.state().shipment.updatedAt)).toBeGreaterThan(0);
  });

  it.each([
    ['the courier does not answer for', { status: 'IN_TRANSIT' }, {}],
    ['belongs to an order without delivery', { status: 'IN_TRANSIT' }, { deliveryEnabled: false }],
    ['is delivered on an order that cannot follow', { status: 'DELIVERED' }, { status: 'PENDING_PAYMENT' }]
  ])('also moves a parcel that %s behind the others', async (_label, shipment, order) => {
    const store = createStore({ shipment: { ...shipment, updatedAt: new Date(0) }, order });
    adapter.trackShipment.mockRejectedValue(new Error('unknown AWB'));
    await boot(store)('poll-shipment-statuses');
    expect(Number(store.state().shipment.updatedAt)).toBeGreaterThan(0);
  });

  it('stores the courier history once over repeated runs', async () => {
    const store = createStore({ shipment: { status: 'BOOKED' } });
    const events = [{ status: 'PU', description: 'Picked up', occurredAt: '2026-12-01T10:00:00.000Z' }];
    adapter.trackShipment.mockResolvedValueOnce({ status: 'Picked Up', events, providerPayload: {} });
    adapter.trackShipment.mockResolvedValueOnce({ status: 'In Transit', events, providerPayload: {} });
    const run = boot(store);
    await run('poll-shipment-statuses');
    await run('poll-shipment-statuses');
    expect(store.state().shipment.status).toBe('IN_TRANSIT');
    expect(store.state().events).toHaveLength(1);
  });
});
