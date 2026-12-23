import type { FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const trackShipment = vi.fn();
vi.mock('@modules/shipping/shipping-provider', () => ({
  createShippingProvider: () => null,
  createShippingAdapterForProvider: () => ({ trackShipment })
}));

import { resolveShipmentReview } from '@common/shipping/shipment-review';
import { OrdersService } from './orders.service';

type Row = Record<string, unknown>;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (expected === null || typeof expected !== 'object') return row[key] === expected;
    const filter = expected as { in?: unknown[]; notIn?: unknown[]; not?: unknown };
    if (filter.in) return filter.in.includes(row[key]);
    if (filter.notIn) return !filter.notIn.includes(row[key]);
    if ('not' in filter) return row[key] !== filter.not;
    throw new Error(`Unsupported filter on ${key}`);
  });
}

/**
 * Keeps one order, shipment and payment and HONOURS `where`. `race` runs between the
 * service's read and its transaction, like a webhook landing at that moment.
 */
function harness(seed: { order?: Row; shipment?: Row; payment?: Row | null; race?: (db: { order: Row; shipment: Row }) => void; announced?: boolean; couponUses?: number }) {
  const db = {
    order: {
      id: 'o1',
      orderNumber: 'ORD-1',
      status: 'SHIPPED',
      paymentMode: 'PREPAID',
      user: { email: 'c@example.com', phone: null },
      items: [],
      ...seed.order
    } as Row,
    shipment: {
      id: 's1',
      provider: 'SHIPROCKET',
      awbNumber: 'AWB-1',
      status: 'BOOKED',
      estimatedDelivery: null,
      trackingUrl: null,
      ...seed.shipment
    } as Row,
    payment: { orderId: 'o1', status: 'CAPTURED', providerPaymentId: 'pay_1', amount: 1000, ...seed.payment } as Row,
    history: [] as Row[],
    events: [] as Row[],
    /** One of the uses is by this order. */
    coupon: { usesCount: seed.couponUses ?? 0 },
    couponUsages: (seed.couponUses ? [{ id: 'u1', couponId: 'c1', orderId: 'o1' }] : []) as Row[],
    /** What the call changed on the shelf, by the key of each movement. */
    movements: {} as Record<string, number>
  };
  const outbox: Row[] = [];
  const cas = (row: Row) => async ({ where, data }: { where: Row; data: Row }) => {
    if (!matches(row, where)) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  };
  // `update` by id ignores the current state, exactly like Prisma's.
  const update = (row: Row) => async ({ data }: { data: Row }) => Object.assign(row, data);
  const tx = {
    shipment: { updateMany: cas(db.shipment), update: update(db.shipment) },
    order: { updateMany: cas(db.order), update: update(db.order) },
    payment: { updateMany: cas(db.payment) },
    orderStatusHistory: {
      create: async ({ data }: { data: Row }) => db.history.push(data),
      findFirst: async () => null
    },
    shipmentEvent: {
      findMany: async () => db.events,
      createMany: async ({ data }: { data: Row[] }) => db.events.push(...data)
    },
    couponUsage: {
      findMany: async ({ where }: { where: Row }) => db.couponUsages.filter((usage) => matches(usage, where)),
      delete: async ({ where }: { where: Row }) => {
        db.couponUsages = db.couponUsages.filter((usage) => !matches(usage, where));
      }
    },
    coupon: {
      update: async ({ data }: { data: { usesCount: { decrement: number } } }) => {
        db.coupon.usesCount -= data.usesCount.decrement;
      }
    },
    inventory: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => ({ quantity: 10, lowStockThreshold: 1, lowStockAlerted: false })
    },
    inventoryAdjustment: {
      findUnique: async ({ where }: { where: { idempotencyKey: string } }) =>
        where.idempotencyKey in db.movements ? { id: where.idempotencyKey } : null,
      create: async ({ data }: { data: { idempotencyKey: string; delta: number } }) => {
        db.movements[data.idempotencyKey] = data.delta;
      }
    },
    storeSettings: { findUnique: async () => ({ contactEmail: 'owner@example.com' }) },
    outboxMessage: {
      findFirst: async () => (seed.announced ? { id: 'sent' } : null),
      create: async ({ data }: { data: Row }) => outbox.push(data)
    }
  };
  const fastify = {
    prisma: {
      shipment: {
        findUnique: async () => ({
          ...db.shipment,
          order: { ...db.order, payment: { ...db.payment }, statusHistory: db.history.map((entry) => ({ ...entry })) }
        })
      },
      $transaction: async (fn: (arg: unknown) => Promise<unknown>) => {
        seed.race?.(db);
        return fn(tx);
      }
    },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance;
  const service = new OrdersService(fastify);
  const jobs = () =>
    outbox.map(({ queueName, payload }) => (queueName === 'refunds' ? 'refund' : (payload as Row).template));
  return { db, service, outbox, jobs };
}

