import Fastify from 'fastify';
import { CouponType, OrderStatus } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { invalidateStorefrontCouponsCache } from '@common/coupons/coupons-feature';
import { CartService } from '@modules/cart/cart.service';
import { NoopShippingAdapter } from '@modules/shipping/adapters/noop-shipping.adapter';
import { getMyOrderByIdSchema } from './orders.schemas';
import { OrdersService } from './orders.service';

/**
 * Delivery on/off switch, order side. Two rules are under test: a NEW checkout follows the
 * live switch, and an EXISTING order follows only its own `deliveryEnabled` stamp.
 */

const ADDRESS = {
  fullName: 'Test User',
  phone: '9999999999',
  line1: 'Line 1',
  city: 'Hyderabad',
  state: 'Telangana',
  pincode: '500001'
};

const FREE_SHIPPING_COUPON = {
  id: 'coupon_1',
  code: 'SHIPFREE',
  type: CouponType.FREE_SHIPPING,
  value: 0
};

const CONFIRM = {
  razorpayOrderId: 'order_rzp_1',
  razorpayPaymentId: 'pay_1',
  razorpaySignature: 'sig'
};

function harness(options: {
  deliveryEnabled: boolean | 'unreadable';
  coupon?: unknown;
  localDeliveryOnly?: boolean;
  selfChargePaise?: number;
}) {
  const switchState = { value: options.deliveryEnabled };
  const selfCharge = { value: options.selfChargePaise ?? 0 };
  const redisStore = new Map<string, string>();
  const orders: Array<Record<string, unknown>> = [];
  const outbox: Array<Record<string, unknown>> = [];
  const razorpayCreateOrder = vi.fn(async (input: { amount: number }) => ({
    providerOrderId: CONFIRM.razorpayOrderId,
    amount: input.amount,
    currency: 'INR'
  }));

  const cart = {
    id: 'cart_1',
    coupon: options.coupon ?? null,
    reservations: [],
    items: [
      {
        id: 'ci_1',
        variantId: 'variant_1',
        quantity: 2,
        priceSnapshot: 10000,
        variant: {
          id: 'variant_1',
          productId: 'product_1',
          name: '1kg',
          sku: 'RICE-1',
          price: 10000,
          weight: 500,
          isActive: true,
          inventory: { quantity: 10 },
          product: { categoryId: 'cat_1', name: 'Rice', isActive: true, isLocalDeliveryOnly: options.localDeliveryOnly ?? false }
        }
      }
    ]
  };

  const db: Record<string, unknown> = {
    deliveryModeState: {
      findUnique: async () => {
        if (switchState.value === 'unreadable') throw new Error('db down');
        return { deliveryEnabled: switchState.value, reason: null, setByOpsUserId: null, setAt: new Date() };
      }
    },
    $executeRaw: async () => undefined,
    $queryRaw: async () => [],
    address: { findFirst: async () => null },
    cart: { findFirst: async () => cart, update: async () => undefined },
    cartItem: { update: async () => undefined, updateMany: async () => undefined, deleteMany: async () => ({ count: cart.items.length }) },
    inventory: {
      findUnique: async () => ({ quantity: 10 }),
      findMany: async () => [{ variantId: 'variant_1', quantity: 10 }]
    },
    cartReservation: { aggregate: async () => ({ _sum: { quantity: 0 } }), updateMany: async () => undefined, upsert: async () => undefined },
    storeSettings: {
      findUnique: async () => ({
        minOrderValuePaise: 0,
        isCodEnabled: true,
        couponsEnabled: true,
        selfDeliveryChargePaise: selfCharge.value
      })
    },
    coupon: { count: async () => 1, findUnique: async () => null },
    payment: { findFirst: async () => null, create: async () => undefined },
    orderItem: { create: async () => undefined },
    orderStatusHistory: { create: async () => undefined },
    outboxMessage: {
      create: async (args: { data: Record<string, unknown> }) => {
        outbox.push(args.data);
        return args.data;
      }
    },
    order: {
      count: async () => 0,
      findUnique: async () => null,
      create: async (args: { data: Record<string, unknown> }) => {
        const row = { ...args.data, id: `order_${orders.length + 1}` };
        orders.push(row);
        return row;
      },
      findUniqueOrThrow: async (args: { where: { id: string } }) => ({
        ...orders.find((row) => row['id'] === args.where.id),
        createdAt: new Date(),
        updatedAt: new Date(),
        notes: null,
        items: [],
        statusHistory: [],
        payment: null,
        shipment: null,
        invoice: null,
        couponUsages: []
      })
    }
  };
  db['$transaction'] = async (fn: (tx: unknown) => Promise<unknown>) => fn(db);

  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const fastify = {
    prisma: db,
    log,
    redis: {
      get: async (key: string) => redisStore.get(key) ?? null,
      set: async (key: string, value: string) => {
        redisStore.set(key, value);
        return 'OK';
      },
      del: async (key: string) => redisStore.delete(key)
    },
    queues: {},
    checkoutRisk: { assertInitiatePaymentAllowed: vi.fn(), assertCodAllowed: vi.fn() }
  } as unknown as FastifyInstance;
  const service = new OrdersService(fastify);
  (service as unknown as { razorpayAdapter: unknown }).razorpayAdapter = {
    createOrder: razorpayCreateOrder,
    verifyPaymentSignature: () => true
  };
  return { service, switchState, selfCharge, orders, outbox, razorpayCreateOrder, redisStore, log };
}

