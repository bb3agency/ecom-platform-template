import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShippingProviderAdapter } from '@common/interfaces/shipping-provider.interface';
import { bookingContentKey, isBookingRefused } from '@common/shipping/booking-intent';
import { CourierRefusalError } from '@common/shipping/courier-refusal';
import { isMerchantOnlyShipmentNote } from '@common/shipping/shipment-review';
import { createShippingWorker } from './shipping.worker';

/**
 * Shipping worker against an in-memory store that HONOURS `where` and rolls back a failed
 * transaction. The unit tests next door stub `updateMany -> { count: 1 }`, which proves
 * nothing about the compare-and-set conditions these flows depend on.
 */

type Row = Record<string, unknown>;

/** Old enough for the stale-intent sweep, and not so old that everything leaves the row alone. */
const YESTERDAY = new Date(Date.now() - 24 * 60 * 60 * 1000);

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === 'OR') return (expected as Row[]).some((part) => matches(row, part));
    if (key === 'NOT') return !matches(row, expected as Row);
    const value = row[key] ?? null;
    if (expected === undefined) return true;
    if (expected !== null && typeof expected === 'object' && !(expected instanceof Date)) {
      const filter = expected as { in?: unknown[]; notIn?: unknown[]; not?: unknown; lt?: Date; lte?: Date; gte?: Date };
      if (filter.in) return filter.in.includes(value);
      if (filter.notIn) return !filter.notIn.includes(value);
      if (filter.lt) return (value as Date) < filter.lt;
      if (filter.lte) return (value as Date) <= filter.lte;
      if (filter.gte) return (value as Date) >= filter.gte;
      if ('not' in filter) return value !== filter.not;
      throw new Error(`Unsupported filter on ${key}: ${JSON.stringify(expected)}`);
    }
    return value === expected;
  });
}