const report = (status: string, events: Row[] = []) =>
  trackShipment.mockResolvedValue({ status, events, providerPayload: {} });

beforeEach(() => {
  trackShipment.mockReset();
});

describe('adminSyncShipmentStatus', () => {
  it('tells the customer about every transition it applies, with the id the webhook uses', async () => {
    report('Out For Delivery');
    const h = harness({ shipment: { status: 'IN_TRANSIT' } });
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.outbox).toEqual([
      {
        queueName: 'notifications',
        jobName: 'send-primary',
        payload: expect.objectContaining({ template: 'OutForDelivery', email: 'c@example.com' }),
        jobId: 'shipping-primary-o1-AWB-1-out-for-delivery'
      }
    ]);
  });

  it.each([
    ['OUT_FOR_DELIVERY', 'OUT_FOR_DELIVERY', false, []],
    ['BOOKED', 'SHIPPED', true, []],
    ['BOOKED', 'SHIPPED', false, ['OrderShipped']]
  ])('a parcel in transit after %s (order %s, announced before: %s): the shipped message is sent once per parcel', async (before, orderStatus, announced, sent) => {
    report('In Transit');
    const h = harness({ order: { status: orderStatus }, shipment: { status: before }, announced });
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.shipment.status).toBe('IN_TRANSIT');
    expect(h.jobs()).toEqual(sent);
  });

  it('refunds and notifies when it cancels the order itself', async () => {
    report('Cancelled');
    const h = harness({});
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.order.status).toBe('CANCELLED');
    expect(h.jobs().sort()).toEqual(['OrderCancelled', 'refund']);
  });

  it('gives stock, coupon and money of a paid order back once when the courier cancelled the parcel', async () => {
    report('Cancelled');
    const h = harness({ order: { items: [{ variantId: 'v1', quantity: 2 }] }, couponUses: 3 });
    h.db.history.push({ triggeredBy: 'PREPAID_CONFIRMED', note: null });
    await h.service.adminSyncShipmentStatus('s1');
    await h.service.adminSyncShipmentStatus('s1');

    expect(h.db.order.status).toBe('CANCELLED');
    expect(h.db.movements).toEqual({ 'cancel:o1:v1': 2 });
    expect(h.db.coupon.usesCount).toBe(2);
    expect(h.db.couponUsages).toEqual([]);
    expect(h.outbox.filter((row) => row.queueName === 'refunds')).toEqual([
      expect.objectContaining({
        jobName: 'initiate-razorpay-refund',
        payload: expect.objectContaining({ orderId: 'o1', sourceStatus: 'SHIPPED' }),
        jobId: 'initiate-razorpay-refund-o1-full-courier-cancel'
      })
    ]);
  });

  it.each(['SHIPPED', 'OUT_FOR_DELIVERY'])('records the cash of a COD order (%s) the courier reports delivered', async (status) => {
    report('Delivered');
    const h = harness({
      order: { paymentMode: 'COD', status },
      shipment: { status: 'IN_TRANSIT' },
      payment: { status: 'CREATED', providerPaymentId: null }
    });
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.order.status).toBe('DELIVERED');
    expect(h.db.payment).toMatchObject({ status: 'CAPTURED', capturedAt: expect.any(Date) });
  });

  it('refunds and notifies nobody when another writer moved the order first', async () => {
    report('Cancelled');
    const h = harness({ race: (db) => { db.order.status = 'DELIVERED'; } });
    const result = await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.order.status).toBe('DELIVERED');
    expect(h.jobs()).toEqual([]);
    expect(result.orderStatus).toBe('SHIPPED');
  });

  it('collects no COD when it lost the order', async () => {
    report('Delivered');
    const h = harness({
      order: { paymentMode: 'COD', status: 'OUT_FOR_DELIVERY' },
      payment: { status: 'CREATED' },
      race: (db) => { db.order.status = 'CANCELLED'; }
    });
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.payment.status).toBe('CREATED');
    expect(h.db.order.status).toBe('CANCELLED');
  });

  it.each(['REFUNDED', 'PARTIALLY_REFUNDED'])('never turns a %s COD payment back into captured', async (status) => {
    report('Delivered');
    const h = harness({
      order: { paymentMode: 'COD', status: 'OUT_FOR_DELIVERY' },
      shipment: { status: 'OUT_FOR_DELIVERY' },
      payment: { status }
    });
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.order.status).toBe('DELIVERED');
    expect(h.db.payment.status).toBe(status);
  });

  it('does not write the old parcel status onto a shipment that was re-booked meanwhile', async () => {
    report('Cancelled');
    const h = harness({ race: (db) => { db.shipment.awbNumber = 'AWB-NEW'; } });
    const result = await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.shipment.status).toBe('BOOKED');
    expect(h.db.order.status).toBe('SHIPPED');
    expect(result.synced).toBe(false);
    expect(h.jobs()).toEqual([]);
  });

  it('corrects an order that ran ahead only while it is still in that state', async () => {
    report('In Transit');
    const h = harness({
      order: { status: 'OUT_FOR_DELIVERY' },
      race: (db) => { db.order.status = 'DELIVERED'; }
    });
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.order.status).toBe('DELIVERED');
    expect(h.db.history).toEqual([]);
  });

  it('brings an order whose parcel the courier cancelled on the road back to SHIPPED, without a refund', async () => {
    report('Cancelled');
    const h = harness({ order: { status: 'OUT_FOR_DELIVERY' }, shipment: { status: 'OUT_FOR_DELIVERY' } });
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.order.status).toBe('SHIPPED');
    expect(h.db.shipment.status).toBe('CANCELLED');
    expect(h.jobs()).toEqual(['AdminShipmentReview']);
  });

  it('leaves that order to the merchant when the button is pressed again', async () => {
    report('Cancelled');
    const h = harness({ order: { status: 'OUT_FOR_DELIVERY' }, shipment: { status: 'OUT_FOR_DELIVERY' } });
    await h.service.adminSyncShipmentStatus('s1');
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.order.status).toBe('SHIPPED');
    expect(h.jobs()).toEqual(['AdminShipmentReview']);
  });

  it('stores each courier scan once however often the button is pressed', async () => {
    const scan = { status: 'PU', description: 'Picked up', occurredAt: '2026-12-01T10:00:00.000Z' };
    const h = harness({});
    report('Picked Up', [scan]);
    await h.service.adminSyncShipmentStatus('s1');
    report('In Transit', [scan]);
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.events).toHaveLength(1);
  });

  it('reports a partial delivery to the merchant and collects nothing', async () => {
    report('Partial_Delivered');
    const h = harness({
      order: { paymentMode: 'COD', status: 'OUT_FOR_DELIVERY' },
      shipment: { status: 'OUT_FOR_DELIVERY' },
      payment: { status: 'CREATED' }
    });
    const result = await h.service.adminSyncShipmentStatus('s1');
    expect(result.message).toContain('Only part of the parcel was delivered');
    expect(h.db.payment.status).toBe('CREATED');
    expect(h.db.order.status).toBe('OUT_FOR_DELIVERY');
    expect(h.jobs()).toEqual(['AdminShipmentReview']);
  });

  it('brings an order whose parcel is coming back to SHIPPED, where it can be cancelled and refunded', async () => {
    report('RTO Initiated');
    const h = harness({ order: { status: 'OUT_FOR_DELIVERY' }, shipment: { status: 'OUT_FOR_DELIVERY' } });
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.order.status).toBe('SHIPPED');
    expect(h.db.shipment.status).toBe('RTO_INITIATED');
    expect(h.jobs()).toEqual(['AdminShipmentReview']);
  });
});