const courierGate = vi.fn();
const courierCharge = vi.fn();
const localQuote = vi.fn();

beforeEach(() => {
  // No courier account, whatever the machine or CI has set: these tests never call one.
  for (const key of ['DELHIVERY_API_KEY', 'SHIPROCKET_EMAIL', 'SHIPROCKET_PASSWORD', 'SHIPPING_PROVIDER']) {
    vi.stubEnv(key, '');
  }
  invalidateStorefrontCouponsCache();
  courierGate.mockReset().mockResolvedValue({ pincode: ADDRESS.pincode, serviceable: true });
  courierCharge.mockReset().mockResolvedValue({ shippingChargePaise: 5000, estimatedDays: 3 });
  localQuote.mockReset().mockResolvedValue(null);
  // Only what sits BEHIND the switch is stubbed; the switch logic itself runs for real.
  vi.spyOn(CartService.prototype, 'usesNoopShipping').mockReturnValue(true);
  vi.spyOn(CartService.prototype, 'computeShippingChargeForCart').mockImplementation(courierCharge);
  vi.spyOn(CartService.prototype, 'getLocalDeliveryQuoteForCheckout').mockImplementation(localQuote);
  vi.spyOn(NoopShippingAdapter.prototype, 'checkServiceability').mockImplementation(courierGate);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  invalidateStorefrontCouponsCache();
});

