import { createHmac } from 'node:crypto';
import { OrderStatus, PaymentStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ABANDONED_REQUEST_AFTER_MS } from '@common/idempotency/idempotency';
import { RazorpayAdapter } from '@modules/payments/adapters/razorpay.adapter';
import { OrdersService, findStaleCartPrices } from './orders.service';

type ServiceDeps = ConstructorParameters<typeof OrdersService>[0];

function serializedOrder(overrides?: Partial<Record<string, unknown>>) {
  const now = new Date();
  return {
    id: 'order_1',
    orderNumber: 'ORD-ABC123',
    userId: 'user_1',
    status: OrderStatus.CONFIRMED,
    paymentMode: 'PREPAID',
    shippingAddress: {
      fullName: 'Test User',
      phone: '9999999999',
      line1: 'Line 1',
      city: 'City',
      state: 'State',
      pincode: '560001'
    },
    subtotal: 10000,
    shippingCharge: 0,
    discountAmount: 1000,
    total: 9000,
    notes: null,
    createdAt: now,
    updatedAt: now,
    items: [],
    statusHistory: [],
    payment: null,
    shipment: null,
    invoice: null,
    couponUsages: [],
    ...overrides
  };
}

const session = {
  userId: 'user_1',
  cartId: 'cart_1',
  addressId: null,
  shippingAddress: {
    fullName: 'Test User',
    phone: '9999999999',
    line1: 'Line 1',
    city: 'City',
    state: 'State',
    pincode: '560001'
  },
  notes: null,
  subtotal: 10000,
  shippingCharge: 0,
  discountAmount: 1000,
  total: 9000,
  couponId: 'coupon_1',
  razorpayOrderId: 'order_rzp_1',
  items: [
    {
      variantId: 'variant_1',
      productName: 'Rice',
      variantName: '1kg',
      sku: 'RICE-1',
      quantity: 1,
      unitPrice: 10000,
      totalPrice: 10000,
      weightGrams: 1000
    }
  ]
};

function buildConfirmPrepaidHarness(couponRow: {
  usesCount: number;
  maxUsesTotal: number | null;
  maxUsesPerUser: number | null;
}) {
  const outboxCreate = vi.fn().mockResolvedValue(undefined);
  const topLevelOutboxCreate = vi.fn().mockResolvedValue(undefined);
  const orderUpdate = vi.fn().mockResolvedValue(undefined);
  const historyCreate = vi.fn().mockResolvedValue(undefined);
  const couponUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
  const redisDel = vi.fn().mockResolvedValue(1);
  let finalStatus: OrderStatus = OrderStatus.CONFIRMED;
  orderUpdate.mockImplementation(async (args: { data: { status: OrderStatus } }) => {
    finalStatus = args.data.status;
  });

  const tx = {
    coupon: {
      findUnique: vi.fn().mockResolvedValue({ id: 'coupon_1', ...couponRow }),
      updateMany: couponUpdateMany
    },
    couponUsage: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue(undefined),
      count: vi.fn().mockResolvedValue(0)
    },
    order: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: 'order_1' }),
      update: orderUpdate,
      findUniqueOrThrow: vi.fn(async () => serializedOrder({ status: finalStatus }))
    },
    payment: { create: vi.fn().mockResolvedValue(undefined) },
    orderItem: { create: vi.fn().mockResolvedValue(undefined) },
    orderStatusHistory: { create: historyCreate },
    cartItem: {
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 })
    },
    cart: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findFirst: vi.fn().mockResolvedValue(null)
    },
    outboxMessage: { create: outboxCreate }
  };

  const service = new OrdersService({
    log: { warn: vi.fn(), error: vi.fn() },
    redis: {
      get: vi.fn().mockResolvedValue(JSON.stringify(session)),
      set: vi.fn().mockResolvedValue('OK'),
      del: redisDel
    },
    prisma: {
      payment: { findFirst: vi.fn().mockResolvedValue(null) },
      user: { findUnique: vi.fn().mockResolvedValue({ email: null, phone: null }) },
      outboxMessage: { create: topLevelOutboxCreate },
      $transaction: <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx)
    },
    queues: {},
    checkoutRisk: { assertInitiatePaymentAllowed: vi.fn() }
  } as unknown as ServiceDeps);

  (service as unknown as { razorpayAdapter: { verifyPaymentSignature: () => boolean } }).razorpayAdapter = {
    verifyPaymentSignature: () => true
  };

  return { service, tx, outboxCreate, topLevelOutboxCreate, orderUpdate, historyCreate, couponUpdateMany, redisDel };
}

