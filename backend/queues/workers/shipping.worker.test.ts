import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { workerWarn, workerError } = vi.hoisted(() => ({ workerWarn: vi.fn(), workerError: vi.fn() }));
vi.mock('pino', () => ({
  default: () => ({ debug: vi.fn(), info: vi.fn(), warn: workerWarn, error: workerError })
}));

let failedHandler: ((job: unknown, error: Error) => void) | undefined;

const state = {
  processor: undefined as undefined | ((job: { name: string; data: unknown }) => Promise<void>),
  notificationsAdd: vi.fn(),
  createShipment: vi.fn(),
  orderUpdateTopLevel: vi.fn(),
  cancelShipmentDelhivery: vi.fn(),
  cancelShipmentShiprocket: vi.fn(),
  trackShipmentDelhivery: vi.fn(),
  trackShipmentShiprocket: vi.fn(),
  findShipmentByReference: vi.fn(),
  findShipmentByAwb: vi.fn(),
  /** When false the per-provider adapter mocks omit findShipmentByReference. */
  lookupSupported: true,
  outboxCreate: vi.fn(),
  outboxEnabled: false,
  // Top-level prisma shipment (used outside $transaction, e.g. cancel-shipment job)
  shipment: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    create: vi.fn(),
    deleteMany: vi.fn()
  },
  tx: {
    shipment: {
      findFirst: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn()
    },
    shipmentEvent: {
      create: vi.fn(),
      findMany: async () => []
    },
    productVariant: {
      findMany: vi.fn()
    },
    storeSettings: {
      findUnique: vi.fn()
    },
    order: {
      findUnique: vi.fn(),
      update: vi.fn()
    },
    orderStatusHistory: {
      create: vi.fn(),
      findFirst: vi.fn()
    },
    payment: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn()
    },
    inventory: {
      updateMany: vi.fn(),
      findUnique: vi.fn()
    },
    inventoryAdjustment: {
      findUnique: async () => null,
      create: vi.fn()
    },
    couponUsage: {
      findMany: vi.fn(),
      delete: vi.fn()
    }
  }
};

function MockWorker(_name: string, processor: (job: { name: string; data: unknown }) => Promise<void>) {
  state.processor = processor;
  return { on: (event: string, handler: (job: unknown, error: Error) => void) => { if (event === 'failed') failedHandler = handler; } };
}

function MockPrismaClient() {
  let lastOrderRead: unknown = null;
  return {
    order: {
      findUnique: async (args: unknown): Promise<unknown> => {
        lastOrderRead = (await state.tx.order.findUnique(args)) as unknown;
        return lastOrderRead;
      },
      // Used outside $transaction to retire a reference the courier holds as cancelled.
      update: state.orderUpdateTopLevel
    },
    storeSettings: {
      findUnique: state.tx.storeSettings.findUnique
    },
    productVariant: {
      findMany: state.tx.productVariant.findMany
    },
    // Top-level shipment methods used outside $transaction (cancel-shipment, poll jobs)
    shipment: {
      findFirst: state.shipment.findFirst,
      findMany: state.shipment.findMany,
      updateMany: state.shipment.updateMany,
      create: state.shipment.create,
      deleteMany: state.shipment.deleteMany
    },
    $transaction<T>(fn: (tx: typeof state.tx & { outboxMessage?: { create: typeof state.outboxCreate } }) => Promise<T>) {
      // The transactional outbox is only exposed when a test opts in; without it the
      // worker falls back to the direct notifications-queue add the older tests assert.
      const base = state.outboxEnabled ? { ...state.tx, outboxMessage: { create: state.outboxCreate } } : { ...state.tx };
      // The booking intent takes the order's row lock and then reads the order. These doubles hold
      // one unchanged order, so it reads back what the job read, and its shipment writes are
      // recorded on `state.shipment`. Storing the booking takes the lock too, but reads the shipment.
      // An order that did change: shipping.worker.lifecycle.test.ts.
      const tx = Object.assign(base, {
        $queryRaw: async () => {
          const findUnique = vi.fn(async () => {
            tx.shipment = { ...tx.shipment, updateMany: state.shipment.updateMany, create: state.shipment.create };
            return lastOrderRead;
          });
          tx.order = { ...tx.order, findUnique };
          return [];
        }
      });
      return fn(tx);
    }
  };
}

function mockCreateShippingProvider() {
  return {
    createShipment: state.createShipment,
    trackShipment: vi.fn(),
    cancelShipment: vi.fn(),
    checkServiceability: vi.fn(),
    calculateDeliveryRate: vi.fn()
  };
}

// Per-provider adapter factory — returns distinct mocks keyed by provider name so
// tests can assert that the correct provider's methods were called.
function mockCreateShippingAdapterForProvider(providerKey: 'delhivery' | 'shiprocket') {
  const lookup = state.lookupSupported ? { findShipmentByReference: state.findShipmentByReference } : {};
  const awbLookup = { findShipmentByAwb: state.findShipmentByAwb };
  if (providerKey === 'delhivery') {
    return {
      createShipment: state.createShipment,
      trackShipment: state.trackShipmentDelhivery,
      cancelShipment: state.cancelShipmentDelhivery,
      checkServiceability: vi.fn(),
      calculateDeliveryRate: vi.fn(),
      ...lookup,
      ...awbLookup
    };
  }
  return {
    createShipment: state.createShipment,
    trackShipment: state.trackShipmentShiprocket,
    cancelShipment: state.cancelShipmentShiprocket,
    checkServiceability: vi.fn(),
    calculateDeliveryRate: vi.fn(),
    ...lookup,
    ...awbLookup
  };
}

import { createShippingWorker } from './shipping.worker';
import { bookingContentKey } from '@common/shipping/booking-intent';
import { DEFAULT_SHIPPING_HSN_FALLBACK } from '@common/shipping/resolve-shipping-hsn';
import { featureFlags } from '../../src/config/feature-flags';

