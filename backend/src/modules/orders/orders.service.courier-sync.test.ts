import type { FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const trackShipment = vi.fn();
vi.mock('@modules/shipping/shipping-provider', () => ({
  createShippingProvider: () => null,
  createShippingAdapterForProvider: () => ({ trackShipment })
}));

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
function harness(seed: { order?: Row; shipment?: Row; payment?: Row | null; race?: (db: { order: Row; shipment: Row }) => void }) {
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
    events: [] as Row[]
  };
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
    couponUsage: { findMany: async () => [] }
  };
  const fastify = {
    prisma: {
      shipment: {
        findUnique: async () => ({
          ...db.shipment,
          order: { ...db.order, payment: { ...db.payment }, statusHistory: db.history.map((entry) => ({ ...entry })) }
        })
      },
      storeSettings: { findUnique: async () => ({ contactEmail: 'owner@example.com' }) },
      $transaction: async (fn: (arg: unknown) => Promise<unknown>) => {
        seed.race?.(db);
        return fn(tx);
      }
    },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance;
  const service = new OrdersService(fastify);
  const enqueue = vi
    .spyOn(
      service as unknown as { enqueueOutboxMessage: (...args: unknown[]) => Promise<void> },
      'enqueueOutboxMessage'
    )
    .mockResolvedValue(undefined);
  const jobs = () =>
    enqueue.mock.calls.map(([queue, , payload]) => (queue === 'refunds' ? 'refund' : (payload as Row).template));
  return { db, service, enqueue, jobs };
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
    expect(h.enqueue).toHaveBeenCalledExactlyOnceWith(
      'notifications',
      'send-primary',
      expect.objectContaining({ template: 'OutForDelivery', email: 'c@example.com' }),
      'shipping:primary:o1:AWB-1:out-for-delivery'
    );
  });

  it('refunds and notifies when it cancels the order itself', async () => {
    report('Cancelled');
    const h = harness({});
    await h.service.adminSyncShipmentStatus('s1');
    expect(h.db.order.status).toBe('CANCELLED');
    expect(h.jobs().sort()).toEqual(['OrderCancelled', 'refund']);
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