const confirmInput = {
  checkoutSessionId: 'checkout:session:abc',
  razorpayOrderId: 'order_rzp_1',
  razorpayPaymentId: 'pay_1',
  razorpaySignature: 'sig'
};

describe('OrdersService confirmPrepaid money safety', () => {
  it('writes the process-order-update outbox row inside the order transaction', async () => {
    const h = buildConfirmPrepaidHarness({ usesCount: 1, maxUsesTotal: 10, maxUsesPerUser: null });

    const result = await h.service.confirmPrepaid('user_1', confirmInput);

    expect(result).toMatchObject({ status: OrderStatus.CONFIRMED });
    expect(h.outboxCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        queueName: 'orderProcessing',
        jobName: 'process-order-update',
        // Distinct from the webhook producer's id, or BullMQ would drop one of the two jobs.
        jobId: 'process-order-update-prepaid-confirmed-order_1',
        payload: expect.objectContaining({ orderId: 'order_1', triggeredBy: 'PREPAID_CONFIRMED' })
      })
    });
    // Never via the separate, after-commit outbox insert.
    expect(h.topLevelOutboxCreate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ jobName: 'process-order-update' }) })
    );
    expect(h.redisDel).toHaveBeenCalledWith('checkout:session:abc');
  });

  it('keeps the confirmation lock when something fails after the order committed', async () => {
    const h = buildConfirmPrepaidHarness({ usesCount: 1, maxUsesTotal: 10, maxUsesPerUser: null });
    vi.spyOn(h.service as unknown as { enqueueAnalyticsEvent: () => Promise<void> }, 'enqueueAnalyticsEvent')
      .mockRejectedValue(new Error('post-commit failure'));

    await expect(h.service.confirmPrepaid('user_1', confirmInput)).rejects.toThrow('post-commit failure');

    expect(h.tx.order.create).toHaveBeenCalledTimes(1);
    expect(h.redisDel).not.toHaveBeenCalledWith(expect.stringContaining('rzp:confirm-prepaid'));
  });

  it('lets the confirmation lock lapse before an unfinished request may be run again', async () => {
    const h = buildConfirmPrepaidHarness({ usesCount: 1, maxUsesTotal: 10, maxUsesPerUser: null });
    const { redis } = (h.service as unknown as { fastify: { redis: { set: ReturnType<typeof vi.fn> } } }).fastify;

    await h.service.confirmPrepaid('user_1', confirmInput);

    const lock = redis.set.mock.calls.find(([key]) => String(key).includes('rzp:confirm-prepaid'));
    expect(lock?.[2]).toBe('EX');
    expect(Number(lock?.[3]) * 1000).toBeLessThan(ABANDONED_REQUEST_AFTER_MS);
  });

  it('releases the confirmation lock when the order did not commit, so the customer can retry', async () => {
    const h = buildConfirmPrepaidHarness({ usesCount: 1, maxUsesTotal: 10, maxUsesPerUser: null });
    h.tx.order.create.mockRejectedValue(new Error('db down'));

    await expect(h.service.confirmPrepaid('user_1', confirmInput)).rejects.toThrow('db down');

    expect(h.redisDel).toHaveBeenCalledWith(expect.stringContaining('rzp:confirm-prepaid'));
  });

  it('says "still running" while another confirmation holds the lock, so the customer keeps the key', async () => {
    const h = buildConfirmPrepaidHarness({ usesCount: 1, maxUsesTotal: 10, maxUsesPerUser: null });
    const { redis } = (h.service as unknown as { fastify: { redis: { set: ReturnType<typeof vi.fn> } } }).fastify;
    redis.set.mockResolvedValue(null);

    await expect(h.service.confirmPrepaid('user_1', confirmInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
      details: { hintKey: 'request_in_progress', retryable: true }
    });
    expect(h.tx.order.create).not.toHaveBeenCalled();
  });

  it('does not throw when the coupon cap was reached after capture: cancels and queues a full refund', async () => {
    const h = buildConfirmPrepaidHarness({ usesCount: 5, maxUsesTotal: 5, maxUsesPerUser: null });

    const result = await h.service.confirmPrepaid('user_1', confirmInput);

    expect(result).toMatchObject({ status: OrderStatus.CANCELLED });
    expect(h.couponUpdateMany).not.toHaveBeenCalled();
    expect(h.orderUpdate).toHaveBeenCalledWith({ where: { id: 'order_1' }, data: { status: OrderStatus.CANCELLED } });
    expect(h.outboxCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        queueName: 'refunds',
        jobName: 'initiate-razorpay-refund',
        payload: expect.objectContaining({ orderId: 'order_1', initiatedBy: 'SYSTEM' })
      })
    });
    expect(h.outboxCreate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ jobName: 'process-order-update' }) })
    );
  });

  it('cancels and refunds when the per-user coupon allowance was used by a parallel session', async () => {
    const h = buildConfirmPrepaidHarness({ usesCount: 1, maxUsesTotal: null, maxUsesPerUser: 1 });
    h.tx.couponUsage.count.mockResolvedValue(1);

    const result = await h.service.confirmPrepaid('user_1', confirmInput);

    expect(result).toMatchObject({ status: OrderStatus.CANCELLED });
    expect(h.couponUpdateMany).not.toHaveBeenCalled();
  });

  it('leaves in the cart whatever was added while the payment window was open', async () => {
    const h = buildConfirmPrepaidHarness({ usesCount: 1, maxUsesTotal: 10, maxUsesPerUser: null });
    // Paid for 1 x variant_1; since then the customer raised it to 3 and added variant_2.
    let cart = [
      { cartId: 'cart_1', variantId: 'variant_1', quantity: 3 },
      { cartId: 'cart_1', variantId: 'variant_2', quantity: 2 }
    ];
    type LineFilter = { cartId: string; variantId?: string; quantity?: { lte?: number; gt?: number } };
    const matches = (where: LineFilter) => (row: (typeof cart)[number]) =>
      row.cartId === where.cartId &&
      (where.variantId === undefined || row.variantId === where.variantId) &&
      (where.quantity?.lte === undefined || row.quantity <= where.quantity.lte) &&
      (where.quantity?.gt === undefined || row.quantity > where.quantity.gt);
    h.tx.cartItem.deleteMany.mockImplementation(async ({ where }: { where: LineFilter }) => {
      const before = cart.length;
      cart = cart.filter((row) => !matches(where)(row));
      return { count: before - cart.length };
    });
    h.tx.cartItem.updateMany.mockImplementation(
      async ({ where, data }: { where: LineFilter; data: { quantity: { decrement: number } } }) => {
        const rows = cart.filter(matches(where));
        rows.forEach((row) => (row.quantity -= data.quantity.decrement));
        return { count: rows.length };
      }
    );

    await h.service.confirmPrepaid('user_1', confirmInput);

    expect(cart).toEqual([
      { cartId: 'cart_1', variantId: 'variant_1', quantity: 2 },
      { cartId: 'cart_1', variantId: 'variant_2', quantity: 2 }
    ]);
    // Only the coupon that was redeemed is taken off, not one applied to the new items.
    expect(h.tx.cart.updateMany).toHaveBeenCalledWith({
      where: { id: 'cart_1', couponId: 'coupon_1' },
      data: { couponId: null }
    });
  });

  it('returns the already-materialised order for a replayed confirmation, whatever its status', async () => {
    const h = buildConfirmPrepaidHarness({ usesCount: 0, maxUsesTotal: null, maxUsesPerUser: null });
    const fastify = (h.service as unknown as { fastify: { prisma: { payment: { findFirst: ReturnType<typeof vi.fn> } } } }).fastify;
    fastify.prisma.payment.findFirst.mockResolvedValue({ order: serializedOrder({ status: OrderStatus.CANCELLED }) });

    const result = await h.service.confirmPrepaid('user_1', confirmInput);

    expect(result).toMatchObject({ status: OrderStatus.CANCELLED });
    expect(h.tx.order.create).not.toHaveBeenCalled();
  });
});