describe('new checkouts follow the live switch', () => {
  it('off: a prepaid order is paid and confirmed with no gate, no charge, no provider', async () => {
    // The courier would refuse this pincode; with delivery off nobody asks it.
    courierGate.mockResolvedValue({ pincode: ADDRESS.pincode, serviceable: false });
    const h = harness({ deliveryEnabled: false });

    const prepared = await h.service.prepareCheckout('user_1', {
      shippingAddress: ADDRESS,
      selectedShippingProvider: 'SHIPROCKET',
      courierCompanyId: 7
    });
    expect(prepared.amount).toBe(20000);

    const order = await h.service.confirmPrepaid('user_1', {
      checkoutSessionId: prepared.checkoutSessionId,
      ...CONFIRM
    });

    expect(h.orders).toHaveLength(1);
    expect(h.orders[0]).toMatchObject({
      status: OrderStatus.CONFIRMED,
      deliveryEnabled: false,
      shippingCharge: 0,
      total: 20000
    });
    expect(h.orders[0]).not.toHaveProperty('selectedShippingProvider');
    expect(h.orders[0]).not.toHaveProperty('courierCompanyId');
    expect(h.orders[0]).not.toHaveProperty('shippingChargeQuotedPaise');
    expect(order).toMatchObject({ deliveryEnabled: false, canShipNow: false });
    expect(courierGate).not.toHaveBeenCalled();
    expect(courierCharge).not.toHaveBeenCalled();
    expect(localQuote).not.toHaveBeenCalled();
    // Inventory, email and invoice still run off the same confirmation job.
    expect(h.outbox.map((row) => row['jobName'])).toContain('process-order-update');
  });

  it.each([
    [19901, 99],
    [20000, 0]
  ])('a coupon of %i paise leaves %i to pay online, which is refused before the gateway is called', async (value) => {
    const h = harness({
      deliveryEnabled: false,
      coupon: {
        id: 'coupon_flat',
        code: 'FLAT',
        type: CouponType.FLAT_AMOUNT_OFF,
        value,
        isActive: true,
        validFrom: new Date(0),
        validUntil: null,
        minOrderPaise: 0,
        maxUsesTotal: null,
        maxUsesPerUser: null,
        usesCount: 0
      }
    });
    await expect(h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      message: expect.stringContaining('₹1')
    });
    expect(h.razorpayCreateOrder).not.toHaveBeenCalled();
    expect(h.redisStore.size).toBe(0);
  });

  it('off: COD is refused with a stable code and nothing is written', async () => {
    const h = harness({ deliveryEnabled: false });
    await expect(
      h.service.createOrder('user_1', { shippingAddress: ADDRESS, paymentMode: 'COD' })
    ).rejects.toMatchObject({ code: 'DELIVERY_DISABLED', statusCode: 409 });
    expect(h.orders).toHaveLength(0);
  });

  it('off: the legacy POST /orders path stamps the order and charges no delivery', async () => {
    const h = harness({ deliveryEnabled: false });
    await h.service.createOrder('user_1', { shippingAddress: ADDRESS, paymentMode: 'PREPAID' });
    expect(h.orders[0]).toMatchObject({ deliveryEnabled: false, shippingCharge: 0, total: 20000 });
    expect(courierCharge).not.toHaveBeenCalled();
  });

  it('off: a local-delivery-only product can be bought from any pincode', async () => {
    const off = harness({ deliveryEnabled: false, localDeliveryOnly: true });
    await expect(off.service.prepareCheckout('user_1', { shippingAddress: ADDRESS })).resolves.toMatchObject({
      amount: 20000
    });
    const on = harness({ deliveryEnabled: true, localDeliveryOnly: true });
    await expect(on.service.prepareCheckout('user_1', { shippingAddress: ADDRESS })).rejects.toMatchObject({
      code: 'LOCAL_DELIVERY_ONLY_UNAVAILABLE'
    });
  });

  it('off: a FREE_SHIPPING coupon left on the cart is ignored, not used up', async () => {
    const h = harness({ deliveryEnabled: false, coupon: FREE_SHIPPING_COUPON });
    const prepared = await h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS });
    const session = JSON.parse(h.redisStore.get(prepared.checkoutSessionId) ?? '{}') as Record<string, unknown>;
    expect(session['couponId']).toBeNull();
  });

  it('on: the gate, the charge and COD work as before', async () => {
    const h = harness({ deliveryEnabled: true });
    await h.service.createOrder('user_1', { shippingAddress: ADDRESS, paymentMode: 'COD' });
    expect(h.orders[0]).toMatchObject({ deliveryEnabled: true, shippingCharge: 5000, total: 25000 });
    expect(courierGate).toHaveBeenCalled();
  });

  it('unreadable state means delivery stays on, and is logged', async () => {
    const h = harness({ deliveryEnabled: 'unreadable' });
    const prepared = await h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS });
    expect(prepared.amount).toBe(25000);
    expect(h.log.error).toHaveBeenCalled();
  });
});