describe('shipping worker error and retry behavior', () => {
  let originalGstInvoicingFlag: boolean;
  const mockConnection = {} as Parameters<typeof createShippingWorker>[0];
  type NotificationsQueueArg = Parameters<typeof createShippingWorker>[1];
  type ShippingDeps = NonNullable<Parameters<typeof createShippingWorker>[2]>;
  type ShippingWorkerType = NonNullable<ShippingDeps['Worker']>;
  type ShippingPrismaType = NonNullable<ShippingDeps['PrismaClient']>;
  const mockNotificationsQueue = { add: state.notificationsAdd } as unknown as NotificationsQueueArg;
  const sendTechnicalFailureAlert = vi.fn().mockResolvedValue(undefined);

  const shippingDeps = {
    Worker: MockWorker as unknown as ShippingWorkerType,
    PrismaClient: MockPrismaClient as unknown as ShippingPrismaType,
    createShippingProvider: mockCreateShippingProvider,
    createShippingAdapterForProvider: mockCreateShippingAdapterForProvider,
    sendTechnicalFailureAlert
  };
  const boot = () =>
    createShippingWorker(mockConnection, mockNotificationsQueue, shippingDeps);

  beforeEach(() => {
    originalGstInvoicingFlag = featureFlags.gstInvoicing;
    featureFlags.gstInvoicing = true;
    failedHandler = undefined;
    sendTechnicalFailureAlert.mockReset();
    workerWarn.mockReset();
    workerError.mockReset();
    process.env.DELHIVERY_PICKUP_PINCODE = '500001';
    state.processor = undefined;
    state.createShipment.mockReset();
    state.cancelShipmentDelhivery.mockReset();
    state.cancelShipmentShiprocket.mockReset();
    state.trackShipmentDelhivery.mockReset();
    state.trackShipmentShiprocket.mockReset();
    // Asked again when a cancellation was not confirmed: the parcel is still on its way.
    state.trackShipmentDelhivery.mockResolvedValue({ status: 'In Transit', events: [], providerPayload: {} });
    state.trackShipmentShiprocket.mockResolvedValue({ status: 'In Transit', events: [], providerPayload: {} });
    state.shipment.findFirst.mockReset();
    state.shipment.findMany.mockReset();
    state.shipment.findMany.mockResolvedValue([]);
    state.shipment.updateMany.mockReset();
    state.shipment.create.mockReset();
    state.shipment.deleteMany.mockReset();
    state.shipment.deleteMany.mockResolvedValue({ count: 1 });
    state.tx.shipment.updateMany.mockReset();
    state.tx.shipment.updateMany.mockResolvedValue({ count: 1 });
    state.findShipmentByReference.mockReset();
    state.findShipmentByAwb.mockReset();
    state.lookupSupported = true;
    state.outboxCreate.mockReset();
    state.outboxEnabled = false;
    state.tx.shipment.findFirst.mockReset();
    state.tx.shipment.update.mockReset();
    state.tx.shipment.create.mockReset();
    state.tx.shipmentEvent.create.mockReset();
    state.tx.productVariant.findMany.mockReset();
    state.tx.storeSettings.findUnique.mockReset();
    state.tx.order.findUnique.mockReset();
    state.orderUpdateTopLevel.mockReset();
    state.orderUpdateTopLevel.mockResolvedValue(undefined);
    state.tx.order.update.mockReset();
    state.tx.orderStatusHistory.create.mockReset();
    state.tx.orderStatusHistory.findFirst.mockReset();
    state.tx.orderStatusHistory.findFirst.mockResolvedValue(null);
    state.tx.payment.findUnique.mockReset();
    state.tx.payment.update.mockReset();
    state.tx.payment.updateMany.mockReset();
    state.tx.payment.updateMany.mockResolvedValue({ count: 1 });
    // A stock restore now goes through the movement ledger, which needs three delegates:
    // the guarded updateMany (whose row count is the oversell guard), the read-back that
    // snapshots before/after, and the ledger insert. mockReset() clears the implementation,
    // so each has to be re-seeded or updateMany resolves undefined.
    state.tx.inventory.updateMany.mockReset();
    state.tx.inventory.updateMany.mockResolvedValue({ count: 1 });
    state.tx.inventory.findUnique.mockReset();
    state.tx.inventory.findUnique.mockResolvedValue({
      quantity: 10,
      lowStockThreshold: 5,
      lowStockAlerted: false
    });
    state.tx.inventoryAdjustment.create.mockReset();
    state.tx.couponUsage.findMany.mockReset();
    state.tx.couponUsage.findMany.mockResolvedValue([]);
    state.tx.couponUsage.delete.mockReset();
    state.notificationsAdd.mockReset();
    state.tx.storeSettings.findUnique.mockResolvedValue({
      pickupPincode: '500001',
      contactEmail: 'admin@example.com',
      gstin: '29ABCDE1234F1Z5'
    });
  });

  afterEach(() => {
    featureFlags.gstInvoicing = originalGstInvoicingFlag;
  });

  it('creates shipment and marks order shipped for create-shipment job', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_1',
      orderNumber: 'ORD-2026-00001',
      total: 1000,
      status: 'PROCESSING',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 2, productName: 'Test Product', sku: 'SKU-1', unitPrice: 500 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant_1', weight: 300, product: { attributes: { hsnCode: '1001' } } }
    ]);
    state.createShipment.mockResolvedValue({
      awbNumber: 'AWB123',
      trackingUrl: 'https://track.example/AWB123',
      providerPayload: { ok: true }
    });
    state.tx.shipment.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'create-shipment',
      data: { orderId: 'order_1' }
    });

    expect(state.createShipment).toHaveBeenCalledWith(
      expect.objectContaining({
        orderNumber: 'ORD-2026-00001',
        paymentMode: 'Prepaid',
        sellerGstTin: '29ABCDE1234F1Z5',
        hsnCode: '1001',
        items: [
          expect.objectContaining({
            name: 'Test Product',
            sku: 'SKU-1',
            hsnCode: '1001'
          })
        ]
      })
    );
    expect(state.tx.shipment.create).toHaveBeenCalledTimes(1);
    expect(state.tx.order.update).toHaveBeenCalledWith({
      where: { id: 'order_1' },
      // Booking success also clears any failure recorded by an earlier attempt, so the
      // admin order page stops showing a stale courier error beside a live shipment.
      data: { status: 'SHIPPED', shipmentBookingError: null, shipmentBookingFailedAt: null }
    });
    // The booked weight must be the FULL sealed-parcel weight: items (2×300g) PLUS
    // the packaging (carton/tape/void-fill) weight. Booking items-only weight (600g
    // exactly) under-declares and gets re-billed a higher slab at the courier hub.
    const bookedInput = state.createShipment.mock.calls[0]?.[0] as { totalWeightGrams: number };
    expect(bookedInput.totalWeightGrams).toBeGreaterThan(600);
  });


  it('never books a courier for an order placed without delivery', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_nd',
      orderNumber: 'ORD-ND',
      status: 'CONFIRMED',
      deliveryEnabled: false,
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: []
    });
    await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_nd' } });
    expect(state.createShipment).not.toHaveBeenCalled();
    expect(state.shipment.create).not.toHaveBeenCalled();
    expect(state.tx.shipment.create).not.toHaveBeenCalled();
  });

  // The worker has no live switch to look at (this fake client would throw if it tried), so
  // turning delivery off cannot strand an order that was placed while it was on.
  it('ships, delivers and captures COD for an order placed with delivery', async () => {
    boot();
    const order = {
      id: 'order_old',
      orderNumber: 'ORD-OLD',
      total: 50000,
      status: 'CONFIRMED',
      paymentMode: 'COD',
      deliveryEnabled: true,
      shippingAddress: {
        fullName: 'COD Buyer',
        phone: '8888888888',
        line1: 'COD Street',
        city: 'Chennai',
        state: 'Tamil Nadu',
        pincode: '600001'
      },
      payment: { status: 'CREATED', capturedAt: null },
      user: { email: 'cod@example.com', phone: null },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'Test Product', sku: 'SKU-1', unitPrice: 50000 }]
    };
    state.tx.order.findUnique.mockResolvedValue(order);
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant_1', weight: 400, product: { attributes: { hsnCode: '6109' } } }
    ]);
    state.createShipment.mockResolvedValue({ awbNumber: 'AWB-OLD', trackingUrl: null, providerPayload: {} });
    await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_old' } });
    expect(state.createShipment).toHaveBeenCalledTimes(1);

    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_old',
      awbNumber: 'AWB-OLD',
      status: 'OUT_FOR_DELIVERY',
      order: { ...order, status: 'OUT_FOR_DELIVERY' }
    });
    await state.processor?.({
      name: 'update-shipment-status',
      data: { awb: 'AWB-OLD', status: 'Delivered', description: '', location: null, occurredAt: new Date().toISOString() }
    });
    expect(state.tx.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ orderId: 'order_old' }),
        data: expect.objectContaining({ status: 'CAPTURED' })
      })
    );
  });

  it('a stray courier event never moves an order placed without delivery', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'PENDING',
      awbNumber: 'AWB1',
      order: { id: 'order_nd', status: 'CONFIRMED', deliveryEnabled: false, user: null, payment: null, items: [], statusHistory: [] }
    });
    await state.processor?.({
      name: 'update-shipment-status',
      data: { awb: 'AWB1', status: 'Delivered', description: '', location: null, occurredAt: new Date().toISOString() }
    });
    expect(state.tx.shipment.update).not.toHaveBeenCalled();
    expect(state.tx.order.update).not.toHaveBeenCalled();
    expect(state.notificationsAdd).not.toHaveBeenCalled();
  });

  // Regression: an order manually advanced to SHIPPED from the admin status UI never had
  // an AWB booked. The worker used to return early for anything SHIPPED, so the AWB could
  // never be obtained and the label never printed. Booking must still run in that state.
  it('books an AWB for an order marked SHIPPED by hand with no AWB', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_recover',
      orderNumber: 'ORD-2026-00009',
      total: 1000,
      status: 'SHIPPED',
      selectedShippingProvider: 'SHIPROCKET',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'Test Product', sku: 'SKU-1', unitPrice: 500 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant_1', weight: 300, product: { attributes: { hsnCode: '1001' } } }
    ]);
    state.createShipment.mockResolvedValue({
      awbNumber: 'AWB-RECOVERED',
      trackingUrl: 'https://track.example/AWB-RECOVERED',
      shiprocketShipmentId: 'SR-1',
      providerPayload: { ok: true }
    });

    await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_recover' } });

    expect(state.createShipment).toHaveBeenCalledTimes(1);
  });

  it('does not rebook an order that is SHIPPED and already has an AWB', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_booked',
      orderNumber: 'ORD-2026-00010',
      total: 1000,
      status: 'SHIPPED',
      selectedShippingProvider: 'SHIPROCKET',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: { awbNumber: 'AWB-EXISTING', status: 'BOOKED' },
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'P', sku: 'S', unitPrice: 500 }]
    });

    await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_booked' } });

    expect(state.createShipment).not.toHaveBeenCalled();
  });

  // The merchant's only window into an async booking failure is the order page, so the
  // reason must be persisted rather than living solely in worker logs and an ops email.
  it('records the courier rejection on the order when booking fails', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_fail',
      orderNumber: 'ORD-2026-00011',
      total: 1000,
      status: 'PROCESSING',
      selectedShippingProvider: 'SHIPROCKET',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'P', sku: 'S', unitPrice: 500 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant_1', weight: 300, product: { attributes: { hsnCode: '1001' } } }
    ]);
    state.createShipment.mockRejectedValue(
      new Error('Shiprocket AWB assignment failed: Insufficient wallet balance')
    );

    await expect(
      state.processor?.({ name: 'create-shipment', data: { orderId: 'order_fail' } })
    ).rejects.toThrow(/Insufficient wallet balance/);

    expect(state.tx.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order_fail' },
        data: expect.objectContaining({
          shipmentBookingError: expect.stringContaining('Insufficient wallet balance')
        })
      })
    );
  });


  // A courier will not reuse a reference it holds as cancelled — Shiprocket answers a
  // re-book with "order is in cancelled state" — so retrying the same reference failed
  // forever. The reference must be retired so the next attempt books a fresh one.
  it('retires the client reference when the courier reports it cancelled', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_dead_ref',
      orderNumber: 'ORD-2026-00012',
      total: 1000,
      status: 'PROCESSING',
      selectedShippingProvider: 'SHIPROCKET',
      shipmentBookingAttempt: 0,
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'P', sku: 'S', unitPrice: 500 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant_1', weight: 300, product: { attributes: { hsnCode: '1001' } } }
    ]);
    state.createShipment.mockRejectedValue(
      new Error('Shiprocket rejected the request (HTTP 500): order is in cancelled state.')
    );

    await expect(
      state.processor?.({ name: 'create-shipment', data: { orderId: 'order_dead_ref' } })
    ).rejects.toThrow(/cancelled state/);

    expect(state.orderUpdateTopLevel).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order_dead_ref' },
        data: expect.objectContaining({ shipmentBookingAttempt: { increment: 1 } })
      })
    );
  });

  it('books under the retired-reference suffix once an attempt has been burned', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_retry_ref',
      orderNumber: 'ORD-2026-00013',
      total: 1000,
      status: 'PROCESSING',
      selectedShippingProvider: 'SHIPROCKET',
      shipmentBookingAttempt: 1,
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'P', sku: 'S', unitPrice: 500 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant_1', weight: 300, product: { attributes: { hsnCode: '1001' } } }
    ]);
    state.createShipment.mockResolvedValue({
      awbNumber: 'AWB-FRESH',
      trackingUrl: 'https://track.example/AWB-FRESH',
      providerPayload: { ok: true }
    });

    await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_retry_ref' } });

    expect(state.createShipment).toHaveBeenCalledWith(
      expect.objectContaining({ orderNumber: 'ORD-2026-00013-R2' })
    );
  });


  // The courier cancelled a booking we had made (in the courier's own dashboard, or by
  // the courier). The AWB on it is dead but the order is still live and paid, so an
  // admin re-ship has to book again. The worker used to return early on any existing AWB.
  it('still does not re-book a live BOOKED shipment', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_live',
      orderNumber: 'ORD-2026-00015',
      total: 1000,
      status: 'SHIPPED',
      selectedShippingProvider: 'SHIPROCKET',
      shipmentBookingAttempt: 0,
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: { id: 'shp_live', awbNumber: 'AWB-LIVE', status: 'BOOKED', provider: 'SHIPROCKET' },
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'P', sku: 'S', unitPrice: 500 }]
    });

    await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_live', rebook: true } });

    expect(state.createShipment).not.toHaveBeenCalled();
  });

  it('uses default shipping HSN when product attributes omit hsnCode and GST invoicing is disabled', async () => {
    featureFlags.gstInvoicing = false;
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_no_hsn',
      orderNumber: 'ORD-2026-00003',
      total: 1000,
      status: 'PROCESSING',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'test-product', sku: 'TEST-SKU', unitPrice: 1000 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant_1', weight: 300, hsnCode: null, product: { attributes: {} } }
    ]);
    state.createShipment.mockResolvedValue({
      awbNumber: 'AWB456',
      trackingUrl: 'https://track.example/AWB456',
      providerPayload: { ok: true }
    });
    state.tx.shipment.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'create-shipment',
      data: { orderId: 'order_no_hsn' }
    });

    expect(state.createShipment).toHaveBeenCalledWith(
      expect.objectContaining({
        hsnCode: DEFAULT_SHIPPING_HSN_FALLBACK,
        items: [
          expect.objectContaining({
            name: 'test-product',
            hsnCode: DEFAULT_SHIPPING_HSN_FALLBACK
          })
        ]
      })
    );
  });

  it('throws when shipping phone is not a valid 10-digit Indian number', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_bad_phone',
      orderNumber: 'ORD-2026-00006',
      total: 1000,
      status: 'PROCESSING',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '12345',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'test-product', sku: 'TEST-SKU', unitPrice: 1000, totalPrice: 1000 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant_1', weight: 300, hsnCode: '1001', product: { attributes: {} } }
    ]);

    await expect(
      state.processor?.({
        name: 'create-shipment',
        data: { orderId: 'order_bad_phone' }
      })
    ).rejects.toThrow('Order ORD-2026-00006: The phone number of the delivery address is not a valid');
    expect(state.createShipment).not.toHaveBeenCalled();
  });

  it('books the shipment with the default fallback HSN when products omit explicit codes (HSN optional)', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_no_hsn_gst',
      orderNumber: 'ORD-2026-00005',
      total: 1000,
      status: 'PROCESSING',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'test-product', sku: 'TEST-SKU', unitPrice: 1000 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant_1', weight: 300, hsnCode: null, product: { attributes: {} } }
    ]);
    state.createShipment.mockResolvedValue({
      awbNumber: 'AWB2106',
      trackingUrl: 'https://track.example/AWB2106',
      providerPayload: { ok: true }
    });
    state.tx.shipment.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    // A missing product HSN must never block courier booking — the carrier payload
    // falls back to DEFAULT_SHIPPING_HSN (generic food preparation, 2106).
    await state.processor?.({
      name: 'create-shipment',
      data: { orderId: 'order_no_hsn_gst' }
    });

    expect(state.createShipment).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [expect.objectContaining({ hsnCode: '2106' })]
      })
    );
  });

  it('prefers variant hsnCode over product attributes when building shipment items', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_variant_hsn',
      orderNumber: 'ORD-2026-00004',
      total: 1000,
      status: 'PROCESSING',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'Spice Mix', sku: 'SPICE-1', unitPrice: 1000 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      {
        id: 'variant_1',
        weight: 300,
        hsnCode: '3304',
        product: { attributes: { hsnCode: '1001' } }
      }
    ]);
    state.createShipment.mockResolvedValue({
      awbNumber: 'AWB3304',
      trackingUrl: 'https://track.example/AWB3304',
      providerPayload: { ok: true }
    });
    state.tx.shipment.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'create-shipment',
      data: { orderId: 'order_variant_hsn' }
    });

    expect(state.createShipment).toHaveBeenCalledWith(
      expect.objectContaining({
        hsnCode: '3304',
        items: [expect.objectContaining({ hsnCode: '3304' })]
      })
    );
  });

  it('throws when creating shipment before payment capture', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_2',
      orderNumber: 'ORD-2026-00002',
      total: 1000,
      status: 'PROCESSING',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CREATED' },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'Test Product', sku: 'SKU-1', unitPrice: 500 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant_1', weight: 300, product: { attributes: { hsnCode: '1001' } } }
    ]);

    await expect(
      state.processor?.({
        name: 'create-shipment',
        data: { orderId: 'order_2' }
      })
    ).rejects.toThrow('Shipment booking requires captured payment for prepaid orders');
    expect(state.createShipment).not.toHaveBeenCalled();
  });

  it('creates COD shipment without requiring CAPTURED payment', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_cod',
      orderNumber: 'ORD-2026-00099',
      total: 50000,
      status: 'PROCESSING',
      paymentMode: 'COD',
      shippingAddress: {
        fullName: 'COD Buyer',
        phone: '8888888888',
        line1: 'COD Street',
        city: 'Chennai',
        state: 'Tamil Nadu',
        pincode: '600001'
      },
      payment: { status: 'CREATED' },
      shipment: null,
      items: [{ variantId: 'variant_1', quantity: 1, productName: 'Test Product', sku: 'SKU-1', unitPrice: 500 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant_1', weight: 400, product: { attributes: { hsnCode: '6109' } } }
    ]);
    state.createShipment.mockResolvedValue({
      awbNumber: 'AWB-COD-123',
      trackingUrl: 'https://track.example/AWB-COD-123',
      providerPayload: { ok: true }
    });
    state.tx.shipment.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'create-shipment',
      data: { orderId: 'order_cod' }
    });

    expect(state.createShipment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentMode: 'COD'
      })
    );
    expect(state.tx.shipment.create).toHaveBeenCalledTimes(1);
  });

  it('ignores create-shipment when order is missing', async () => {
    boot();
    state.tx.order.findUnique.mockResolvedValue(null);

    await state.processor?.({
      name: 'create-shipment',
      data: { orderId: 'missing-order' }
    });

    expect(state.createShipment).not.toHaveBeenCalled();
    expect(state.tx.shipment.create).not.toHaveBeenCalled();
    expect(state.tx.order.update).not.toHaveBeenCalled();
  });

  it('returns without changes when shipment is missing', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue(null);

    await state.processor?.({
      name: 'update-shipment-status',
      data: {
        awb: 'awb_1',
        status: 'In Transit',
        description: 'moving',
        location: 'Hub',
        occurredAt: new Date().toISOString(),
        payload: '{}'
      }
    });

    expect(state.tx.shipment.update).not.toHaveBeenCalled();
    expect(state.tx.shipmentEvent.create).not.toHaveBeenCalled();
  });

  it('resolves shipment by shiprocketShipmentId when awb is absent', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_sr',
      awbNumber: 'AWB-SR-001',
      trackingUrl: 'https://track.example/AWB-SR-001',
      order: {
        id: 'order_sr',
        status: 'SHIPPED',
        user: {
          email: 'customer@example.com',
          phone: '9999999999'
        }
      }
    });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.shipmentEvent.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'update-shipment-status',
      data: {
        awb: '',
        shiprocketShipmentId: '67890',
        status: 'IN TRANSIT',
        description: 'Moving',
        location: 'Hub',
        occurredAt: new Date().toISOString(),
        payload: '{}'
      }
    });

    expect(state.tx.shipment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [{ shiprocketShipmentId: '67890' }]
        }
      })
    );
    expect(state.tx.shipmentEvent.create).toHaveBeenCalled();
  });

  it('throws when shipment update fails so BullMQ can retry', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'BOOKED',
      awbNumber: 'awb_1',
      events: [],
      order: {
        id: 'order_1',
        status: 'SHIPPED',
        user: {
          email: 'test@example.com',
          phone: '9999999999'
        }
      }
    });
    state.tx.shipment.updateMany.mockRejectedValue(new Error('temporary shipping db error'));

    await expect(
      state.processor?.({
        name: 'update-shipment-status',
        data: {
          awb: 'awb_1',
          status: 'In Transit',
          description: 'moving',
          location: 'Hub',
          occurredAt: new Date().toISOString(),
          payload: '{}'
        }
      })
    ).rejects.toThrow('temporary shipping db error');
  });

  it('updates shipment and order timeline for out-for-delivery webhook', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'BOOKED',
      awbNumber: 'awb_1',
      events: [],
      order: {
        id: 'order_1',
        status: 'SHIPPED',
        user: {
          email: 'customer@example.com',
          phone: '9999999999'
        }
      }
    });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.shipmentEvent.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'update-shipment-status',
      data: {
        awb: 'awb_1',
        status: 'Out For Delivery',
        description: 'on route',
        location: 'Last mile hub',
        occurredAt: '2026-04-26T13:00:00.000Z',
        payload: '{"awb":"awb_1"}'
      }
    });

    expect(state.tx.shipment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'shipment_1', status: 'BOOKED', awbNumber: 'awb_1' },
        data: expect.objectContaining({
          status: 'OUT_FOR_DELIVERY'
        })
      })
    );
    expect(state.tx.shipmentEvent.create).toHaveBeenCalledTimes(1);
    expect(state.tx.order.update).toHaveBeenCalledWith({
      where: { id: 'order_1' },
      data: { status: 'OUT_FOR_DELIVERY' }
    });
    expect(state.tx.orderStatusHistory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          orderId: 'order_1',
          fromStatus: 'SHIPPED',
          toStatus: 'OUT_FOR_DELIVERY'
        })
      })
    );
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-primary',
      expect.objectContaining({
        email: 'customer@example.com',
        phone: '9999999999',
        template: 'OutForDelivery'
      }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^shipping-primary-order_1-.+-out-for-delivery$/)
      })
    );
  });

  it('accepts legacy shipment-webhook job name for backward compatibility', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'BOOKED',
      awbNumber: 'awb_1',
      events: [],
      order: {
        id: 'order_1',
        status: 'SHIPPED',
        user: {
          email: 'customer@example.com',
          phone: '9999999999'
        }
      }
    });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.shipmentEvent.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'shipment-webhook',
      data: {
        awb: 'awb_legacy',
        status: 'In Transit',
        description: 'legacy payload',
        location: 'Hub',
        occurredAt: '2026-04-26T13:00:00.000Z',
        payload: '{"awb":"awb_legacy"}'
      }
    });

    expect(state.tx.shipment.updateMany).toHaveBeenCalledTimes(1);
    expect(state.tx.shipmentEvent.create).toHaveBeenCalledTimes(1);
  });

  it('does not coerce unknown shipment statuses to in_transit', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'BOOKED',
      awbNumber: 'awb_1',
      events: [],
      order: {
        id: 'order_1',
        status: 'SHIPPED',
        user: {
          email: 'customer@example.com',
          phone: '9999999999'
        }
      }
    });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.shipmentEvent.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'update-shipment-status',
      data: {
        awb: 'awb_legacy',
        status: 'UNKNOWN_VENDOR_STATE',
        description: 'legacy payload',
        location: 'Hub',
        occurredAt: '2026-04-26T13:00:00.000Z',
        payload: '{"awb":"awb_legacy"}'
      }
    });

    // The event is kept for the timeline; the shipment itself is not touched.
    expect(state.tx.shipmentEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ shipmentId: 'shipment_1', status: 'UNKNOWN_VENDOR_STATE' })
    });
    expect(state.tx.shipment.updateMany).not.toHaveBeenCalled();
    expect(state.tx.order.update).not.toHaveBeenCalled();
    expect(state.notificationsAdd).not.toHaveBeenCalled();
  });

  it('enqueues delivered primary notification', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'BOOKED',
      awbNumber: 'awb_1',
      events: [],
      order: {
        id: 'order_1',
        status: 'OUT_FOR_DELIVERY',
        user: {
          email: 'customer@example.com',
          phone: '9999999999'
        }
      }
    });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.shipmentEvent.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'update-shipment-status',
      data: {
        awb: 'awb_1',
        status: 'Delivered',
        description: 'delivered',
        location: 'Customer doorstep',
        occurredAt: '2026-04-26T13:00:00.000Z',
        payload: '{"awb":"awb_1"}'
      }
    });

    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-primary',
      expect.objectContaining({
        email: 'customer@example.com',
        phone: '9999999999',
        template: 'OrderDelivered'
      }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^shipping-primary-order_1-.+-delivered$/)
      })
    );
  });

  it('enqueues failed-delivery primary notification', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'BOOKED',
      awbNumber: 'awb_1',
      events: [],
      order: {
        id: 'order_1',
        status: 'OUT_FOR_DELIVERY',
        user: {
          email: 'customer@example.com',
          phone: '9999999999'
        }
      }
    });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.shipmentEvent.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'update-shipment-status',
      data: {
        awb: 'awb_1',
        status: 'FAILED_DELIVERY',
        description: 'delivery attempt failed',
        location: 'Customer address',
        occurredAt: '2026-04-26T13:00:00.000Z',
        payload: '{"awb":"awb_1"}'
      }
    });

    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-primary',
      expect.objectContaining({
        email: 'customer@example.com',
        phone: '9999999999',
        template: 'FailedDelivery'
      }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^shipping-primary-order_1-.+-failed-delivery$/)
      })
    );
  });

  it('auto-captures COD payment when DELIVERED webhook fires', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'BOOKED',
      awbNumber: 'awb_1',
      events: [],
      order: {
        id: 'order_1',
        status: 'OUT_FOR_DELIVERY',
        paymentMode: 'COD',
        payment: { status: 'CREATED', capturedAt: null },
        user: {
          email: 'cod-customer@example.com',
          phone: '7777777777'
        }
      }
    });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.shipmentEvent.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);
    state.tx.payment.update.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'update-shipment-status',
      data: {
        awb: 'awb_cod_1',
        status: 'Delivered',
        description: 'Delivered to customer',
        location: 'Customer doorstep',
        occurredAt: '2026-04-26T15:00:00.000Z',
        payload: '{"awb":"awb_cod_1"}'
      }
    });

    expect(state.tx.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ orderId: 'order_1' }),
        data: expect.objectContaining({ status: 'CAPTURED' })
      })
    );
    expect(state.tx.orderStatusHistory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          triggeredBy: 'SHIPPING_WEBHOOK',
          note: expect.stringContaining('COD payment marked as collected')
        })
      })
    );
  });

  it('skips COD auto-capture if payment already CAPTURED', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'BOOKED',
      awbNumber: 'awb_1',
      events: [],
      order: {
        id: 'order_1',
        status: 'OUT_FOR_DELIVERY',
        paymentMode: 'COD',
        payment: { status: 'CAPTURED', capturedAt: new Date() },
        user: { email: null, phone: null }
      }
    });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.shipmentEvent.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'update-shipment-status',
      data: {
        awb: 'awb_cod_2',
        status: 'Delivered',
        description: 'Already captured',
        location: null,
        occurredAt: '2026-04-26T16:00:00.000Z',
        payload: '{"awb":"awb_cod_2"}'
      }
    });

    expect(state.tx.payment.updateMany).not.toHaveBeenCalled();
  });

  it('does not auto-capture payment for PREPAID DELIVERED orders', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'BOOKED',
      awbNumber: 'awb_1',
      events: [],
      order: {
        id: 'order_1',
        status: 'OUT_FOR_DELIVERY',
        paymentMode: 'PREPAID',
        payment: { status: 'CAPTURED', capturedAt: new Date() },
        user: { email: null, phone: null }
      }
    });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.shipmentEvent.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'update-shipment-status',
      data: {
        awb: 'awb_prepaid_1',
        status: 'Delivered',
        description: 'Delivered',
        location: null,
        occurredAt: '2026-04-26T17:00:00.000Z',
        payload: '{"awb":"awb_prepaid_1"}'
      }
    });

    expect(state.tx.payment.updateMany).not.toHaveBeenCalled();
  });

  it('tells the merchant, not the customer, that a parcel is being returned', async () => {
    boot();
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'BOOKED',
      awbNumber: 'awb_1',
      events: [],
      order: {
        id: 'order_1',
        status: 'OUT_FOR_DELIVERY',
        statusHistory: [],
        user: {
          email: 'customer@example.com',
          phone: '9999999999'
        }
      }
    });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.shipmentEvent.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);
    state.tx.storeSettings.findUnique.mockResolvedValue({
      contactEmail: 'admin@example.com'
    });

    await state.processor?.({
      name: 'update-shipment-status',
      data: {
        awb: 'awb_1',
        status: 'RTO_INITIATED',
        description: 'return to origin started',
        location: 'Hub',
        occurredAt: '2026-04-26T13:00:00.000Z',
        payload: '{"awb":"awb_1"}'
      }
    });

    // It used to send the customer-facing "your order was cancelled" email to the merchant.
    expect(state.notificationsAdd).toHaveBeenCalledTimes(1);
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-email',
      expect.objectContaining({ to: 'admin@example.com', template: 'AdminShipmentReview' }),
      expect.objectContaining({ jobId: 'shipping-merchant-review-order_1-awb_1-RETURN_STARTED' })
    );
  });

  it('fires the delivered notification from the background poll when a webhook was missed', async () => {
    boot();
    // Poll finds an active shipment; the provider now reports DELIVERED (the webhook
    // never arrived). The order must advance AND the delivered notification must fire —
    // the exact "everything worked but the delivered notification was never sent" bug.
    state.shipment.findMany.mockResolvedValue([
      {
        id: 'shipment_1',
        awbNumber: 'awb_poll',
        status: 'IN_TRANSIT',
        provider: 'DELHIVERY',
        estimatedDelivery: null,
        trackingUrl: null,
        order: {
          id: 'order_1',
          orderNumber: 'ORD-POLL-1',
          status: 'SHIPPED',
          paymentMode: 'PREPAID',
          user: { email: 'customer@example.com', phone: '9999999999' },
          payment: { status: 'CAPTURED', providerPaymentId: 'pay_1', amount: 100000 },
          items: [],
          statusHistory: []
        }
      }
    ]);
    state.trackShipmentDelhivery.mockResolvedValue({ status: 'Delivered', events: [] });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({ name: 'poll-shipment-statuses', data: {} });

    expect(state.tx.order.update).toHaveBeenCalledWith({
      where: { id: 'order_1' },
      data: { status: 'DELIVERED' }
    });
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-primary',
      expect.objectContaining({
        email: 'customer@example.com',
        phone: '9999999999',
        template: 'OrderDelivered'
      }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^shipping-primary-order_1-.+-delivered$/)
      })
    );
  });

  it('stops asking a courier that fails three times in a row, and still asks the other one', async () => {
    boot();
    const parcel = (provider: string, n: number) => ({
      id: `${provider}-${n}`,
      provider,
      status: 'IN_TRANSIT',
      awbNumber: `${provider}-AWB-${n}`,
      order: { id: `order-${provider}-${n}`, status: 'SHIPPED', user: null, payment: null, items: [], statusHistory: [] }
    });
    state.shipment.findMany.mockResolvedValue([
      ...Array.from({ length: 10 }, (_, n) => parcel('DELHIVERY', n)),
      parcel('SHIPROCKET', 1),
      parcel('SHIPROCKET', 2)
    ]);
    state.shipment.updateMany.mockResolvedValue({ count: 1 });
    state.trackShipmentDelhivery.mockRejectedValue(new Error('did not respond within 12s'));
    state.trackShipmentShiprocket.mockResolvedValue({ status: 'In Transit', events: [], providerPayload: {} });

    await state.processor?.({ name: 'poll-shipment-statuses', data: {} });

    expect(state.trackShipmentDelhivery).toHaveBeenCalledTimes(3);
    expect(state.trackShipmentShiprocket).toHaveBeenCalledTimes(2);
    expect(workerWarn).toHaveBeenCalledExactlyOnceWith(
      { provider: 'DELHIVERY', error: 'did not respond within 12s' },
      expect.stringContaining('courier')
    );
    // Last write of the run: the failing parcels go behind the skipped ones, so the next run
    // starts with parcels this one did not ask about.
    expect(state.shipment.updateMany).toHaveBeenLastCalledWith({
      where: { id: { in: ['DELHIVERY-0', 'DELHIVERY-1', 'DELHIVERY-2'] } },
      data: { updatedAt: expect.any(Date) }
    });
  });

  it.each([
    ['a courier status', 'IN_TRANSIT'],
    ['the delivery of a parcel already stored as delivered', 'DELIVERED']
  ])('logs which order it was when %s could not be stored, and goes on with the next', async (_label, status) => {
    boot();
    state.shipment.findMany.mockResolvedValue(
      ['a', 'b'].map((id) => ({
        id,
        provider: 'DELHIVERY',
        status,
        awbNumber: `AWB-${id}`,
        order: { id: `order-${id}`, status: 'SHIPPED', user: null, payment: null, items: [], statusHistory: [] }
      }))
    );
    state.trackShipmentDelhivery.mockResolvedValue({ status: 'Delivered', events: [], providerPayload: {} });
    state.tx.order.update.mockRejectedValue(new Error('deadlock detected'));

    await state.processor?.({ name: 'poll-shipment-statuses', data: {} });

    expect(workerError.mock.calls.map(([fields]) => fields as unknown)).toEqual(
      ['a', 'b'].map((id) => ({
        err: expect.objectContaining({ message: 'deadlock detected' }),
        orderId: `order-${id}`,
        awb: `AWB-${id}`
      }))
    );
  });

  it('keeps asking a courier that only fails now and then', async () => {
    boot();
    state.shipment.findMany.mockResolvedValue(
      Array.from({ length: 6 }, (_, n) => ({
        id: `s${n}`,
        provider: 'DELHIVERY',
        status: 'IN_TRANSIT',
        awbNumber: `AWB-${n}`,
        order: { id: `o${n}`, status: 'SHIPPED', user: null, payment: null, items: [], statusHistory: [] }
      }))
    );
    let call = 0;
    state.trackShipmentDelhivery.mockImplementation(async () => {
      if (++call % 3 !== 0) throw new Error('hiccup');
      return { status: 'In Transit', events: [], providerPayload: {} };
    });

    await state.processor?.({ name: 'poll-shipment-statuses', data: {} });

    expect(state.trackShipmentDelhivery).toHaveBeenCalledTimes(6);
    expect(workerWarn).not.toHaveBeenCalled();
  });

  it('runs cancellation side-effects when a courier reports the shipment CANCELLED', async () => {
    boot();
    // Courier-dashboard cancellation surfaced via webhook: order flips to CANCELLED,
    // inventory is restored, coupon usage released, and the customer is notified.
    state.tx.shipment.findFirst.mockResolvedValue({
      id: 'shipment_1',
      status: 'IN_TRANSIT',
      estimatedDelivery: null,
      trackingUrl: null,
      order: {
        id: 'order_1',
        orderNumber: 'ORD-CANCEL-1',
        status: 'SHIPPED',
        paymentMode: 'COD',
        user: { email: 'customer@example.com', phone: '9999999999' },
        payment: { status: 'PENDING', providerPaymentId: null, amount: 0 },
        items: [{ variantId: 'variant_1', quantity: 2 }],
        statusHistory: [{ triggeredBy: 'COD_ORDER_CREATED' }]
      }
    });
    state.tx.shipment.update.mockResolvedValue(undefined);
    state.tx.shipmentEvent.create.mockResolvedValue(undefined);
    state.tx.order.update.mockResolvedValue(undefined);
    state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

    await state.processor?.({
      name: 'update-shipment-status',
      data: {
        awb: 'awb_cancel',
        status: 'Canceled',
        description: 'Cancelled from courier dashboard',
        location: 'Origin',
        occurredAt: '2026-04-26T13:00:00.000Z',
        payload: '{"awb":"awb_cancel"}'
      }
    });

    expect(state.tx.order.update).toHaveBeenCalledWith({
      where: { id: 'order_1' },
      data: { status: 'CANCELLED' }
    });
    // Inventory restored + coupon usage released (side-effects mirror admin cancel).
    expect(state.tx.inventory.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { variantId: 'variant_1' } })
    );
    expect(state.tx.couponUsage.findMany).toHaveBeenCalled();
    expect(state.notificationsAdd).toHaveBeenCalledWith(
      'send-primary',
      expect.objectContaining({
        email: 'customer@example.com',
        phone: '9999999999',
        template: 'OrderCancelled'
      }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^shipping-primary-order_1-.+-cancelled-webhook$/)
      })
    );
  });

  it('leaves the mail about a lost job to the handler that covers every queue', () => {
    boot();
    expect(failedHandler).toBeUndefined();
  });

  // ── Dual-shipping provider routing ──────────────────────────────────────────

  it('cancel-shipment routes to Delhivery adapter when shipment.provider is DELHIVERY', async () => {
    boot();
    state.shipment.findFirst.mockResolvedValue({
      provider: 'DELHIVERY',
      status: 'BOOKED',
      awbNumber: 'DEL-AWB-001'
    });
    state.shipment.updateMany.mockResolvedValue({ count: 1 });
    state.cancelShipmentDelhivery.mockResolvedValue({ cancelled: true, providerPayload: {} });

    await state.processor?.({
      name: 'cancel-shipment',
      data: { orderId: 'order_del', awbNumber: 'DEL-AWB-001' }
    });

    expect(state.cancelShipmentDelhivery).toHaveBeenCalledWith('DEL-AWB-001');
    expect(state.cancelShipmentShiprocket).not.toHaveBeenCalled();
    expect(state.shipment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ orderId: 'order_del', awbNumber: 'DEL-AWB-001' }),
        data: { status: 'CANCELLED' }
      })
    );
  });

  it('cancel-shipment routes to Shiprocket adapter and cancels by Shiprocket ORDER id', async () => {
    // Shiprocket /orders/cancel keys off the order id (stored on the Order), not
    // the AWB or shipment id — otherwise the cancel never reflects in their dashboard.
    boot();
    state.shipment.findFirst.mockResolvedValue({
      provider: 'SHIPROCKET',
      shiprocketShipmentId: '67890',
      awbNumber: 'SR-AWB-002',
      order: { shiprocketOrderId: '123456' }
    });
    state.shipment.updateMany.mockResolvedValue({ count: 1 });
    state.cancelShipmentShiprocket.mockResolvedValue({ cancelled: true, providerPayload: {} });

    await state.processor?.({
      name: 'cancel-shipment',
      data: { orderId: 'order_sr', awbNumber: 'SR-AWB-002' }
    });

    expect(state.cancelShipmentShiprocket).toHaveBeenCalledWith('123456');
    expect(state.cancelShipmentDelhivery).not.toHaveBeenCalled();
  });

  describe('cancel-shipment without a stored Shiprocket order id', () => {
    const primeShipment = () =>
      state.shipment.findFirst.mockResolvedValue({
        provider: 'SHIPROCKET',
        status: 'BOOKED',
        shiprocketShipmentId: '67890',
        awbNumber: 'SR-AWB-002',
        order: { shiprocketOrderId: null }
      });
    const cancel = () =>
      state.processor?.({ name: 'cancel-shipment', data: { orderId: 'order_sr', awbNumber: 'SR-AWB-002' } });

    it('looks the order id up from the AWB instead of sending a shipment id', async () => {
      boot();
      primeShipment();
      state.findShipmentByAwb.mockResolvedValue({ state: 'found', shiprocketOrderId: '123456', providerPayload: {} });
      state.cancelShipmentShiprocket.mockResolvedValue({ cancelled: true, providerPayload: {} });
      state.shipment.updateMany.mockResolvedValue({ count: 1 });

      await cancel();

      expect(state.cancelShipmentShiprocket).toHaveBeenCalledExactlyOnceWith('123456');
      expect(state.shipment.updateMany).toHaveBeenCalledTimes(1);
    });

    it('fails, and leaves the shipment as it is, when the order id cannot be found', async () => {
      boot();
      primeShipment();
      state.findShipmentByAwb.mockResolvedValue({ state: 'not_found', providerPayload: {} });

      await expect(cancel()).rejects.toThrow('Cancel it in the Shiprocket dashboard');

      expect(state.cancelShipmentShiprocket).not.toHaveBeenCalled();
      expect(state.shipment.updateMany).not.toHaveBeenCalled();
    });
  });

  it('cancel-shipment does not mark the shipment CANCELLED when the courier did not confirm', async () => {
    boot();
    state.shipment.findFirst.mockResolvedValue({ provider: 'DELHIVERY', status: 'BOOKED', awbNumber: 'DEL-1' });
    state.cancelShipmentDelhivery.mockResolvedValue({ cancelled: false, providerPayload: {} });

    await expect(
      state.processor?.({ name: 'cancel-shipment', data: { orderId: 'order_del', awbNumber: 'DEL-1' } })
    ).rejects.toThrow('did not confirm the cancellation');
    expect(state.shipment.updateMany).not.toHaveBeenCalled();
  });

  it('cancel-shipment is a no-op once the shipment is already cancelled', async () => {
    boot();
    state.shipment.findFirst.mockResolvedValue({ provider: 'DELHIVERY', status: 'CANCELLED', awbNumber: 'DEL-1' });

    await state.processor?.({ name: 'cancel-shipment', data: { orderId: 'order_del', awbNumber: 'DEL-1' } });

    expect(state.cancelShipmentDelhivery).not.toHaveBeenCalled();
  });

  it('a late cancel for a superseded AWB never uses the order id of the new booking', async () => {
    boot();
    state.shipment.findFirst.mockResolvedValue({
      provider: 'SHIPROCKET',
      status: 'BOOKED',
      awbNumber: 'SR-NEW',
      order: { shiprocketOrderId: 'order-of-SR-NEW' }
    });
    state.findShipmentByAwb.mockResolvedValue({ state: 'cancelled', providerPayload: {} });
    state.shipment.updateMany.mockResolvedValue({ count: 0 });

    await state.processor?.({ name: 'cancel-shipment', data: { orderId: 'order_sr', awbNumber: 'SR-OLD' } });

    expect(state.findShipmentByAwb).toHaveBeenCalledWith('SR-OLD');
    expect(state.cancelShipmentShiprocket).not.toHaveBeenCalled();
  });

  it('create-shipment compensating cancel uses the same adapter that created the AWB', async () => {
    // Simulate: order gets cancelled mid-flight after AWB was created by Delhivery.
    // The compensating cancel must use the Delhivery adapter, not the global one.
    boot();
    state.outboxEnabled = true;
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_comp',
      orderNumber: 'ORD-COMP-001',
      total: 1000,
      status: 'PROCESSING',
      selectedShippingProvider: 'DELHIVERY',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'v1', quantity: 1, productName: 'Spice', sku: 'S1', unitPrice: 1000 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'v1', weight: 300, hsnCode: '1001', product: { attributes: { hsnCode: '1001' } } }
    ]);
    state.createShipment.mockResolvedValue({
      awbNumber: 'DEL-COMP-AWB',
      trackingUrl: 'https://track.del/DEL-COMP-AWB',
      providerPayload: {}
    });
    // Simulate order already cancelled when Phase 3 transaction runs
    state.tx.shipment.findFirst.mockResolvedValue({
      id: null,
      awbNumber: null
    });
    const freshOrderDelegate = state.tx.order as unknown as { findUnique: ReturnType<typeof vi.fn> };
    freshOrderDelegate.findUnique
      .mockResolvedValueOnce({
        id: 'order_comp',
        orderNumber: 'ORD-COMP-001',
        total: 1000,
        status: 'PROCESSING',
        selectedShippingProvider: 'DELHIVERY',
        shippingAddress: {
          fullName: 'Test Customer',
          phone: '9999999999',
          line1: 'Street 1',
          city: 'Hyderabad',
          state: 'Telangana',
          pincode: '500001'
        },
        payment: { status: 'CAPTURED' },
        shipment: null,
        items: [{ variantId: 'v1', quantity: 1, productName: 'Spice', sku: 'S1', unitPrice: 1000 }]
      })
      // Phase 3 re-read returns CANCELLED — triggers compensating cancel path
      .mockResolvedValueOnce({
        id: 'order_comp',
        status: 'CANCELLED',
        shipment: null
      });
    state.cancelShipmentDelhivery.mockResolvedValue({ cancelled: true, providerPayload: {} });

    await state.processor?.({
      name: 'create-shipment',
      data: { orderId: 'order_comp' }
    });
    expect(state.outboxCreate).toHaveBeenCalledExactlyOnceWith({
      data: { queueName: 'shipping', jobName: 'cancel-shipment', payload: { orderId: 'order_comp', awbNumber: 'DEL-COMP-AWB' } }
    });
    state.shipment.findFirst.mockResolvedValue({ provider: 'DELHIVERY', status: 'BOOKED', awbNumber: 'DEL-COMP-AWB', order: {} });
    await state.processor?.({ name: 'cancel-shipment', data: { orderId: 'order_comp', awbNumber: 'DEL-COMP-AWB' } });

    // Compensating cancel must use Delhivery (the provider that created the AWB)
    expect(state.cancelShipmentDelhivery).toHaveBeenCalledWith('DEL-COMP-AWB');
    expect(state.cancelShipmentShiprocket).not.toHaveBeenCalled();
    // Order must not be marked SHIPPED
    expect(state.tx.order.update).not.toHaveBeenCalled();
  });

  it('throws when order is locked to DELHIVERY but Delhivery adapter is unavailable', async () => {
    // Rate-lock enforcement: if Delhivery was selected at checkout but adapter is not configured,
    // the worker must throw — never silently fall back to a different provider.
    const adapterFactoryReturningNull = (_key: 'delhivery' | 'shiprocket') => null;
    const depsWithNullDelhivery = {
      ...shippingDeps,
      createShippingAdapterForProvider: adapterFactoryReturningNull
    };
    createShippingWorker(mockConnection, mockNotificationsQueue, depsWithNullDelhivery);

    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_locked_del',
      orderNumber: 'ORD-LOCK-DEL-001',
      total: 13000,
      status: 'PROCESSING',
      selectedShippingProvider: 'DELHIVERY',
      paymentMode: 'PREPAID',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'v1', quantity: 1, productName: 'Spice', sku: 'S1', unitPrice: 13000 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'v1', weight: 300, hsnCode: '0910', product: { attributes: {} } }
    ]);

    await expect(
      state.processor?.({ name: 'create-shipment', data: { orderId: 'order_locked_del' } })
    ).rejects.toThrow(/DELHIVERY.*not configured/);

    // Must never create a shipment via any provider
    expect(state.createShipment).not.toHaveBeenCalled();
  });

  it('throws when order is locked to SHIPROCKET but Shiprocket adapter is unavailable', async () => {
    // Rate-lock enforcement: if Shiprocket was selected at checkout but adapter is not configured,
    // the worker must throw — never silently fall back to a different provider.
    const adapterFactoryReturningNull = (_key: 'delhivery' | 'shiprocket') => null;
    const depsWithNullShiprocket = {
      ...shippingDeps,
      createShippingAdapterForProvider: adapterFactoryReturningNull
    };
    createShippingWorker(mockConnection, mockNotificationsQueue, depsWithNullShiprocket);

    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_locked_spr',
      orderNumber: 'ORD-LOCK-SPR-001',
      total: 48000,
      status: 'PROCESSING',
      selectedShippingProvider: 'SHIPROCKET',
      paymentMode: 'PREPAID',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'v1', quantity: 1, productName: 'Oil', sku: 'O1', unitPrice: 48000 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'v1', weight: 1000, hsnCode: '1515', product: { attributes: {} } }
    ]);

    await expect(
      state.processor?.({ name: 'create-shipment', data: { orderId: 'order_locked_spr' } })
    ).rejects.toThrow(/SHIPROCKET.*not configured/);

    // Must never create a shipment via any provider
    expect(state.createShipment).not.toHaveBeenCalled();
  });

  it('uses legacy global provider for orders with no selectedShippingProvider', async () => {
    // Backward compat: orders created before rate-lock was implemented have null
    // selectedShippingProvider and must continue to use the global env-var provider.
    boot();
    state.tx.order.findUnique.mockResolvedValue({
      id: 'order_legacy',
      orderNumber: 'ORD-LEGACY-001',
      total: 5000,
      status: 'PROCESSING',
      selectedShippingProvider: null,
      paymentMode: 'PREPAID',
      shippingAddress: {
        fullName: 'Legacy Customer',
        phone: '8888888888',
        line1: 'Old Street',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'v1', quantity: 1, productName: 'Legacy Product', sku: 'LP1', unitPrice: 5000 }]
    });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'v1', weight: 200, hsnCode: '0910', product: { attributes: {} } }
    ]);
    state.createShipment.mockResolvedValue({
      awbNumber: 'LEGACY-AWB',
      trackingUrl: 'https://track/LEGACY-AWB',
      providerPayload: {}
    });
    state.tx.shipment.findFirst.mockResolvedValue(null);
    state.tx.shipment.create.mockResolvedValue({ id: 'ship_legacy', awbNumber: 'LEGACY-AWB' });
    state.tx.order.findUnique
      .mockResolvedValueOnce({
        id: 'order_legacy',
        orderNumber: 'ORD-LEGACY-001',
        total: 5000,
        status: 'PROCESSING',
        selectedShippingProvider: null,
        paymentMode: 'PREPAID',
        shippingAddress: {
          fullName: 'Legacy Customer',
          phone: '8888888888',
          line1: 'Old Street',
          city: 'Hyderabad',
          state: 'Telangana',
          pincode: '500001'
        },
        payment: { status: 'CAPTURED' },
        shipment: null,
        items: [{ variantId: 'v1', quantity: 1, productName: 'Legacy Product', sku: 'LP1', unitPrice: 5000 }]
      })
      .mockResolvedValueOnce({ id: 'order_legacy', status: 'PROCESSING', shipment: null });

    await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_legacy' } });

    // Global provider's createShipment was called (backward compat path)
    expect(state.createShipment).toHaveBeenCalledTimes(1);
  });
  describe('be-rel-02: create-shipment idempotency across retries', () => {
    const baseOrder = {
      id: 'order_idem',
      orderNumber: 'ORD-IDEM-001',
      total: 1000,
      status: 'PROCESSING',
      selectedShippingProvider: 'DELHIVERY',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      user: { email: 'c@example.com', phone: null },
      items: [{ variantId: 'v1', quantity: 1, productName: 'Spice', sku: 'S1', unitPrice: 1000 }]
    };

    it('persists the AWB before Phase 3, so a Phase 3 failure leaves the booking recorded', async () => {
      boot();
      state.tx.order.findUnique
        .mockResolvedValueOnce({ ...baseOrder, shipment: null })
        .mockResolvedValueOnce({ id: 'order_idem', status: 'PROCESSING', shipment: null });
      state.tx.productVariant.findMany.mockResolvedValue([
        { id: 'v1', weight: 300, hsnCode: '1001', product: { attributes: {} } }
      ]);
      state.createShipment.mockResolvedValue({ awbNumber: 'AWB-IDEM', trackingUrl: 'https://t/AWB-IDEM', providerPayload: {} });
      state.tx.order.update.mockResolvedValue(undefined);
      state.tx.orderStatusHistory.create.mockRejectedValue(new Error('deadlock detected'));

      await expect(
        state.processor?.({ name: 'create-shipment', data: { orderId: 'order_idem' } })
      ).rejects.toThrow('deadlock detected');

      expect(state.createShipment).toHaveBeenCalledTimes(1);
      expect(state.tx.shipment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ orderId: 'order_idem', status: 'BOOKED', awbNumber: 'AWB-IDEM', provider: 'DELHIVERY' })
      });
    });

    it('on retry with a BOOKED shipment, resumes Phase 3 without booking the courier again', async () => {
      boot();
      state.tx.order.findUnique
        .mockResolvedValueOnce({
          ...baseOrder,
          shipment: {
            id: 'ship_idem',
            provider: 'DELHIVERY',
            status: 'BOOKED',
            awbNumber: 'AWB-IDEM',
            trackingUrl: 'https://t/AWB-IDEM',
            estimatedDelivery: null,
            shiprocketShipmentId: null
          }
        })
        .mockResolvedValueOnce({ id: 'order_idem', status: 'PROCESSING', shipment: { id: 'ship_idem', awbNumber: 'AWB-IDEM' } });
      state.tx.order.update.mockResolvedValue(undefined);
      state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

      await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_idem' } });

      expect(state.createShipment).not.toHaveBeenCalled();
      expect(state.tx.shipment.create).not.toHaveBeenCalled();
      expect(state.tx.order.update).toHaveBeenCalledWith({ where: { id: 'order_idem' }, data: { status: 'SHIPPED', shipmentBookingError: null, shipmentBookingFailedAt: null } });
      expect(state.tx.orderStatusHistory.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ toStatus: 'SHIPPED' }) })
      );
    });

    it('still skips when the existing shipment is not BOOKED (e.g. CANCELLED)', async () => {
      boot();
      state.tx.order.findUnique.mockResolvedValueOnce({
        ...baseOrder,
        shipment: { id: 'ship_idem', provider: 'DELHIVERY', status: 'CANCELLED', awbNumber: 'AWB-OLD' }
      });

      await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_idem' } });

      expect(state.createShipment).not.toHaveBeenCalled();
      expect(state.tx.order.update).not.toHaveBeenCalled();
    });
  });

  it('be-rel-06: Shiprocket compensating cancel uses the Shiprocket ORDER id, not the AWB, and marks the shipment CANCELLED', async () => {
    boot();
    state.outboxEnabled = true;
    const order = {
      id: 'order_sr_comp',
      orderNumber: 'ORD-SR-COMP',
      total: 1000,
      status: 'PROCESSING',
      selectedShippingProvider: 'SHIPROCKET',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      shipment: null,
      items: [{ variantId: 'v1', quantity: 1, productName: 'Spice', sku: 'S1', unitPrice: 1000 }]
    };
    state.tx.order.findUnique
      .mockResolvedValueOnce(order)
      .mockResolvedValueOnce({ id: 'order_sr_comp', status: 'CANCELLED', shipment: null });
    state.tx.productVariant.findMany.mockResolvedValue([
      { id: 'v1', weight: 300, hsnCode: '1001', product: { attributes: {} } }
    ]);
    state.createShipment.mockResolvedValue({
      awbNumber: 'SR-AWB-1',
      shiprocketOrderId: '998877',
      shiprocketShipmentId: '554433',
      providerPayload: {}
    });
    state.tx.order.update.mockResolvedValue(undefined);
    state.cancelShipmentShiprocket.mockResolvedValue({ cancelled: true, providerPayload: {} });
    state.shipment.updateMany.mockResolvedValue({ count: 1 });

    await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_sr_comp' } });
    expect(state.outboxCreate).toHaveBeenCalledExactlyOnceWith({
      data: { queueName: 'shipping', jobName: 'cancel-shipment', payload: { orderId: 'order_sr_comp', awbNumber: 'SR-AWB-1' } }
    });
    state.shipment.findFirst.mockResolvedValue({
      provider: 'SHIPROCKET',
      status: 'BOOKED',
      awbNumber: 'SR-AWB-1',
      order: { shiprocketOrderId: '998877' }
    });
    await state.processor?.({ name: 'cancel-shipment', data: { orderId: 'order_sr_comp', awbNumber: 'SR-AWB-1' } });

    expect(state.cancelShipmentShiprocket).toHaveBeenCalledWith('998877');
    expect(state.cancelShipmentShiprocket).not.toHaveBeenCalledWith('SR-AWB-1');
    expect(state.shipment.updateMany).toHaveBeenCalledWith({
      where: { orderId: 'order_sr_comp', awbNumber: 'SR-AWB-1' },
      data: { status: 'CANCELLED' }
    });
    // Booking was persisted with the Shiprocket order id for later cancels.
    expect(state.tx.order.update).toHaveBeenCalledWith({
      where: { id: 'order_sr_comp' },
      data: { shiprocketOrderId: '998877' }
    });
    expect(state.tx.order.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'SHIPPED' }) })
    );
  });

  describe('in-flight courier booking recovery (booking intent)', () => {
    const shippableOrder = {
      id: 'order_flight',
      orderNumber: 'ORD-FLIGHT-001',
      total: 1000,
      status: 'PROCESSING',
      selectedShippingProvider: 'DELHIVERY',
      shippingAddress: {
        fullName: 'Test Customer',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500001'
      },
      payment: { status: 'CAPTURED' },
      user: { email: 'c@example.com', phone: null },
      items: [{ variantId: 'v1', quantity: 1, productName: 'Spice', sku: 'S1', unitPrice: 1000 }]
    };
    const intentShipment = (overrides: Record<string, unknown> = {}) => ({
      id: 'ship_intent',
      provider: 'DELHIVERY',
      status: 'PENDING',
      awbNumber: null,
      trackingUrl: null,
      estimatedDelivery: null,
      shiprocketShipmentId: null,
      webhookPayload: {
        bookingIntent: { clientReference: 'ORD-FLIGHT-001', startedAt: '2026-11-01T00:00:00.000Z', sweepRequeues: 0 }
      },
      ...overrides
    });
    const primeVariants = () =>
      state.tx.productVariant.findMany.mockResolvedValue([
        { id: 'v1', weight: 300, hsnCode: '1001', product: { attributes: {} } }
      ]);

    it('records the booking intent (order number as client reference) BEFORE calling the courier', async () => {
      boot();
      const callOrder: string[] = [];
      state.shipment.create.mockImplementation(async () => {
        callOrder.push('intent');
        return { id: 'ship_new_intent' };
      });
      state.createShipment.mockImplementation(async () => {
        callOrder.push('courier');
        return { awbNumber: 'AWB-FRESH', trackingUrl: 'https://t/AWB-FRESH', providerPayload: {} };
      });
      state.tx.order.findUnique
        .mockResolvedValueOnce({ ...shippableOrder, shipment: null })
        .mockResolvedValueOnce({ id: 'order_flight', status: 'PROCESSING', shipment: null });
      primeVariants();
      state.tx.order.update.mockResolvedValue(undefined);
      state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

      await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_flight' } });

      expect(callOrder).toEqual(['intent', 'courier']);
      expect(state.shipment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          orderId: 'order_flight',
          provider: 'DELHIVERY',
          status: 'PENDING',
          webhookPayload: { bookingIntent: expect.objectContaining({ clientReference: 'ORD-FLIGHT-001', sweepRequeues: 0 }) }
        })
      });
      // A fresh booking needs no lookup.
      expect(state.findShipmentByReference).not.toHaveBeenCalled();
      // The booking write turns the intent row into the BOOKED shipment.
      expect(state.tx.shipment.update).toHaveBeenCalledWith({
        where: { id: 'ship_new_intent' },
        data: expect.objectContaining({ status: 'BOOKED', awbNumber: 'AWB-FRESH' })
      });
    });

    it('crash after courier success: the retry adopts the booking found by reference and never re-books', async () => {
      boot();
      state.tx.order.findUnique
        .mockResolvedValueOnce({ ...shippableOrder, shipment: intentShipment() })
        .mockResolvedValueOnce({ id: 'order_flight', status: 'PROCESSING', shipment: { id: 'ship_intent', awbNumber: 'AWB-ADOPT' } });
      state.findShipmentByReference.mockResolvedValue({
        state: 'found',
        awbNumber: 'AWB-ADOPT',
        trackingUrl: 'https://www.delhivery.com/track/package/AWB-ADOPT',
        providerPayload: { matchCount: 1 }
      });
      state.tx.order.update.mockResolvedValue(undefined);
      state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

      await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_flight' } });

      expect(state.findShipmentByReference).toHaveBeenCalledWith('ORD-FLIGHT-001');
      expect(state.createShipment).not.toHaveBeenCalled();
      expect(state.tx.shipment.update).toHaveBeenCalledWith({
        where: { id: 'ship_intent' },
        data: expect.objectContaining({ provider: 'DELHIVERY', status: 'BOOKED', awbNumber: 'AWB-ADOPT' })
      });
      expect(state.tx.order.update).toHaveBeenCalledWith({ where: { id: 'order_flight' }, data: { status: 'SHIPPED', shipmentBookingError: null, shipmentBookingFailedAt: null } });
    });

    it('no booking at the courier: the retry re-books once, re-arming the intent first', async () => {
      boot();
      state.tx.order.findUnique
        .mockResolvedValueOnce({ ...shippableOrder, shipment: intentShipment() })
        .mockResolvedValueOnce({ id: 'order_flight', status: 'PROCESSING', shipment: null });
      primeVariants();
      state.findShipmentByReference.mockResolvedValue({ state: 'not_found', providerPayload: {} });
      state.shipment.updateMany.mockResolvedValue({ count: 1 });
      state.createShipment.mockResolvedValue({ awbNumber: 'AWB-REBOOK', providerPayload: {} });
      state.tx.order.update.mockResolvedValue(undefined);
      state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

      await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_flight' } });

      expect(state.findShipmentByReference).toHaveBeenCalledTimes(1);
      expect(state.createShipment).toHaveBeenCalledTimes(1);
      expect(state.createShipment.mock.calls[0]?.[0]).not.toHaveProperty('existingProviderOrder');
      // Intent re-armed with CAS on "no AWB yet", keeping the original startedAt.
      expect(state.shipment.updateMany).toHaveBeenCalledWith({
        where: { id: 'ship_intent', awbNumber: null },
        data: expect.objectContaining({
          status: 'PENDING',
          webhookPayload: { bookingIntent: expect.objectContaining({ startedAt: '2026-11-01T00:00:00.000Z' }) }
        })
      });
      expect(state.tx.shipment.update).toHaveBeenCalledWith({
        where: { id: 'ship_intent' },
        data: expect.objectContaining({ status: 'BOOKED', awbNumber: 'AWB-REBOOK' })
      });
    });

    it('lookup failure: throws for a BullMQ retry and does NOT book blind', async () => {
      boot();
      state.tx.order.findUnique.mockResolvedValueOnce({ ...shippableOrder, shipment: intentShipment() });
      state.findShipmentByReference.mockRejectedValue(new Error('Delhivery did not respond within 12s'));

      await expect(
        state.processor?.({ name: 'create-shipment', data: { orderId: 'order_flight' } })
      ).rejects.toThrow('Delhivery did not respond');

      expect(state.createShipment).not.toHaveBeenCalled();
      expect(state.tx.shipment.update).not.toHaveBeenCalled();
      expect(state.tx.shipment.create).not.toHaveBeenCalled();
    });

    it('refuses to book when the adapter cannot look bookings up', async () => {
      boot();
      state.lookupSupported = false;
      state.tx.order.findUnique.mockResolvedValueOnce({ ...shippableOrder, shipment: intentShipment() });

      await expect(
        state.processor?.({ name: 'create-shipment', data: { orderId: 'order_flight' } })
      ).rejects.toThrow('Refusing to book again blind');
      expect(state.createShipment).not.toHaveBeenCalled();
    });

    it('a booking cancelled at the courier is not re-booked by the retry', async () => {
      boot();
      state.tx.order.findUnique.mockResolvedValueOnce({ ...shippableOrder, shipment: intentShipment() });
      state.findShipmentByReference.mockResolvedValue({ state: 'cancelled', providerPayload: {} });

      await expect(
        state.processor?.({ name: 'create-shipment', data: { orderId: 'order_flight' } })
      ).rejects.toThrow('cancelled at DELHIVERY');
      expect(state.createShipment).not.toHaveBeenCalled();
    });

    it('Shiprocket order created but AWB never assigned: resumes AWB assignment on the existing order', async () => {
      boot();
      state.tx.order.findUnique
        .mockResolvedValueOnce({
          ...shippableOrder,
          selectedShippingProvider: 'SHIPROCKET',
          shipment: intentShipment({
            provider: 'SHIPROCKET',
            webhookPayload: {
              bookingIntent: {
                clientReference: 'ORD-FLIGHT-001',
                startedAt: '2026-11-01T00:00:00.000Z',
                sweepRequeues: 0,
                contentKey: bookingContentKey(shippableOrder)
              }
            }
          })
        })
        .mockResolvedValueOnce({ id: 'order_flight', status: 'PROCESSING', shipment: null });
      primeVariants();
      state.findShipmentByReference.mockResolvedValue({
        state: 'found',
        shiprocketOrderId: '9001',
        shiprocketShipmentId: '9002',
        providerPayload: {}
      });
      state.shipment.updateMany.mockResolvedValue({ count: 1 });
      state.createShipment.mockResolvedValue({
        awbNumber: 'SR-RESUMED',
        shiprocketOrderId: '9001',
        shiprocketShipmentId: '9002',
        providerPayload: {}
      });
      state.tx.order.update.mockResolvedValue(undefined);
      state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

      await state.processor?.({ name: 'create-shipment', data: { orderId: 'order_flight' } });

      expect(state.createShipment).toHaveBeenCalledWith(
        expect.objectContaining({
          orderNumber: 'ORD-FLIGHT-001',
          existingProviderOrder: { shiprocketOrderId: '9001', shiprocketShipmentId: '9002' }
        })
      );
    });

    describe('reconcile-booking-intents sweep', () => {
      const staleIntent = (overrides: Record<string, unknown> = {}, orderOverrides: Record<string, unknown> = {}) => ({
        id: 'ship_intent',
        provider: 'DELHIVERY',
        webhookPayload: {
          bookingIntent: { clientReference: 'ORD-FLIGHT-001', startedAt: '2026-11-01T00:00:00.000Z', sweepRequeues: 0 }
        },
        order: {
          id: 'order_flight',
          orderNumber: 'ORD-FLIGHT-001',
          status: 'PROCESSING',
          user: { email: 'c@example.com', phone: null },
          ...orderOverrides
        },
        ...overrides
      });

      it('only examines stale PENDING intents without an AWB', async () => {
        boot();
        state.shipment.findMany.mockResolvedValueOnce([]);

        await state.processor?.({ name: 'reconcile-booking-intents', data: {} });

        const query = state.shipment.findMany.mock.calls[0]?.[0] as {
          where: { status: string; awbNumber: null; updatedAt: { lt: Date } };
        };
        expect(query.where).toMatchObject({ status: 'PENDING', awbNumber: null });
        expect(Date.now() - query.where.updatedAt.lt.getTime()).toBeGreaterThanOrEqual(15 * 60 * 1000 - 1000);
      });

      it('adopts a booking that exists at the courier and ships the order', async () => {
        boot();
        state.shipment.findMany.mockResolvedValueOnce([staleIntent()]);
        state.findShipmentByReference.mockResolvedValue({ state: 'found', awbNumber: 'AWB-SWEPT', providerPayload: {} });
        state.tx.order.findUnique.mockResolvedValueOnce({ id: 'order_flight', status: 'PROCESSING', shipment: null });
        state.tx.order.update.mockResolvedValue(undefined);
        state.tx.orderStatusHistory.create.mockResolvedValue(undefined);

        await state.processor?.({ name: 'reconcile-booking-intents', data: {} });

        expect(state.createShipment).not.toHaveBeenCalled();
        expect(state.tx.shipment.update).toHaveBeenCalledWith({
          where: { id: 'ship_intent' },
          data: expect.objectContaining({ status: 'BOOKED', awbNumber: 'AWB-SWEPT' })
        });
        expect(state.tx.order.update).toHaveBeenCalledWith({ where: { id: 'order_flight' }, data: { status: 'SHIPPED', shipmentBookingError: null, shipmentBookingFailedAt: null } });
      });

      it('adopted booking for an order cancelled meanwhile is cancelled at the courier', async () => {
        boot();
        state.outboxEnabled = true;
        state.shipment.findMany.mockResolvedValueOnce([staleIntent({}, { status: 'CANCELLED' })]);
        state.findShipmentByReference.mockResolvedValue({ state: 'found', awbNumber: 'AWB-ORPHAN', providerPayload: {} });
        state.tx.order.findUnique.mockResolvedValueOnce({ id: 'order_flight', status: 'CANCELLED', shipment: null });

        await state.processor?.({ name: 'reconcile-booking-intents', data: {} });

        expect(state.outboxCreate).toHaveBeenCalledExactlyOnceWith({
          data: { queueName: 'shipping', jobName: 'cancel-shipment', payload: { orderId: 'order_flight', awbNumber: 'AWB-ORPHAN' } }
        });
        expect(state.tx.order.update).not.toHaveBeenCalled();
      });

      it('no booking on a shippable order: re-enqueues create-shipment via the outbox and counts the requeue', async () => {
        boot();
        state.outboxEnabled = true;
        state.shipment.findMany.mockResolvedValueOnce([staleIntent()]);
        state.findShipmentByReference.mockResolvedValue({ state: 'not_found', providerPayload: {} });
        state.tx.shipment.updateMany.mockResolvedValue({ count: 1 });

        await state.processor?.({ name: 'reconcile-booking-intents', data: {} });

        expect(state.createShipment).not.toHaveBeenCalled();
        expect(state.tx.shipment.updateMany).toHaveBeenCalledWith({
          where: { id: 'ship_intent', status: 'PENDING', awbNumber: null },
          data: { webhookPayload: { bookingIntent: expect.objectContaining({ sweepRequeues: 1 }) } }
        });
        expect(state.outboxCreate).toHaveBeenCalledWith({
          data: expect.objectContaining({
            queueName: 'shipping',
            jobName: 'create-shipment',
            payload: { orderId: 'order_flight' },
            jobId: `create-shipment-order_flight-intent-sweep-${Date.parse('2026-11-01T00:00:00.000Z')}-1`
          })
        });
      });

      it('releases the intent and alerts once the requeue budget is spent with nothing at the courier', async () => {
        boot();
        state.shipment.findMany.mockResolvedValueOnce([
          staleIntent({
            webhookPayload: {
              bookingIntent: { clientReference: 'ORD-FLIGHT-001', startedAt: '2026-11-01T00:00:00.000Z', sweepRequeues: 3 }
            }
          })
        ]);
        state.findShipmentByReference.mockResolvedValue({ state: 'not_found', providerPayload: {} });
        state.shipment.deleteMany.mockResolvedValue({ count: 1 });

        await state.processor?.({ name: 'reconcile-booking-intents', data: {} });

        expect(state.shipment.deleteMany).toHaveBeenCalledWith({
          where: { id: 'ship_intent', status: 'PENDING', awbNumber: null, events: { none: {} } }
        });
        expect(state.outboxCreate).not.toHaveBeenCalled();
        expect(sendTechnicalFailureAlert).toHaveBeenCalledWith(
          expect.objectContaining({ template: 'ShipmentBookingIntent', recipient: 'order_flight' })
        );
      });

      it('releases the intent without re-booking when the order is no longer shippable', async () => {
        boot();
        state.shipment.findMany.mockResolvedValueOnce([staleIntent({}, { status: 'CANCELLED' })]);
        state.findShipmentByReference.mockResolvedValue({ state: 'not_found', providerPayload: {} });
        state.shipment.deleteMany.mockResolvedValue({ count: 1 });

        await state.processor?.({ name: 'reconcile-booking-intents', data: {} });

        expect(state.shipment.deleteMany).toHaveBeenCalledTimes(1);
        expect(state.outboxCreate).not.toHaveBeenCalled();
        expect(state.createShipment).not.toHaveBeenCalled();
      });

      it('lookup failure: books nothing, releases nothing, alerts, and continues with the next intent', async () => {
        boot();
        state.outboxEnabled = true;
        state.shipment.findMany.mockResolvedValueOnce([
          staleIntent(),
          staleIntent({ id: 'ship_intent_2' }, { id: 'order_two', orderNumber: 'ORD-TWO' })
        ]);
        state.findShipmentByReference
          .mockRejectedValueOnce(new Error('Delhivery API error 503'))
          .mockResolvedValueOnce({ state: 'not_found', providerPayload: {} });
        state.tx.shipment.updateMany.mockResolvedValue({ count: 1 });

        await state.processor?.({ name: 'reconcile-booking-intents', data: {} });

        expect(state.createShipment).not.toHaveBeenCalled();
        expect(state.shipment.deleteMany).not.toHaveBeenCalled();
        expect(sendTechnicalFailureAlert).toHaveBeenCalledWith(
          expect.objectContaining({ recipient: 'order_flight', errorMessage: 'Delhivery API error 503' })
        );
        // The second intent is still processed.
        expect(state.outboxCreate).toHaveBeenCalledWith({
          data: expect.objectContaining({ payload: { orderId: 'order_two' } })
        });
      });

      it('releases an intent whose reference is cancelled at the courier', async () => {
        boot();
        state.shipment.findMany.mockResolvedValueOnce([staleIntent()]);
        state.findShipmentByReference.mockResolvedValue({ state: 'cancelled', providerPayload: {} });
        state.shipment.deleteMany.mockResolvedValue({ count: 1 });

        await state.processor?.({ name: 'reconcile-booking-intents', data: {} });

        expect(state.shipment.deleteMany).toHaveBeenCalledTimes(1);
        expect(state.createShipment).not.toHaveBeenCalled();
      });
    });
  });
});