/** The gateway's own signature check, with a key of this test. */
const KEY_SECRET = 'test-key-secret';
const realSignatureCheck = () => new RazorpayAdapter('rzp_test_key', KEY_SECRET, 'webhook-secret');
const signatureFor = (razorpayOrderId: string, razorpayPaymentId: string) =>
  createHmac('sha256', KEY_SECRET).update(`${razorpayOrderId}|${razorpayPaymentId}`).digest('hex');

describe('OrdersService confirmPrepaid stores an order only for the payment of its own checkout', () => {
  const signedInput = { ...confirmInput, razorpaySignature: signatureFor('order_rzp_1', 'pay_1') };
  const build = () => {
    const h = buildConfirmPrepaidHarness({ usesCount: 1, maxUsesTotal: 10, maxUsesPerUser: null });
    Object.assign(h.service, { razorpayAdapter: realSignatureCheck() });
    return h;
  };

  it.each([
    [
      'the signature is of another payment',
      'user_1',
      { ...signedInput, razorpaySignature: signatureFor('order_rzp_1', 'pay_2') },
      { code: 'PAYMENT_VERIFICATION_FAILED', statusCode: 401 }
    ],
    ['the checkout is of another customer', 'user_2', signedInput, { code: 'FORBIDDEN', statusCode: 403 }],
    [
      'the payment is for another Razorpay order',
      'user_1',
      {
        ...confirmInput,
        razorpayOrderId: 'order_rzp_cheaper',
        razorpaySignature: signatureFor('order_rzp_cheaper', 'pay_1')
      },
      { code: 'VALIDATION_ERROR', statusCode: 400 }
    ]
  ])('refuses when %s', async (_name, userId, input, refusal) => {
    const h = build();
    await expect(h.service.confirmPrepaid(userId, input)).rejects.toMatchObject(refusal);
    expect(h.tx.order.create).not.toHaveBeenCalled();
    expect(h.tx.payment.create).not.toHaveBeenCalled();
    // The customer can still confirm this checkout with the right payment.
    expect(h.redisDel).not.toHaveBeenCalled();
  });

  it('stores it when payment, customer and signature belong to the checkout', async () => {
    const h = build();
    await expect(h.service.confirmPrepaid('user_1', signedInput)).resolves.toMatchObject({ status: OrderStatus.CONFIRMED });
    expect(h.tx.order.create).toHaveBeenCalledTimes(1);
  });
});