function createStore(seed: {
  order?: Row;
  /** Null: nothing was booked yet. */
  shipment?: Row | null;
  payment?: Row;
  /** Uses of the order's coupon before the job, one of them by this order. */
  couponUses?: number;
  weight?: number | null;
  /** Runs when a job takes the order's row lock: what another writer committed just before. */
  beforeLock?: (db: { order: Row; shipment: Row }) => void;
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
      deliveryEnabled: true,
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
    shipment: seed.shipment === null ? {} : {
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
      createdAt: YESTERDAY,
      updatedAt: YESTERDAY,
      ...seed.shipment
    } as Row,
    payment: { orderId: 'o1', status: 'CAPTURED', providerPaymentId: 'pay_1', amount: 50000, ...seed.payment } as Row,
    coupon: { id: 'c1', usesCount: seed.couponUses ?? 0 },
    couponUsages: (seed.couponUses ? [{ id: 'u1', couponId: 'c1', orderId: 'o1' }] : []) as Row[],
    /** What a job changed on the shelf, by the key of each movement. */
    movements: {} as Record<string, number>,
    events: [] as Row[],
    history: [] as Row[],
    outbox: [] as Row[]
  };
  let live = structuredClone(db);

  const fullOrder = () => ({
    ...live.order,
    payment: { ...live.payment },
    shipment: seed.shipment === null && !live.shipment.id ? null : { ...live.shipment },
    user: { email: 'customer@example.com', phone: null },
    items: [
      { variantId: 'v1', quantity: 1, productName: 'Ghee', variantName: '500 g', sku: 'G1', unitPrice: 50000, totalPrice: 50000 }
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
      create: async ({ data }: { data: Row }) => Object.assign(live.shipment, { id: 's1', createdAt: YESTERDAY, updatedAt: YESTERDAY, ...data }),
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
    outboxMessage: {
      create: async ({ data }: { data: Row }) => live.outbox.push(data),
      findFirst: async ({ where }: { where: { queueName: string; AND: { payload: { path: string[]; equals: unknown } }[] } }) =>
        live.outbox.find(
          (row) =>
            row.queueName === where.queueName &&
            where.AND.every(
              ({ payload }) =>
                payload.path.reduce<unknown>((value, key) => (value as Row | undefined)?.[key], row.payload) === payload.equals
            )
        ) ?? null
    },
    storeSettings: {
      findUnique: async () => ({ pickupPincode: '500001', contactEmail: 'owner@example.com', gstin: '29ABCDE1234F1Z5' })
    },
    productVariant: {
      findMany: async () => [{ id: 'v1', weight: seed.weight === undefined ? 300 : seed.weight, hsnCode: '1001', product: { attributes: {} } }]
    },
    couponUsage: {
      findMany: async ({ where }: { where: Row }) => live.couponUsages.filter((usage) => matches(usage, where)),
      delete: async ({ where }: { where: Row }) => {
        live.couponUsages = live.couponUsages.filter((usage) => !matches(usage, where));
      }
    },
    coupon: {
      update: async ({ data }: { data: { usesCount: { decrement: number } } }) => {
        live.coupon.usesCount -= data.usesCount.decrement;
      }
    },
    inventory: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: async () => ({ quantity: 10, lowStockThreshold: 1, lowStockAlerted: false })
    },
    inventoryAdjustment: {
      findUnique: async ({ where }: { where: { idempotencyKey: string } }) =>
        where.idempotencyKey in live.movements ? { id: where.idempotencyKey } : null,
      create: async ({ data }: { data: { idempotencyKey: string; delta: number } }) => {
        live.movements[data.idempotencyKey] = data.delta;
      }
    },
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

function boot(
  store: ReturnType<typeof createStore>,
  {
    alert = vi.fn().mockResolvedValue(undefined),
    courierConfigured = true,
    redis
  }: { alert?: ReturnType<typeof vi.fn>; courierConfigured?: boolean; redis?: unknown } = {}
) {
  type FakeJob = { name: string; data: unknown; attemptsMade: number; opts: { attempts?: number }; moveToDelayed: () => Promise<void> };
  let run: ((job: FakeJob) => Promise<void>) | undefined;
  function FakeWorker(_name: string, processor: typeof run) {
    run = processor;
    return { on: () => undefined };
  }
  type Deps = NonNullable<Parameters<typeof createShippingWorker>[2]>;
  createShippingWorker({} as Parameters<typeof createShippingWorker>[0], { add: vi.fn() } as never, {
    Worker: FakeWorker as unknown as NonNullable<Deps['Worker']>,
    prisma: store.client as unknown as NonNullable<Deps['prisma']>,
    createShippingProvider: () => adapter as unknown as ShippingProviderAdapter,
    createShippingAdapterForProvider: () => (courierConfigured ? (adapter as unknown as ShippingProviderAdapter) : null),
    sendTechnicalFailureAlert: alert as unknown as NonNullable<Deps['sendTechnicalFailureAlert']>,
    ...(redis ? { redis: redis as NonNullable<Deps['redis']> } : {})
  });
  /** `attempt`: which try of three this is. The queue counts the tries that already failed. */
  return async (name: string, data: unknown = {}, attempt = 1) =>
    run?.({ name, data, attemptsMade: attempt - 1, opts: { attempts: 3 }, moveToDelayed: async () => undefined });
}

const webhook = (status: string, occurredAt: string | null, awb = 'AWB-1') => ({
  awb,
  status,
  description: status,
  occurredAt,
  payload: '{}'
});
const cancelJobs = (store: ReturnType<typeof createStore>) =>
  store.state().outbox.filter((row) => row.jobName === 'cancel-shipment').map((row) => row.payload);
const templates = (store: ReturnType<typeof createStore>) =>
  store.state().outbox.map((row) => (row.payload as { template?: string }).template);

beforeEach(() => {
  vi.stubEnv('SHIPPING_PICKUP_PINCODE', '500001');
  Object.values(adapter).forEach((mock) => mock.mockReset());
});

describe('"Ship order" pressed twice, with two workers (H8-6)', () => {
  it('books one parcel: the second job waits until the first one is done', async () => {
    const claims = new Map<string, string>();
    const redis = {
      set: async (key: string, value: string) => (claims.has(key) ? null : claims.set(key, value) && 'OK'),
      eval: async (_script: string, _keys: number, key: string, value: string) =>
        claims.get(key) === value && claims.delete(key) ? 1 : 0
    };
    const store = createStore({ order: { status: 'CONFIRMED' }, shipment: null });
    // The courier does not know a parcel whose request has not been answered yet.
    adapter.findShipmentByReference.mockResolvedValue({ state: 'not_found', providerPayload: {} });
    let answer: () => void = () => undefined;
    adapter.createShipment.mockImplementation(async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      return { awbNumber: `AWB-${adapter.createShipment.mock.calls.length}`, providerPayload: {} };
    });
    const [first, second] = [boot(store, { redis }), boot(store, { redis })];

    const booking = first('create-shipment', { orderId: 'o1' });
    await vi.waitFor(() => expect(adapter.createShipment).toHaveBeenCalledTimes(1));
    await expect(second('create-shipment', { orderId: 'o1' })).rejects.toMatchObject({ name: 'DelayedError' });
    answer();
    await booking;
    // The same job again, after its wait.
    await second('create-shipment', { orderId: 'o1' });

    expect(adapter.createShipment).toHaveBeenCalledTimes(1);
    expect(store.state().shipment).toMatchObject({ status: 'BOOKED', awbNumber: 'AWB-1' });
    expect(store.state().order).toMatchObject({ status: 'SHIPPED', shipmentBookingError: null });
    expect(claims.size).toBe(0);
  });

  it('gives the claim back when the booking fails, so that its next try does not wait', async () => {
    const claims = new Map<string, string>();
    const redis = {
      set: async (key: string, value: string) => (claims.has(key) ? null : claims.set(key, value) && 'OK'),
      eval: async (_script: string, _keys: number, key: string) => (claims.delete(key) ? 1 : 0)
    };
    adapter.createShipment.mockRejectedValue(new Error('courier down'));
    const run = boot(createStore({ order: { status: 'CONFIRMED' }, shipment: null }), { redis });
    await expect(run('create-shipment', { orderId: 'o1' })).rejects.toThrow('courier down');
    expect(claims.size).toBe(0);
  });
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
    expect(new Set(sent.map((row) => row.jobId)).size).toBe(2);
    expect(sent.map((row) => ((row.payload as Row).data as Row).awb)).toEqual(['AWB-DEAD', 'AWB-NEW']);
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

describe('the amounts a booking tells the courier', () => {
  it.each([
    ['COD', 'COD', 'CREATED'],
    ['PREPAID', 'Prepaid', 'CAPTURED']
  ])('are the order amounts in rupees (%s)', async (paymentMode, sent, status) => {
    const store = createStore({
      order: { status: 'PROCESSING', paymentMode, subtotal: 50000, shippingCharge: 4950, discountAmount: 2525, total: 52425 },
      shipment: null,
      payment: { status }
    });
    adapter.createShipment.mockResolvedValue({ awbNumber: 'AWB-1', providerPayload: {} });
    await boot(store)('create-shipment', { orderId: 'o1' });

    expect(adapter.createShipment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentMode: sent,
        amountRupees: 524.25,
        subtotalRupees: 500,
        shippingChargeRupees: 49.5,
        discountRupees: 25.25,
        items: [expect.objectContaining({ quantity: 1, unitPriceRupees: 500 })]
      })
    );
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

  it.each([
    ['is booked while money is still held', 'PARTIALLY_REFUNDED', { refundedAmountPaise: 8500 }, true],
    ['is never booked once the rest is owed too', 'PARTIALLY_REFUNDED', { refundedAmountPaise: 8500, refundOwedPaise: 41500 }, false],
    ['is never booked once the rest is on its way back', 'PARTIALLY_REFUNDED', { refundedAmountPaise: 8500, refundPendingAmountPaise: 41500 }, false],
    ['is never booked once all of it went back', 'REFUNDED', { refundedAmountPaise: 50000 }, false]
  ])('a partly refunded order %s', async (_label, status, money, booked) => {
    const s = store({ status, ...money });
    adapter.createShipment.mockResolvedValue({ awbNumber: 'AWB-NEW', shiprocketOrderId: 'SR-NEW', providerPayload: {} });
    await boot(s)('create-shipment', { orderId: 'o1', rebook: true });
    expect(adapter.createShipment).toHaveBeenCalledTimes(booked ? 1 : 0);
    expect(s.state().order.status).toBe(booked ? 'SHIPPED' : 'CONFIRMED');
  });

  it('is cancelled at the courier when the refund was requested during the booking', async () => {
    const s = store({});
    adapter.createShipment.mockImplementation(async () => {
      Object.assign(s.state().payment, { refundOwedPaise: 50000 });
      return { awbNumber: 'AWB-NEW', shiprocketOrderId: 'SR-NEW', providerPayload: {} };
    });
    adapter.cancelShipment.mockResolvedValue({ cancelled: true, providerPayload: {} });
    const run = boot(s);
    await run('create-shipment', { orderId: 'o1', rebook: true });
    expect(cancelJobs(s)).toEqual([{ orderId: 'o1', awbNumber: 'AWB-NEW' }]);
    await run('cancel-shipment', cancelJobs(s)[0]);

    expect(adapter.cancelShipment).toHaveBeenCalledExactlyOnceWith('SR-NEW');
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

  it.each(['webhook', 'poll'])('a parcel back at the hub after a failed attempt is not announced as shipped again (%s)', async (via) => {
    const store = createStore({ order: { status: 'OUT_FOR_DELIVERY' }, shipment: { status: 'FAILED_DELIVERY' } });
    store.state().events.push({ shipmentId: 's1', status: 'Undelivered', occurredAt: new Date('2026-12-01T10:00:00Z') });
    adapter.trackShipment.mockResolvedValue({ status: 'In Transit', events: [], providerPayload: {} });
    const run = boot(store);
    if (via === 'webhook') await run('update-shipment-status', webhook('In Transit', '2026-12-02T10:00:00Z'));
    else await run('poll-shipment-statuses');

    expect(store.state().shipment.status).toBe('IN_TRANSIT');
    expect(templates(store)).not.toContain('OrderShipped');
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

  it.each(['SHIPPED', 'OUT_FOR_DELIVERY'])('records the cash of a COD order (%s) the courier reports delivered', async (status) => {
    const store = createStore({
      order: { status, paymentMode: 'COD' },
      shipment: { status: 'IN_TRANSIT' },
      payment: { status: 'CREATED', providerPaymentId: null }
    });
    adapter.trackShipment.mockResolvedValue({ status: 'Delivered', events: [], providerPayload: {} });
    await boot(store)('poll-shipment-statuses');

    expect(store.state().order.status).toBe('DELIVERED');
    expect(store.state().payment).toMatchObject({ status: 'CAPTURED', capturedAt: expect.any(Date) });
  });

  it('records the cash when only the order still has to follow a delivered parcel', async () => {
    const store = createStore({
      order: { status: 'OUT_FOR_DELIVERY', paymentMode: 'COD' },
      shipment: { status: 'DELIVERED' },
      payment: { status: 'CREATED', providerPaymentId: null }
    });
    await boot(store)('poll-shipment-statuses');

    expect(store.state().order.status).toBe('DELIVERED');
    expect(store.state().payment.status).toBe('CAPTURED');
  });

  it('gives stock, coupon and money of a paid order back once when the courier cancelled the parcel', async () => {
    const store = createStore({ shipment: { status: 'BOOKED' }, couponUses: 3 });
    store.state().history.push({ triggeredBy: 'PREPAID_CONFIRMED', note: null });
    adapter.trackShipment.mockResolvedValue({ status: 'Cancelled', events: [], providerPayload: {} });
    const run = boot(store);
    await run('poll-shipment-statuses');
    await run('poll-shipment-statuses');
    await run('update-shipment-status', webhook('Cancelled', '2026-12-01T10:00:00Z'));

    expect(store.state().order.status).toBe('CANCELLED');
    expect(store.state().movements).toEqual({ 'cancel:o1:v1': 1 });
    expect(store.state().coupon.usesCount).toBe(2);
    expect(store.state().couponUsages).toEqual([]);
    expect(store.state().outbox.filter((row) => row.queueName === 'refunds')).toEqual([
      expect.objectContaining({
        jobName: 'initiate-razorpay-refund',
        payload: expect.objectContaining({ orderId: 'o1', sourceStatus: 'SHIPPED' }),
        jobId: 'initiate-razorpay-refund-o1-full-courier-cancel'
      })
    ]);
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
    ['go on after parcels the courier does not know', 'Shiprocket rejected the request (HTTP 404): AWB not found', 6],
    ['stop asking a courier that is down', 'Shiprocket request failed (HTTP 503)', 3]
  ])('%s', async (_label, answer, asked) => {
    const store = createStore({ shipment: { status: 'IN_TRANSIT' } });
    const findMany = store.client.shipment.findMany;
    vi.spyOn(store.client.shipment, 'findMany').mockImplementation(async (args) => {
      const [row] = await findMany(args);
      return Array.from({ length: 6 }, () => row!);
    });
    adapter.trackShipment.mockClear().mockRejectedValue(new Error(answer));
    await boot(store)('poll-shipment-statuses');
    expect(adapter.trackShipment).toHaveBeenCalledTimes(asked);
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

describe('a create-shipment job that is delivered twice', () => {
  it('books the parcel once', async () => {
    const store = createStore({ order: { status: 'CONFIRMED' }, shipment: null });
    adapter.createShipment.mockResolvedValue({ awbNumber: 'AWB-NEW', providerPayload: {} });
    const run = boot(store);
    await run('create-shipment', { orderId: 'o1' });
    await run('create-shipment', { orderId: 'o1' });

    expect(adapter.createShipment).toHaveBeenCalledTimes(1);
    expect(adapter.cancelShipment).not.toHaveBeenCalled();
    expect(store.state().order.status).toBe('SHIPPED');
    expect(templates(store)).toEqual(['OrderShipped']);
  });
});

describe('a booked parcel whose order was not marked shipped', () => {
  const databaseDownOnce = (store: ReturnType<typeof createStore>) =>
    vi.spyOn(store.client.orderStatusHistory, 'create').mockRejectedValueOnce(new Error('connection lost'));
  const untouchedCourier = () => {
    expect(adapter.createShipment).not.toHaveBeenCalled();
    expect(adapter.cancelShipment).not.toHaveBeenCalled();
  };

  it('is shipped by the sweep after the step that follows an adopted booking failed', async () => {
    const store = createStore({ order: { status: 'PROCESSING' }, shipment: { status: 'PENDING', awbNumber: null } });
    adapter.findShipmentByReference.mockResolvedValue({ state: 'found', awbNumber: 'AWB-REAL', providerPayload: {} });
    databaseDownOnce(store);
    const run = boot(store);
    await run('reconcile-booking-intents');
    await run('reconcile-booking-intents');
    await run('reconcile-booking-intents');

    expect(store.state().order.status).toBe('SHIPPED');
    expect(store.state().shipment).toMatchObject({ status: 'BOOKED', awbNumber: 'AWB-REAL' });
    expect(templates(store)).toEqual(['OrderShipped']);
    expect(adapter.findShipmentByReference).toHaveBeenCalledTimes(1);
    untouchedCourier();
  });

  it.each([
    ['yesterday', -1, undefined, ''],
    ['two days from now', 2, 2, 'Estimated delivery in 2 days. ']
  ])('is announced with its estimate only while that lies ahead: %s (N6-4)', async (_label, days, estimatedDays, text) => {
    const estimatedDelivery = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const store = createStore({ order: { status: 'PROCESSING' }, shipment: { estimatedDelivery } });
    await boot(store)('reconcile-booking-intents');

    expect(templates(store)).toEqual(['OrderShipped']);
    const { data } = store.state().outbox[0]!.payload as { data: Row };
    expect(data.estimatedDeliveryText).toBe(text);
    expect(data.estimatedDays).toBe(estimatedDays);
  });

  it.each([
    ['In Transit', ['OrderShipped']],
    ['Delivered', ['OrderDelivered']]
  ])('is repaired while the courier reports "%s", without announcing it as shipped again', async (status, messages) => {
    const store = createStore({
      order: { status: 'PROCESSING', paymentMode: 'COD' },
      payment: { status: 'CREATED', providerPaymentId: null }
    });
    databaseDownOnce(store);
    const run = boot(store);
    await expect(run('create-shipment', { orderId: 'o1' })).rejects.toThrow('connection lost');
    adapter.trackShipment.mockResolvedValue({ status, events: [], providerPayload: {} });
    await run('poll-shipment-statuses');
    await run('reconcile-booking-intents');

    expect(store.state().order.status).toBe('SHIPPED');
    expect(templates(store)).toEqual(messages);
    untouchedCourier();

    if (status === 'Delivered') {
      await run('poll-shipment-statuses');
      expect(store.state().order.status).toBe('DELIVERED');
      expect(store.state().payment.status).toBe('CAPTURED');
    }
  });

  const noRefund = { refundedAmountPaise: 0, refundPendingAmountPaise: 0, refundOwedPaise: 0 };
  it.each<[string, Row, Row, Row]>([
    ['was cancelled', { status: 'CANCELLED' }, {}, {}],
    ['was refunded', { status: 'REFUNDED' }, {}, {}],
    ['was placed without delivery', { status: 'CONFIRMED', deliveryEnabled: false }, {}, {}],
    ['is being refunded in full', { status: 'PROCESSING' }, {}, { ...noRefund, refundOwedPaise: 50000 }],
    ['lost its parcel to a cancellation', { status: 'PROCESSING' }, { status: 'CANCELLED' }, {}],
    // The status poll of an earlier version kept touching such rows, so updatedAt says nothing (D5-3).
    [
      'has had its parcel for 31 days',
      { status: 'PROCESSING' },
      { createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000), updatedAt: new Date() },
      {}
    ]
  ])('is left alone when the order %s', async (_label, order, shipment, payment) => {
    const store = createStore({ order, shipment, payment });
    const before = structuredClone(store.state());
    await boot(store)('reconcile-booking-intents');

    expect(store.state()).toEqual(before);
    untouchedCourier();
  });

  it.each(['CANCELLED', 'REFUNDED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'SHIPPED'])(
    'is left alone when the order became %s after the sweep read it',
    async (status) => {
      const store = createStore({ order: { status: 'PROCESSING' } });
      const findMany = store.client.shipment.findMany;
      vi.spyOn(store.client.shipment, 'findMany').mockImplementation(async (args) => {
        const rows = await findMany(args);
        if (rows.length > 0) store.state().order.status = status;
        return rows;
      });
      await boot(store)('reconcile-booking-intents');

      expect(store.state().order.status).toBe(status);
      expect(store.state().outbox).toEqual([]);
      untouchedCourier();
    }
  );

  it('is not cancelled by a booking job that finds it shipped a moment earlier', async () => {
    const store = createStore({ order: { status: 'PROCESSING' } });
    vi.spyOn(store.client.order, 'updateMany').mockImplementationOnce(async () => {
      store.state().order.status = 'SHIPPED';
      return { count: 0 };
    });
    const run = boot(store);
    await expect(run('create-shipment', { orderId: 'o1' })).rejects.toThrow('changed');
    await run('create-shipment', { orderId: 'o1' });

    expect(cancelJobs(store)).toEqual([]);
    untouchedCourier();
  });
});

describe('an order cancelled while its parcel was being booked', () => {
  it('has the parcel cancelled by a job that is retried', async () => {
    const store = createStore({ order: { status: 'CONFIRMED' }, shipment: null });
    adapter.createShipment.mockImplementation(async () => {
      store.state().order.status = 'CANCELLED';
      return { awbNumber: 'AWB-NEW', shiprocketOrderId: 'SR-NEW', providerPayload: {} };
    });
    adapter.cancelShipment.mockRejectedValueOnce(new Error('timed out'));
    adapter.cancelShipment.mockResolvedValue({ cancelled: true, providerPayload: {} });
    adapter.trackShipment.mockResolvedValue({ status: 'AWB Assigned', events: [], providerPayload: {} });
    const run = boot(store);
    await run('create-shipment', { orderId: 'o1' });

    expect(cancelJobs(store)).toEqual([{ orderId: 'o1', awbNumber: 'AWB-NEW' }]);
    await expect(run('cancel-shipment', cancelJobs(store)[0])).rejects.toThrow('timed out');
    expect(store.state().shipment.status).toBe('BOOKED');
    await run('cancel-shipment', cancelJobs(store)[0]);

    expect(adapter.cancelShipment).toHaveBeenLastCalledWith('SR-NEW');
    expect(store.state().shipment.status).toBe('CANCELLED');
    expect(store.state().order.status).toBe('CANCELLED');
    expect(templates(store)).not.toContain('OrderShipped');
  });

  it.each(['CANCELLED', 'REFUNDED'])('gets the cancellation from the retried booking job when the first run stopped early (%s)', async (status) => {
    const store = createStore({ order: { status } });
    await boot(store)('create-shipment', { orderId: 'o1' });
    expect(cancelJobs(store)).toEqual([{ orderId: 'o1', awbNumber: 'AWB-1' }]);
    expect(adapter.createShipment).not.toHaveBeenCalled();
  });

  it.each(['IN_TRANSIT', 'DELIVERED', 'CANCELLED'])('asks for no cancellation of a parcel that is %s', async (status) => {
    const store = createStore({ order: { status: 'REFUNDED' }, shipment: { status } });
    await boot(store)('create-shipment', { orderId: 'o1' });
    expect(cancelJobs(store)).toEqual([]);
  });

  it('counts a parcel the courier already holds as cancelled as done', async () => {
    const store = createStore({ order: { status: 'CANCELLED' }, shipment: { provider: 'DELHIVERY' } });
    adapter.cancelShipment.mockRejectedValue(new Error('Delhivery did not confirm cancellation'));
    adapter.trackShipment.mockResolvedValue({ status: 'Cancelled', events: [], providerPayload: {} });
    await boot(store)('cancel-shipment', { orderId: 'o1', awbNumber: 'AWB-1' });
    expect(store.state().shipment.status).toBe('CANCELLED');
  });
});

describe('a courier cancellation that was left to the merchant', () => {
  /** Out for delivery, cancelled by the courier, brought back to SHIPPED with "Check courier". */
  const broughtBack = async (run: (name: string, data?: unknown) => unknown, store: ReturnType<typeof createStore>) => {
    await run('update-shipment-status', webhook('Cancelled', '2026-12-01T10:00:00Z'));
    expect(store.state().order.status).toBe('OUT_FOR_DELIVERY');
    store.state().order.status = 'SHIPPED';
  };
  const untouched = (store: ReturnType<typeof createStore>) => {
    expect(store.state()).toMatchObject({ order: { status: 'SHIPPED' }, shipment: { status: 'CANCELLED' } });
    expect(store.restocked()).toBe(false);
    expect(templates(store)).toEqual(['AdminShipmentReview']);
    expect(store.state().outbox).toHaveLength(1);
  };

  it('is not applied to the order by a repeated webhook, and the order can be shipped again', async () => {
    const store = createStore({ order: { status: 'OUT_FOR_DELIVERY' }, shipment: { status: 'OUT_FOR_DELIVERY' } });
    const run = boot(store);
    await broughtBack(run, store);
    await run('update-shipment-status', webhook('Cancelled', '2026-12-01T11:00:00Z'));
    untouched(store);

    adapter.createShipment.mockResolvedValue({ awbNumber: 'AWB-NEW', providerPayload: {} });
    await run('create-shipment', { orderId: 'o1', rebook: true });
    expect(store.state().shipment).toMatchObject({ status: 'BOOKED', awbNumber: 'AWB-NEW' });

    // The new parcel is another matter: when the courier cancels that one, the order follows.
    await run('update-shipment-status', webhook('Cancelled', '2026-12-02T10:00:00Z', 'AWB-NEW'));
    expect(store.state().order.status).toBe('CANCELLED');
    expect(store.state().outbox.map((row) => row.jobName)).toContain('initiate-razorpay-refund');
  });

  it('is not applied to the order by the poll', async () => {
    const store = createStore({ order: { status: 'OUT_FOR_DELIVERY' }, shipment: { status: 'OUT_FOR_DELIVERY' } });
    const run = boot(store);
    await broughtBack(run, store);
    store.state().shipment.status = 'IN_TRANSIT';
    adapter.trackShipment.mockResolvedValue({ status: 'Cancelled', events: [], providerPayload: {} });
    await run('poll-shipment-statuses');
    untouched(store);
  });
});

describe('the "shipped" message goes out once per parcel', () => {
  const shipped = (store: ReturnType<typeof createStore>) => templates(store).filter((name) => name === 'OrderShipped');
  const booking = { awbNumber: 'AWB-1', providerPayload: {} };
  /** The parcel is booked and stored, and the step after it (status and message) fails. */
  const bookedButNotAnnounced = async (order: Row, shipment: Row | null, data: Row) => {
    const store = createStore({ order, shipment });
    adapter.createShipment.mockResolvedValue(booking);
    vi.spyOn(store.client.orderStatusHistory, 'create').mockRejectedValueOnce(new Error('connection lost'));
    const run = boot(store);
    await expect(run('create-shipment', { orderId: 'o1', ...data })).rejects.toThrow('connection lost');
    await run('create-shipment', { orderId: 'o1', ...data }, 2).catch(() => undefined);
    return { store, run };
  };
  const scan = async (run: ReturnType<typeof boot>, via: string, status: string, time: string) => {
    adapter.trackShipment.mockResolvedValue({ status, events: [], providerPayload: {} });
    if (via === 'webhook') await run('update-shipment-status', webhook(status, time));
    else await run('poll-shipment-statuses');
  };

  it.each(['webhook', 'poll'])('at booking, and not again at the first scans (%s)', async (via) => {
    const store = createStore({ order: { status: 'CONFIRMED' }, shipment: null });
    adapter.createShipment.mockResolvedValue(booking);
    const run = boot(store);
    await run('create-shipment', { orderId: 'o1' });
    await scan(run, via, 'Picked Up', '2026-12-01T10:00:00Z');
    await scan(run, via, 'In Transit', '2026-12-01T12:00:00Z');
    expect(store.state().shipment.status).toBe('IN_TRANSIT');
    expect(shipped(store)).toHaveLength(1);
  });

  it.each([
    ['an order marked shipped by hand before it was booked', { status: 'SHIPPED' }, null, {}],
    ['a parcel shipped again', { status: 'SHIPPED' }, { status: 'CANCELLED', awbNumber: 'AWB-DEAD' }, { rebook: true }]
  ])('at the first scan when the booking could not announce it: %s', async (_label, order, shipment, data) => {
    const { store, run } = await bookedButNotAnnounced(order, shipment, data);
    expect(store.state().shipment).toMatchObject({ status: 'BOOKED', awbNumber: 'AWB-1' });
    expect(shipped(store)).toEqual([]);
    await scan(run, 'webhook', 'Picked Up', '2026-12-01T10:00:00Z');
    await scan(run, 'webhook', 'In Transit', '2026-12-01T12:00:00Z');
    await run('reconcile-booking-intents');
    expect(shipped(store)).toHaveLength(1);
  });

  it('at the first scan when that arrives before the booking was finished', async () => {
    const store = createStore({ order: { status: 'CONFIRMED' } });
    const run = boot(store);
    await scan(run, 'webhook', 'In Transit', '2026-12-01T10:00:00Z');
    await run('reconcile-booking-intents');
    expect(store.state().order.status).toBe('SHIPPED');
    expect(shipped(store)).toHaveLength(1);
  });
});

describe('a cancellation the courier does not accept', () => {
  const store = () => createStore({ order: { status: 'CANCELLED', shiprocketOrderId: 'SR-1' }, shipment: { status: 'PICKED_UP' } });
  const job = { orderId: 'o1', awbNumber: 'AWB-1' };
  beforeEach(() => {
    adapter.cancelShipment.mockRejectedValue(new Error('Order cannot be cancelled'));
    adapter.trackShipment.mockResolvedValue({ status: 'In Transit', events: [], providerPayload: {} });
  });

  it('is put in front of the merchant after the last attempt, once', async () => {
    const s = store();
    const run = boot(s);
    for (const attempt of [1, 2]) {
      await expect(run('cancel-shipment', job, attempt)).rejects.toThrow('cannot be cancelled');
      expect(s.state().history).toEqual([]);
      expect(s.state().outbox).toEqual([]);
    }
    await expect(run('cancel-shipment', job, 3)).rejects.toThrow('cannot be cancelled');
    // Started again by hand, and asked for a second time.
    await expect(run('cancel-shipment', job, 4)).rejects.toThrow('cannot be cancelled');
    await expect(run('cancel-shipment', job, 3)).rejects.toThrow('cannot be cancelled');

    expect(s.state().history).toEqual([
      expect.objectContaining({ fromStatus: 'CANCELLED', toStatus: 'CANCELLED', note: expect.stringContaining('AWB-1') })
    ]);
    expect(isMerchantOnlyShipmentNote(s.state().history[0]?.note as string)).toBe(true);
    expect(s.state().outbox.map((row) => row.payload)).toEqual([
      expect.objectContaining({
        to: 'owner@example.com',
        template: 'AdminShipmentReview',
        data: expect.objectContaining({ orderNumber: 'ORD-1', awb: 'AWB-1' })
      })
    ]);
    expect(s.state().shipment.status).toBe('PICKED_UP');
  });

  it('is no report when the courier already holds the parcel as cancelled', async () => {
    const s = store();
    adapter.trackShipment.mockResolvedValue({ status: 'Cancelled', events: [], providerPayload: {} });
    await boot(s)('cancel-shipment', job, 3);
    expect(s.state().shipment.status).toBe('CANCELLED');
    expect(s.state().history).toEqual([]);
    expect(s.state().outbox).toEqual([]);
  });

  // Delhivery shows a cancelled forward parcel as returning, and refuses to cancel it again.
  it.each(['RTO In Transit', 'RTO Delivered'])('at Delhivery "%s" counts as cancelled, at Shiprocket it does not', async (status) => {
    adapter.trackShipment.mockResolvedValue({ status, events: [], providerPayload: {} });
    const delhivery = createStore({ order: { status: 'CANCELLED' }, shipment: { provider: 'DELHIVERY' } });
    await boot(delhivery)('cancel-shipment', job, 3);
    expect(delhivery.state().shipment.status).toBe('CANCELLED');
    expect(delhivery.state().history).toEqual([]);

    const shiprocket = store();
    await expect(boot(shiprocket)('cancel-shipment', job, 1)).rejects.toThrow('cannot be cancelled');
    expect(shiprocket.state().shipment.status).toBe('PICKED_UP');
  });
});

describe('a scan that arrives by webhook and by tracking', () => {
  const readable = { status: 'Out For Delivery', description: 'Out for delivery', location: 'Hub', occurredAt: '2026-12-01T10:00:00.000Z' };
  it.each([[['webhook', 'poll']], [['poll', 'webhook']]])('is kept once (%s)', async (order) => {
    const s = createStore({ shipment: { status: 'IN_TRANSIT' } });
    const run = boot(s);
    adapter.trackShipment.mockResolvedValue({ status: 'Out For Delivery', events: [readable], providerPayload: {} });
    for (const via of order) {
      if (via === 'poll') await run('poll-shipment-statuses');
      else await run('update-shipment-status', webhook('Out For Delivery', '2026-12-01T10:00:00Z'));
    }
    if (order[0] === 'webhook') {
      // The poll reads the scans only when something changed.
      s.state().shipment.status = 'IN_TRANSIT';
      await run('poll-shipment-statuses');
    }
    expect(s.state().events).toHaveLength(1);
  });
});

describe('a booking the courier refused', () => {
  const refusal = new CourierRefusalError('Shiprocket AWB assignment failed: wallet balance is too low');
  const partial = { state: 'found', shiprocketOrderId: 'SR-1', shiprocketShipmentId: 'SH-1', providerPayload: {} };
  const refused = (s: ReturnType<typeof createStore>) =>
    isBookingRefused(s.state().shipment as Parameters<typeof isBookingRefused>[0]);
  const attempts = async (run: ReturnType<typeof boot>, count = 3) => {
    for (let attempt = 1; attempt <= count; attempt++) {
      await run('create-shipment', { orderId: 'o1' }, attempt).catch(() => undefined);
    }
  };
  beforeEach(() => {
    adapter.createShipment.mockRejectedValue(refusal);
    adapter.findShipmentByReference.mockResolvedValue(partial);
  });

  it('can be shipped again only once the last attempt is over', async () => {
    const s = createStore({ order: { status: 'CONFIRMED' }, shipment: null });
    const run = boot(s);
    await attempts(run, 2);
    expect(refused(s)).toBe(false);
    await expect(run('create-shipment', { orderId: 'o1' }, 3)).rejects.toThrow('wallet');
    expect(refused(s)).toBe(true);
    expect(s.state().order.shipmentBookingError).toContain('wallet');
  });

  it.each([
    ['the last attempt got no answer', () => adapter.createShipment.mockRejectedValueOnce(refusal).mockRejectedValue(new Error('timed out'))],
    ['the courier could not be asked about it', () => adapter.findShipmentByReference.mockRejectedValue(new Error('timed out'))]
  ])('stays blocked when %s', async (_label, arrange) => {
    const s = createStore({ order: { status: 'CONFIRMED' }, shipment: null });
    arrange();
    await attempts(boot(s));
    expect(s.state().shipment.status).toBe('PENDING');
    expect(refused(s)).toBe(false);
  });

  it('is looked up first when it is shipped again, and resumed instead of made twice', async () => {
    const s = createStore({ order: { status: 'CONFIRMED' }, shipment: null });
    const run = boot(s);
    await attempts(run);
    adapter.createShipment.mockClear();
    adapter.createShipment.mockResolvedValue({ awbNumber: 'AWB-NEW', providerPayload: {} });
    await run('create-shipment', { orderId: 'o1' });
    // Another job for the same order (the sweep's, or a second press) finds the parcel booked.
    await run('create-shipment', { orderId: 'o1' });
    expect(adapter.createShipment).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ existingProviderOrder: { shiprocketOrderId: 'SR-1', shiprocketShipmentId: 'SH-1' } })
    );
    expect(s.state().shipment).toMatchObject({ status: 'BOOKED', awbNumber: 'AWB-NEW' });
  });

  it('is blocked while the sweep has it tried again, under an id no earlier booking used', async () => {
    const s = createStore({ order: { status: 'CONFIRMED' }, shipment: null });
    const run = boot(s);
    await attempts(run);
    await run('reconcile-booking-intents');
    expect(refused(s)).toBe(false);
    const [first] = s.state().outbox;
    // The merchant ships it again later: a new round, and the queue still knows the old ids.
    const meta = (s.state().shipment.webhookPayload as { bookingIntent: Row }).bookingIntent;
    Object.assign(meta, { startedAt: '2027-01-01T00:00:00.000Z', sweepRequeues: 0 });
    await run('reconcile-booking-intents');
    const [, second] = s.state().outbox;
    expect(first).toMatchObject({ jobName: 'create-shipment', jobId: expect.any(String) });
    expect(second?.jobId).not.toBe(first?.jobId);
  });

  it('can be shipped again after the sweep gave up on an order the courier holds without an AWB', async () => {
    const s = createStore({
      order: { status: 'CONFIRMED' },
      shipment: {
        status: 'PENDING',
        awbNumber: null,
        webhookPayload: { bookingIntent: { clientReference: 'ORD-1', startedAt: '2026-12-01T00:00:00.000Z', sweepRequeues: 3 } }
      }
    });
    const run = boot(s);
    await run('reconcile-booking-intents');
    expect(refused(s)).toBe(true);
    expect(s.state().outbox).toEqual([]);
  });
});

describe('why "Ship order" did not end in a parcel (E6-5)', () => {
  const unbooked = (seed: Parameters<typeof createStore>[0] = {}) =>
    createStore({ shipment: null, ...seed, order: { status: 'CONFIRMED', ...seed.order } });
  const ship = (run: ReturnType<typeof boot>, attempt: number) => run('create-shipment', { orderId: 'o1' }, attempt);
  const reason = (store: ReturnType<typeof createStore>) => store.state().order.shipmentBookingError ?? null;
  const address = {
    fullName: 'Asha Rao',
    phone: '12345',
    line1: 'Street 1',
    city: 'Hyderabad',
    state: 'Telangana',
    pincode: '500001'
  };

  it.each([
    ['a product has no weight', { weight: null }, {}, 'Order ORD-1: No weight is saved for Ghee – 500 g.'],
    ['the phone number is unusable', { order: { shippingAddress: address } }, {}, 'Order ORD-1: The phone number'],
    ['the courier login is missing', {}, { courierConfigured: false }, 'Order ORD-1: This order was priced with SHIPROCKET']
  ])('is stored on the order after the last attempt when %s', async (_label, seed, options, expected) => {
    const s = unbooked(seed);
    const run = boot(s, options);
    await expect(ship(run, 1)).rejects.toThrow();
    await expect(ship(run, 2)).rejects.toThrow();
    expect(reason(s)).toBeNull();
    // The same text goes into the alert mail, which is made from the error.
    await expect(ship(run, 3)).rejects.toThrow(expected);
    expect(reason(s)).toContain(expected);
    expect(s.state().order.shipmentBookingFailedAt).toBeInstanceOf(Date);
    expect(adapter.createShipment).not.toHaveBeenCalled();
  });

  it('is not stored while the courier is tried again, and never left behind by an earlier job', async () => {
    const s = unbooked({ order: { shipmentBookingError: 'Order ORD-1: No weight', shipmentBookingFailedAt: YESTERDAY } });
    const run = boot(s);
    adapter.createShipment.mockRejectedValueOnce(new CourierRefusalError('wallet balance is too low'));
    adapter.findShipmentByReference.mockResolvedValue({ state: 'not_found' });
    await expect(ship(run, 1)).rejects.toThrow('wallet');
    expect(reason(s)).toBeNull();
    adapter.createShipment.mockResolvedValue({ awbNumber: 'AWB-NEW', providerPayload: {} });
    await ship(run, 2);
    expect(s.state().order).toMatchObject({ status: 'SHIPPED', shipmentBookingError: null, shipmentBookingFailedAt: null });
  });

  it('goes away when a later try succeeds', async () => {
    const s = unbooked({ order: { shipmentBookingError: 'Order ORD-1: wallet', shipmentBookingFailedAt: YESTERDAY } });
    adapter.createShipment.mockResolvedValue({ awbNumber: 'AWB-NEW', providerPayload: {} });
    await ship(boot(s), 2);
    expect(s.state().order).toMatchObject({ status: 'SHIPPED', shipmentBookingError: null, shipmentBookingFailedAt: null });
  });

  it('is said in plain words when the program itself failed', async () => {
    const s = unbooked();
    adapter.createShipment.mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'x')"));
    await expect(ship(boot(s), 3)).rejects.toThrow("Order ORD-1: Cannot read properties of undefined (reading 'x')");
    expect(reason(s)).toContain('Order ORD-1: A technical fault stopped the booking.');
  });

  it.each([
    ['has a parcel by now', (db: { order: Row; shipment: Row }) => Object.assign(db.shipment, { id: 's1', awbNumber: 'AWB-9', status: 'BOOKED' })],
    ['was cancelled meanwhile', (db: { order: Row }) => Object.assign(db.order, { status: 'CANCELLED' })]
  ])('is not stored on an order that %s', async (_label, meanwhile) => {
    const s = unbooked({ weight: null, beforeLock: meanwhile });
    await expect(ship(boot(s), 3)).rejects.toThrow('No weight');
    expect(reason(s)).toBeNull();
  });
});

describe('a courier that refuses the saved login (E6-8)', () => {
  const alertsOf = async (jobName: string, error: Error, runs = 3, alert = vi.fn().mockResolvedValue('sent')) => {
    adapter.trackShipment.mockRejectedValue(error);
    adapter.checkServiceability.mockRejectedValue(error);
    const run = boot(createStore({}), { alert });
    for (let i = 0; i < runs; i++) await run(jobName);
    return alert.mock.calls.map(([input]) => input as { template: string; failureStage: string; errorMessage: string });
  };

  it.each([
    ['poll-shipment-statuses', 'Delhivery API error 401: Invalid token'],
    ['poll-shipment-statuses', 'Shiprocket rejected the request (HTTP 403): Unauthorized'],
    ['shiprocket-token-refresh', 'Shiprocket auth HTTP 400']
  ])('%s tells the staff once: %s', async (jobName, message) => {
    const alerts = await alertsOf(jobName, new Error(message));
    expect(alerts).toEqual([expect.objectContaining({ template: 'CourierLoginRefused', failureStage: 'PROVIDER_RUNTIME' })]);
    expect(alerts[0]?.errorMessage).toContain(message);
  });

  it('tells them at the next run when the first mail could not be sent, and then once', async () => {
    const alert = vi.fn().mockResolvedValueOnce('failed').mockResolvedValue('sent');
    expect(await alertsOf('poll-shipment-statuses', new Error('Delhivery API error 401: Invalid token'), 4, alert)).toHaveLength(2);
  });

  it.each(['Delhivery API error 503: busy', 'Shiprocket auth HTTP 429', 'Shiprocket request failed (HTTP 404)', 'timed out'])(
    'no login alert for: %s',
    async (message) => {
      expect(await alertsOf('poll-shipment-statuses', new Error(message))).toEqual([]);
    }
  );
});