describe('scans of a parcel that was shipped again', () => {
  const at = (hour: number) => new Date(Date.UTC(2026, 11, 1, hour));
  const booked = (awb: string, hour: number) => ({
    id: `booked-${awb}`,
    note: 'Shipment booked by admin via Shiprocket',
    fromStatus: 'SHIPPED',
    toStatus: 'SHIPPED',
    createdAt: at(hour)
  });
  const history = (bookedAgain = booked('AWB-2', 14)) => [
    bookedAgain,
    { id: 'back', note: 'Synced from the courier', fromStatus: 'OUT_FOR_DELIVERY', toStatus: 'SHIPPED', createdAt: at(13) },
    {
      id: 'cancelled',
      note: resolveShipmentReview({
        statusText: 'Cancelled',
        mappedStatus: 'CANCELLED',
        orderStatus: 'OUT_FOR_DELIVERY',
        awb: 'AWB-1'
      })!.note,
      fromStatus: 'OUT_FOR_DELIVERY',
      toStatus: 'OUT_FOR_DELIVERY',
      createdAt: at(12)
    },
    booked('AWB-1', 8)
  ];
  const scan = (id: string, hour: number) => ({
    id,
    shipmentId: 's1',
    status: id,
    location: null,
    description: null,
    occurredAt: at(hour)
  });
  const events = [scan('new-pickup', 16), scan('old-cancelled', 11), scan('old-out', 10), scan('old-pickup', 9)];
  const manual = { ...booked('AWB-2', 14), note: 'AWB AWB-2 attached manually (booked outside the app at SHIPROCKET)' };

  const seen = (statusHistory: Row[], awbNumber: string, exposeInternalReferences: boolean) => {
    const order = {
      id: 'o1',
      status: 'SHIPPED',
      paymentMode: 'PREPAID',
      items: [],
      payment: null,
      invoice: null,
      shippingAddress: {},
      createdAt: at(1),
      updatedAt: at(1),
      statusHistory,
      shipment: { id: 's1', provider: 'SHIPROCKET', status: 'IN_TRANSIT', awbNumber, createdAt: at(8), updatedAt: at(16), events }
    };
    const { shipment } = (
      harness({}).service as unknown as {
        serializeOrder: (order: unknown, options: Row) => { shipment: { events: Array<{ id: string }> } };
      }
    ).serializeOrder(order, { exposeProviderReferences: exposeInternalReferences, exposeInternalReferences });
    return shipment.events.map(({ id }) => id);
  };

  it.each([['through the app', history()], ['with a number typed in', history(manual)]])(
    'the customer sees only the new parcel when it was booked %s',
    (_name, rows) => {
      expect(seen(rows, 'AWB-2', false)).toEqual(['new-pickup']);
      expect(seen(rows, 'AWB-2', true)).toHaveLength(4);
    }
  );

  it('the customer still sees every scan while the order has its first parcel', () => {
    expect(seen(history().slice(1), 'AWB-1', false)).toHaveLength(4);
    expect(seen([booked('AWB-1', 8)], 'AWB-1', false)).toHaveLength(4);
  });

  it('customer tracking by number follows the same rule', async () => {
    const service = new OrdersService({
      prisma: {
        shipment: { findFirst: async () => ({ id: 's1', awbNumber: 'AWB-2', events, order: { statusHistory: history() } }) }
      }
    } as unknown as FastifyInstance);
    expect((await service.getShippingTracking('u1', 'AWB-2')).map(({ id }) => id)).toEqual(['new-pickup']);
  });
});