describe('OrdersService verifyPayment', () => {
  const build = () => {
    const outboxCreate = vi.fn().mockResolvedValue(undefined);
    const redisSet = vi.fn().mockResolvedValue('OK');
    const service = new OrdersService({
      log: { warn: vi.fn(), error: vi.fn() },
      redis: { set: redisSet, del: vi.fn() },
      prisma: {
        order: {
          findFirst: vi.fn().mockResolvedValue({
            id: 'order_1',
            userId: 'user_1',
            status: OrderStatus.PENDING_PAYMENT,
            payment: { providerOrderId: 'order_rzp_1', providerPaymentId: null, status: PaymentStatus.CREATED }
          })
        },
        outboxMessage: { create: outboxCreate }
      },
      queues: {},
      checkoutRisk: {}
    } as unknown as ServiceDeps);
    Object.assign(service, { razorpayAdapter: realSignatureCheck() });
    return { service, outboxCreate, redisSet };
  };
  const input = { orderId: 'order_1', razorpayPaymentId: 'pay_1' };

  it('queues nothing when the signature is not of this order and payment', async () => {
    const h = build();
    await expect(
      h.service.verifyPayment('user_1', { ...input, razorpaySignature: signatureFor('order_rzp_other', 'pay_1') })
    ).rejects.toMatchObject({ code: 'PAYMENT_VERIFICATION_FAILED', statusCode: 401 });
    expect(h.outboxCreate).not.toHaveBeenCalled();
    expect(h.redisSet).not.toHaveBeenCalled();
  });

  it('queues the confirmation when it is', async () => {
    const h = build();
    await h.service.verifyPayment('user_1', { ...input, razorpaySignature: signatureFor('order_rzp_1', 'pay_1') });
    expect(h.outboxCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ queueName: 'orderProcessing', jobName: 'deduct-inventory' })
    });
  });
});