describe('a session keeps the mode it was prepared with', () => {
  it('prepared ON, confirmed after the switch went off: the order still has delivery', async () => {
    const h = harness({ deliveryEnabled: true });
    const prepared = await h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS });
    h.switchState.value = false;
    await h.service.confirmPrepaid('user_1', { checkoutSessionId: prepared.checkoutSessionId, ...CONFIRM });
    expect(h.orders[0]).toMatchObject({
      deliveryEnabled: true,
      shippingCharge: 5000,
      shippingChargeQuotedPaise: 5000,
      total: 25000
    });
  });

  it('prepared OFF, confirmed after the switch came back on: the order has no delivery', async () => {
    const h = harness({ deliveryEnabled: false });
    const prepared = await h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS });
    h.switchState.value = true;
    await h.service.confirmPrepaid('user_1', { checkoutSessionId: prepared.checkoutSessionId, ...CONFIRM });
    expect(h.orders[0]).toMatchObject({ deliveryEnabled: false, shippingCharge: 0, total: 20000 });
  });

  it('a session stored before this release (no field) had delivery', async () => {
    const h = harness({ deliveryEnabled: true });
    const prepared = await h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS });
    const session = JSON.parse(h.redisStore.get(prepared.checkoutSessionId) ?? '{}') as Record<string, unknown>;
    delete session['deliveryEnabled'];
    h.redisStore.set(prepared.checkoutSessionId, JSON.stringify(session));
    h.switchState.value = false;
    await h.service.confirmPrepaid('user_1', { checkoutSessionId: prepared.checkoutSessionId, ...CONFIRM });
    expect(h.orders[0]).toMatchObject({ deliveryEnabled: true });
  });

  it('refuses to add a charge the customer was not shown when the switch came back on', async () => {
    const h = harness({ deliveryEnabled: true });
    await expect(
      h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS, shippingChargePaise: 0 })
    ).rejects.toMatchObject({ code: 'PRICE_CHANGED', statusCode: 409 });
    expect(h.razorpayCreateOrder).not.toHaveBeenCalled();
  });
});

describe("the merchant's own delivery charge while delivery is off", () => {
  it('is added to what Razorpay takes and saved on the order, with no courier involved', async () => {
    const h = harness({ deliveryEnabled: false, selfChargePaise: 6000 });
    const prepared = await h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS, shippingChargePaise: 6000 });
    // Exactly the merchant's figure: 200 + 60, no notification surcharge on top.
    expect(prepared.amount).toBe(26000);
    expect(h.razorpayCreateOrder).toHaveBeenCalledWith(expect.objectContaining({ amount: 26000 }));
    await h.service.confirmPrepaid('user_1', { checkoutSessionId: prepared.checkoutSessionId, ...CONFIRM });
    expect(h.orders[0]).toMatchObject({
      deliveryEnabled: false,
      subtotal: 20000,
      shippingCharge: 6000,
      total: 26000,
      status: OrderStatus.CONFIRMED
    });
    expect(h.orders[0]).not.toHaveProperty('selectedShippingProvider');
    expect(courierCharge).not.toHaveBeenCalled();
  });

  it('is applied on the legacy POST /orders path too', async () => {
    const h = harness({ deliveryEnabled: false, selfChargePaise: 6000 });
    await h.service.createOrder('user_1', { shippingAddress: ADDRESS, paymentMode: 'PREPAID' });
    expect(h.orders[0]).toMatchObject({ deliveryEnabled: false, shippingCharge: 6000, total: 26000 });
  });

  it('is ignored while delivery is on', async () => {
    const h = harness({ deliveryEnabled: true, selfChargePaise: 6000 });
    const prepared = await h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS });
    expect(prepared.amount).toBe(25000);
  });

  it.each([
    ['raised', 6000, 8000],
    ['lowered', 6000, 4000],
    ['removed', 6000, 0],
    ['set for the first time', 0, 6000]
  ])('asks the customer to review the total when the charge was %s meanwhile', async (_name, shown, now) => {
    const h = harness({ deliveryEnabled: false, selfChargePaise: now });
    await expect(
      h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS, shippingChargePaise: shown })
    ).rejects.toMatchObject({ code: 'PRICE_CHANGED', statusCode: 409 });
    expect(h.razorpayCreateOrder).not.toHaveBeenCalled();
  });

  it('an edit after the payment started does not change that order', async () => {
    const h = harness({ deliveryEnabled: false, selfChargePaise: 6000 });
    const prepared = await h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS, shippingChargePaise: 6000 });
    h.selfCharge.value = 9000;
    await h.service.confirmPrepaid('user_1', { checkoutSessionId: prepared.checkoutSessionId, ...CONFIRM });
    expect(h.orders[0]).toMatchObject({ shippingCharge: 6000, total: 26000 });
  });
});