describe('courier reports on the order page', () => {
  const NOTE = 'Courier report, needs your decision (AWB AWB-1): Parcel lost or damaged. Raise a claim.';
  const customerHistory = (exposeInternalReferences: boolean) => {
    const { service } = harness({});
    const now = new Date();
    const order = {
      id: 'o1',
      status: 'SHIPPED',
      paymentMode: 'PREPAID',
      items: [],
      payment: null,
      shipment: null,
      invoice: null,
      shippingAddress: {},
      createdAt: now,
      updatedAt: now,
      statusHistory: [
        { id: 'h1', note: NOTE, fromStatus: 'SHIPPED', toStatus: 'SHIPPED', createdAt: now },
        { id: 'h2', note: 'Shipment booked', fromStatus: 'CONFIRMED', toStatus: 'SHIPPED', createdAt: now }
      ]
    };
    const serialized = (
      service as unknown as {
        serializeOrder: (order: unknown, options: Row) => { statusHistory: Array<{ id: string }> };
      }
    ).serializeOrder(order, { exposeProviderReferences: exposeInternalReferences, exposeInternalReferences });
    return serialized.statusHistory.map((entry) => entry.id);
  };

  it('are shown to the merchant and never to the customer', () => {
    expect(customerHistory(true)).toEqual(['h1', 'h2']);
    expect(customerHistory(false)).toEqual(['h2']);
  });
});