describe('OrdersService initiatePayment reuses the live Razorpay order', () => {
  function build(payment: Record<string, unknown> | null, total = 9000) {
    const createOrder = vi.fn().mockResolvedValue({ providerOrderId: 'order_rzp_new', amount: 9000, currency: 'INR' });
    const paymentUpdate = vi.fn().mockResolvedValue({ count: 1 });
    const service = new OrdersService({
      log: { error: vi.fn() },
      prisma: {
        order: {
          findFirst: vi.fn().mockResolvedValue({
            id: 'order_1',
            userId: 'user_1',
            orderNumber: 'ORD-ABC123',
            paymentMode: 'PREPAID',
            status: OrderStatus.PENDING_PAYMENT,
            total,
            payment
          })
        },
        payment: {
          updateMany: paymentUpdate,
          findUniqueOrThrow: async () => ({ ...payment, status: PaymentStatus.CREATED })
        }
      },
      queues: { analytics: { add: vi.fn() } },
      checkoutRisk: { assertInitiatePaymentAllowed: vi.fn().mockResolvedValue(undefined) }
    } as unknown as ServiceDeps);
    (service as unknown as { razorpayAdapter: { createOrder: typeof createOrder } }).razorpayAdapter = { createOrder };
    return { service, createOrder, paymentUpdate };
  }

  const existingPayment = {
    id: 'payment_1',
    provider: 'RAZORPAY',
    providerOrderId: 'order_rzp_first',
    amount: 9000,
    currency: 'INR'
  };

  it('returns the existing order_id instead of orphaning it (double click / second tab / retry)', async () => {
    const h = build({ ...existingPayment, status: PaymentStatus.CREATED });

    const result = await h.service.initiatePayment('user_1', { orderId: 'order_1' });

    expect(result).toMatchObject({ providerOrderId: 'order_rzp_first', amount: 9000 });
    expect(h.createOrder).not.toHaveBeenCalled();
    expect(h.paymentUpdate).not.toHaveBeenCalled();
  });

  it('reuses the order_id after a failed attempt and resets the payment to CREATED', async () => {
    const h = build({ ...existingPayment, status: PaymentStatus.FAILED });

    const result = await h.service.initiatePayment('user_1', { orderId: 'order_1' });

    expect(result).toMatchObject({ providerOrderId: 'order_rzp_first' });
    expect(h.paymentUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'payment_1', status: PaymentStatus.FAILED },
      data: { status: PaymentStatus.CREATED }
    });
    expect(h.createOrder).not.toHaveBeenCalled();
  });

  it('refuses an online total under one rupee before the gateway is called', async () => {
    const h = build(null, 99);
    await expect(h.service.initiatePayment('user_1', { orderId: 'order_1' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 400
    });
    expect(h.createOrder).not.toHaveBeenCalled();
  });

  it.each([PaymentStatus.CAPTURED, PaymentStatus.PARTIALLY_REFUNDED, PaymentStatus.REFUNDED])(
    'asks for no second payment when the first one is %s',
    async (status) => {
      const h = build({ ...existingPayment, amount: 12000, status });
      await expect(h.service.initiatePayment('user_1', { orderId: 'order_1' })).rejects.toMatchObject({
        code: 'ORDER_PAYMENT_CAPTURED',
        statusCode: 409
      });
      expect(h.createOrder).not.toHaveBeenCalled();
      expect(h.paymentUpdate).not.toHaveBeenCalled();
    }
  );

  it('issues a new Razorpay order when the amount changed', async () => {
    const h = build({ ...existingPayment, amount: 12000, status: PaymentStatus.CREATED });

    const result = await h.service.initiatePayment('user_1', { orderId: 'order_1' });

    expect(h.createOrder).toHaveBeenCalledOnce();
    expect(h.paymentUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'payment_1', status: { in: [PaymentStatus.CREATED, PaymentStatus.FAILED] } },
      data: expect.objectContaining({ providerOrderId: 'order_rzp_new', status: PaymentStatus.CREATED })
    });
    expect(result).toMatchObject({ providerOrderId: 'order_rzp_new' });
  });
});

describe('findStaleCartPrices', () => {
  it('flags lines whose add-time snapshot differs from the live variant price', () => {
    expect(
      findStaleCartPrices([
        { id: 'ci_1', variantId: 'v1', priceSnapshot: 8000, variant: { price: 10000 } },
        { id: 'ci_2', variantId: 'v2', priceSnapshot: 5000, variant: { price: 5000 } },
        { id: 'ci_3', variantId: 'v3', priceSnapshot: 7000, variant: { price: 6500 } }
      ])
    ).toEqual([
      { cartItemId: 'ci_1', variantId: 'v1', previousPricePaise: 8000, currentPricePaise: 10000 },
      { cartItemId: 'ci_3', variantId: 'v3', previousPricePaise: 7000, currentPricePaise: 6500 }
    ]);
  });
});