describe('an existing order follows its own stamp', () => {
  function withOrder(order: Record<string, unknown>, liveSwitch: boolean) {
    const row = { id: 'order_1', userId: 'user_1', shipment: null, payment: null, items: [], ...order };
    const prisma: Record<string, unknown> = {
      deliveryModeState: { findUnique: async () => ({ deliveryEnabled: liveSwitch }) },
      storeSettings: { findUnique: async () => ({ pickupPincode: '500001', returnsEnabled: true }) },
      $queryRaw: async () => [],
      order: { findUnique: async () => row, findFirst: async () => row },
      shipment: {
        findFirst: async () => null,
        findUnique: async () => ({ id: 'shipment_1', orderId: 'order_1', status: 'PENDING', awbNumber: 'AWB1', order: row })
      },
      returnRequest: { findFirst: async () => ({ id: 'open_return' }) }
    };
    prisma['$transaction'] = async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma);
    return new OrdersService({
      prisma,
      log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
      queues: {},
      redis: {}
    } as unknown as FastifyInstance);
  }

  const actions: Array<[string, (service: OrdersService) => Promise<unknown>]> = [
    ['ship', (s) => s.adminShipOrder('order_1')],
    ['attach AWB', (s) => s.adminAttachAwb('order_1', { awbNumber: 'AWB1' })],
    ['schedule pickup', (s) => s.adminSchedulePickup('order_1')],
    ['print label', (s) => s.adminPrintLabel('order_1')],
    ['check courier', (s) => s.adminSyncShipmentStatus('shipment_1')],
    ...([OrderStatus.PROCESSING, OrderStatus.SHIPPED, OrderStatus.OUT_FOR_DELIVERY, OrderStatus.DELIVERED] as const).map(
      (status): [string, (service: OrdersService) => Promise<unknown>] => [
        `set status ${status}`,
        (s) => s.adminUpdateOrderStatus('order_1', { status })
      ]
    ),
    ['resend a shipping message', (s) => s.adminRetriggerNotification('order_1', { template: 'OrderShipped' })],
    [
      'customer return request',
      (s) =>
        s.createReturnRequest('user_1', 'order_1', { items: [{ orderItemId: 'oi_1', quantity: 1 }], reason: 'Damaged' })
    ]
  ];

  const codeOf = async (run: Promise<unknown>): Promise<string | undefined> => {
    try {
      await run;
      return undefined;
    } catch (error) {
      return (error as { code?: string }).code;
    }
  };

  it.each(actions)('refuses "%s" on an order placed without delivery, even with the switch back on', async (_name, run) => {
    const service = withOrder({ status: OrderStatus.CONFIRMED, deliveryEnabled: false, paymentMode: 'PREPAID' }, true);
    expect(await codeOf(run(service))).toBe('DELIVERY_DISABLED');
  });

  it.each(actions)('does not refuse "%s" for delivery reasons on an older order after the switch went off', async (_name, run) => {
    const service = withOrder({ status: OrderStatus.CONFIRMED, deliveryEnabled: true, paymentMode: 'COD' }, false);
    // These minimal rows stop later for other reasons; the delivery refusal must not be one.
    expect(await codeOf(run(service))).not.toBe('DELIVERY_DISABLED');
  });

  it.each([OrderStatus.CANCELLED, OrderStatus.REFUNDED])('still lets the merchant move it to %s', async (status) => {
    const service = withOrder({ status: OrderStatus.CONFIRMED, deliveryEnabled: false, paymentMode: 'PREPAID' }, false);
    expect(await codeOf(service.adminUpdateOrderStatus('order_1', { status }))).not.toBe('DELIVERY_DISABLED');
  });
});

describe('deliveryEnabled reaches the client', () => {
  it('is not stripped by the customer order schema', async () => {
    const h = harness({ deliveryEnabled: false });
    const prepared = await h.service.prepareCheckout('user_1', { shippingAddress: ADDRESS });
    const order = await h.service.confirmPrepaid('user_1', {
      checkoutSessionId: prepared.checkoutSessionId,
      ...CONFIRM
    });
    const app = Fastify();
    app.get('/order/:id', { schema: { response: { 200: getMyOrderByIdSchema.response[200] } } }, async () => order);
    const response = await app.inject({ url: '/order/1' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ deliveryEnabled: false, shippingCharge: 0 });
    await app.close();
  });
});