describe('OrdersService prepareCheckout guards', () => {
  function buildPrepare(cartItems: unknown[], reservedByOthers: number) {
    const cartItemUpdate = vi.fn().mockResolvedValue(undefined);
    const createOrder = vi.fn();
    const service = new OrdersService({
      log: { error: vi.fn() },
      prisma: {
        address: { findFirst: vi.fn() },
        cart: { findFirst: vi.fn().mockResolvedValue({ id: 'cart_1', coupon: null, reservations: [], items: cartItems }) },
        cartItem: { updateMany: cartItemUpdate },
        cartReservation: { aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: reservedByOthers } }) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ minOrderValuePaise: 0 }) },
        pincodeServiceability: { findFirst: vi.fn() }
      },
      checkoutRisk: { assertInitiatePaymentAllowed: vi.fn() }
    } as unknown as ServiceDeps);
    (service as unknown as { razorpayAdapter: { createOrder: typeof createOrder } }).razorpayAdapter = { createOrder };
    return { service, cartItemUpdate, createOrder };
  }

  const line = (priceSnapshot: number, price: number, stock: number) => ({
    id: 'ci_1',
    variantId: 'variant_1',
    quantity: 1,
    priceSnapshot,
    variant: {
      id: 'variant_1',
      name: '1kg',
      sku: 'RICE-1',
      price,
      isActive: true,
      inventory: { quantity: stock },
      product: { categoryId: 'cat_1', name: 'Rice', isActive: true, isLocalDeliveryOnly: false }
    }
  });

  const shippingAddress = {
    fullName: 'Test User',
    phone: '9999999999',
    line1: 'Line 1',
    city: 'City',
    state: 'State',
    pincode: '560001'
  };

  async function withServiceablePincode<T>(run: () => Promise<T>): Promise<T> {
    const { CartService } = await import('../cart/cart.service');
    const spy = vi
      .spyOn(CartService.prototype, 'checkPincodeServiceability')
      .mockResolvedValue({ serviceable: true } as Awaited<ReturnType<typeof CartService.prototype.checkPincodeServiceability>>);
    try {
      return await run();
    } finally {
      spy.mockRestore();
    }
  }

  it('rejects with PRICE_CHANGED and re-prices the cart before any Razorpay order is created', async () => {
    const h = buildPrepare([line(8000, 10000, 5)], 0);

    await withServiceablePincode(async () => {
      await expect(h.service.prepareCheckout('user_1', { shippingAddress })).rejects.toMatchObject({
        code: 'PRICE_CHANGED',
        statusCode: 409,
        details: { items: [{ variantId: 'variant_1', previousPricePaise: 8000, currentPricePaise: 10000 }] }
      });
    });

    expect(h.cartItemUpdate).toHaveBeenCalledWith({ where: { id: 'ci_1' }, data: { priceSnapshot: 10000 } });
    expect(h.createOrder).not.toHaveBeenCalled();
  });

  it('counts other carts’ live reservations against available stock (no double sale of the last unit)', async () => {
    const h = buildPrepare([line(10000, 10000, 1)], 1);

    await withServiceablePincode(async () => {
      await expect(h.service.prepareCheckout('user_1', { shippingAddress })).rejects.toMatchObject({
        code: 'INSUFFICIENT_STOCK'
      });
    });

    expect(h.createOrder).not.toHaveBeenCalled();
  });
});

describe('OrdersService confirmPrepaid after the session is gone', () => {
  function buildRepeat(opts: { signatureValid?: boolean; order: Record<string, unknown> | null }) {
    const findFirst = vi.fn().mockResolvedValue(opts.order ? { order: opts.order } : null);
    const service = new OrdersService({
      log: { warn: vi.fn(), error: vi.fn() },
      redis: { get: vi.fn().mockResolvedValue(null) },
      prisma: { payment: { findFirst } },
      queues: {},
      checkoutRisk: {}
    } as unknown as ServiceDeps);
    const verifyPaymentSignature = vi.fn(() => opts.signatureValid ?? true);
    Object.assign(service, { razorpayAdapter: { verifyPaymentSignature } });
    return { service, findFirst, verifyPaymentSignature };
  }

  it('returns the order that the first confirmation created', async () => {
    const h = buildRepeat({ order: serializedOrder() });
    const result = await h.service.confirmPrepaid('user_1', confirmInput);
    expect(result).toMatchObject({ id: 'order_1', status: OrderStatus.CONFIRMED });
    expect(h.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { providerOrderId: 'order_rzp_1' } }));
    expect(h.verifyPaymentSignature).toHaveBeenCalledWith({
      providerOrderId: 'order_rzp_1',
      providerPaymentId: 'pay_1',
      signature: 'sig'
    });
  });

  it.each([
    ['there is no order for the payment', { order: null }],
    ['the order is of another customer', { order: serializedOrder({ userId: 'user_2' }) }],
    ['the signature does not match', { order: serializedOrder(), signatureValid: false }]
  ])('reports an expired session when %s', async (_name, opts) => {
    const h = buildRepeat(opts);
    await expect(h.service.confirmPrepaid('user_1', confirmInput)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      statusCode: 404
    });
  });
});
