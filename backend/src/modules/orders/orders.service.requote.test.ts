import Fastify from 'fastify';
import { CouponType, OrderStatus, PaymentStatus } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateStorefrontCouponsCache } from '@common/coupons/coupons-feature';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { standardErrorResponses } from '@common/errors/error-response.schema';
import { CartService } from '@modules/cart/cart.service';
import { OrdersService } from './orders.service';

type ServiceDeps = ConstructorParameters<typeof OrdersService>[0];

const shippingAddress = {
  fullName: 'Test User',
  phone: '9999999999',
  line1: 'Line 1',
  city: 'City',
  state: 'State',
  pincode: '560001'
};

const expiredCoupon = {
  id: 'coupon_1',
  code: 'DIWALI',
  type: CouponType.PERCENTAGE_OFF as CouponType,
  value: 10,
  minOrderPaise: 0,
  maxUsesTotal: null,
  maxUsesPerUser: null,
  usesCount: 0,
  isActive: true,
  validFrom: new Date('2020-01-01T00:00:00.000Z'),
  validUntil: new Date('2020-02-01T00:00:00.000Z'),
  applicableTo: null
};

const HOUR = 60 * 60 * 1000;
const liveCoupon = { ...expiredCoupon, validUntil: new Date(Date.now() + 24 * HOUR) };

type Reservation = { variantId: string; quantity: number; expiresAt: Date };

function buildCheckout(opts: { coupon?: typeof expiredCoupon | null; reservations?: Reservation[] } = {}) {
  const cart = {
    id: 'cart_1',
    userId: 'user_1',
    couponId: opts.coupon?.id ?? null,
    coupon: opts.coupon ?? null,
    reservations: opts.reservations ?? [],
    items: [
      {
        id: 'ci_1',
        variantId: 'variant_1',
        quantity: 2,
        priceSnapshot: 10000,
        variant: {
          id: 'variant_1',
          name: '1kg',
          sku: 'RICE-1',
          price: 10000,
          productId: 'product_1',
          isActive: true,
          inventory: { quantity: 5 },
          product: { categoryId: 'cat_1', name: 'Rice', isActive: true, isLocalDeliveryOnly: false }
        }
      }
    ]
  };
  const cache = new Map<string, string>();
  let inTransaction = false;
  const createProviderOrder = vi
    .fn()
    .mockImplementation(async ({ amount }: { amount: number }) => ({ providerOrderId: 'order_rzp', amount, currency: 'INR' }));
  const orderCreate = vi.fn();
  const prisma = {
    cart: {
      findFirst: vi.fn(async () => cart),
      findUnique: vi.fn(async () => cart),
      updateMany: vi.fn(async ({ where }: { where: { couponId: string } }) => {
        const matched = cart.couponId === where.couponId;
        if (matched) Object.assign(cart, { couponId: null, coupon: null });
        return { count: matched ? 1 : 0 };
      })
    },
    order: { count: vi.fn().mockResolvedValue(0), findUnique: vi.fn().mockResolvedValue(null), create: orderCreate },
    couponUsage: { count: vi.fn().mockResolvedValue(0) },
    $queryRaw: vi.fn().mockResolvedValue([]),
    inventory: {
      findUnique: vi.fn().mockResolvedValue({ quantity: 5 }),
      findMany: vi.fn(async () => cart.items.map(({ variantId, variant }) => ({ variantId, quantity: variant.inventory.quantity })))
    },
    cartReservation: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: null } }),
      upsert: vi.fn().mockResolvedValue(undefined)
    },
    outboxMessage: { create: vi.fn().mockResolvedValue(undefined) },
    storeSettings: { findUnique: vi.fn().mockResolvedValue({ minOrderValuePaise: 0, couponsEnabled: true }) }
  };
  const service = new OrdersService({
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    prisma: {
      ...prisma,
      $transaction: async (fn: (tx: typeof prisma) => Promise<unknown>) => {
        inTransaction = true;
        return fn(prisma).finally(() => (inTransaction = false));
      }
    },
    redis: {
      get: async (key: string) => cache.get(key) ?? null,
      set: async (key: string, value: string) => void cache.set(key, value),
      del: async (key: string) => Number(cache.delete(key))
    },
    queues: {},
    checkoutRisk: { assertInitiatePaymentAllowed: vi.fn() }
  } as unknown as ServiceDeps);
  Object.assign(service, { razorpayAdapter: { createOrder: createProviderOrder } });
  return { service, cart, cache, prisma, createProviderOrder, orderCreate, inTransaction: () => inTransaction };
}

describe('checkout refuses a total the customer has not seen', () => {
  beforeEach(() => {
    invalidateStorefrontCouponsCache();
    vi.spyOn(CartService.prototype, 'checkPincodeServiceability').mockResolvedValue({
      pincode: '560001',
      serviceable: true
    } as Awaited<ReturnType<CartService['checkPincodeServiceability']>>);
    vi.spyOn(CartService.prototype, 'getLocalDeliveryQuoteForCheckout').mockResolvedValue({
      provider: 'LOCAL',
      shippingChargePaise: 4000,
      estimatedDays: 1
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    invalidateStorefrontCouponsCache();
  });

  it('prepaid: a coupon that expired since pricing is removed and reported as PRICE_CHANGED', async () => {
    const h = buildCheckout({ coupon: expiredCoupon });

    await expect(h.service.prepareCheckout('user_1', { shippingAddress })).rejects.toMatchObject({
      code: 'PRICE_CHANGED',
      statusCode: 409,
      details: { items: [] }
    });
    expect(h.createProviderOrder).not.toHaveBeenCalled();

    // The customer reviews the new total and pays the full price.
    await expect(h.service.prepareCheckout('user_1', { shippingAddress })).resolves.toMatchObject({ amount: 24000 });
  });

  it('COD: a coupon that expired since pricing is removed and reported as PRICE_CHANGED', async () => {
    const h = buildCheckout({ coupon: expiredCoupon });

    await expect(
      h.service.createOrder('user_1', { shippingAddress, paymentMode: 'COD' })
    ).rejects.toMatchObject({ code: 'PRICE_CHANGED', statusCode: 409 });

    expect(h.cart.couponId).toBeNull();
    expect(h.orderCreate).not.toHaveBeenCalled();
  });

  it('keeps the coupon when the check fails for a technical reason', async () => {
    const h = buildCheckout({ coupon: liveCoupon });
    h.prisma.order.count.mockRejectedValue(new Error('connection reset'));

    await expect(h.service.prepareCheckout('user_1', { shippingAddress })).rejects.toThrow('connection reset');
    expect(h.cart.couponId).toBe('coupon_1');
  });

  it.each(['PREPAID', 'COD'] as const)('%s: a moved delivery charge is reported once, then accepted', async (mode) => {
    const h = buildCheckout();
    const key = `shipping:quote:user_1:560001:${mode}`;
    h.cache.set(key, JSON.stringify({ cartId: 'cart_1', provider: 'DELHIVERY', shippingChargePaise: 9000 }));
    const reached = new Error('order written');
    h.orderCreate.mockRejectedValue(reached);
    h.prisma.storeSettings.findUnique.mockResolvedValue({
      minOrderValuePaise: 0,
      couponsEnabled: true,
      isCodEnabled: true
    });
    const submit = () =>
      mode === 'COD'
        ? h.service.createOrder('user_1', { shippingAddress, paymentMode: 'COD' })
        : h.service.prepareCheckout('user_1', { shippingAddress });

    await expect(submit()).rejects.toMatchObject({ code: 'PRICE_CHANGED', statusCode: 409 });
    expect(h.createProviderOrder).not.toHaveBeenCalled();
    expect(h.orderCreate).not.toHaveBeenCalled();

    if (mode === 'COD') {
      await expect(submit()).rejects.toBe(reached);
    } else {
      await expect(submit()).resolves.toMatchObject({ amount: 24000 });
    }
  });

  it.each(['PREPAID', 'COD'] as const)('%s: names a minimum order value raised meanwhile in rupees', async (mode) => {
    const h = buildCheckout();
    h.prisma.storeSettings.findUnique.mockResolvedValue({ minOrderValuePaise: 70000, couponsEnabled: true, isCodEnabled: true });
    const submit =
      mode === 'COD'
        ? h.service.createOrder('user_1', { shippingAddress, paymentMode: 'COD' })
        : h.service.prepareCheckout('user_1', { shippingAddress });
    await expect(submit).rejects.toThrow('Your cart is below the minimum order value of ₹700.');
  });

  it.each(['PREPAID', 'COD'] as const)('%s: accepts the charge that was sent although an older quote says otherwise', async (mode) => {
    const h = buildCheckout();
    h.cache.set(
      `shipping:quote:user_1:560001:${mode}`,
      JSON.stringify({ cartId: 'cart_1', provider: 'DELHIVERY', shippingChargePaise: 9000 })
    );
    const reached = new Error('order written');
    h.orderCreate.mockRejectedValue(reached);
    h.prisma.storeSettings.findUnique.mockResolvedValue({ minOrderValuePaise: 0, couponsEnabled: true, isCodEnabled: true });
    if (mode === 'COD') {
      await expect(
        h.service.createOrder('user_1', { shippingAddress, paymentMode: 'COD', shippingChargePaise: 4000 })
      ).rejects.toBe(reached);
    } else {
      await expect(
        h.service.prepareCheckout('user_1', { shippingAddress, shippingChargePaise: 4000 })
      ).resolves.toMatchObject({ amount: 24000 });
    }
  });

  describe('takes only the delivery charge that was on screen', () => {
    const quoted = (shippingChargePaise: number) => ({ provider: 'DELHIVERY' as const, shippingChargePaise, estimatedDays: 3 });
    const setUp = (coupon: typeof expiredCoupon | null = null) => {
      vi.spyOn(CartService.prototype, 'usesNoopShipping').mockReturnValue(false);
      vi.spyOn(CartService.prototype, 'getLocalDeliveryQuoteForCheckout').mockResolvedValue(null);
      const h = buildCheckout({ coupon });
      h.prisma.storeSettings.findUnique.mockResolvedValue({
        minOrderValuePaise: 0,
        couponsEnabled: true,
        isCodEnabled: true,
        pickupPincode: '500001'
      });
      const reached = new Error('order written');
      h.orderCreate.mockRejectedValue(reached);
      const courier = vi.spyOn(CartService.prototype, 'getCheapestProviderQuoteForCart').mockResolvedValue(quoted(10000));
      return { ...h, courier, reached };
    };

    it('COD: another charge is refused with no stored quote, and the reviewed one is accepted', async () => {
      const h = setUp();
      const submit = (shippingChargePaise?: number) =>
        h.service.createOrder('user_1', {
          shippingAddress,
          paymentMode: 'COD',
          ...(shippingChargePaise === undefined ? {} : { shippingChargePaise })
        });

      await expect(submit(5500)).rejects.toMatchObject({ code: 'PRICE_CHANGED', statusCode: 409 });
      expect(h.orderCreate).not.toHaveBeenCalled();

      await expect(submit(10000)).rejects.toBe(h.reached);
      expect(h.orderCreate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ shippingCharge: 10000, total: 30000 }) })
      );
      // The refused try stored the new charge, so the courier cannot answer a third one meanwhile.
      expect(h.courier).toHaveBeenCalledTimes(1);
      // A client that does not send the field is not asked.
      await expect(submit()).rejects.toBe(h.reached);
    });

    it('prepaid: another charge is refused with no stored quote, and the reviewed one is accepted', async () => {
      const h = setUp();
      const submit = (shippingChargePaise?: number) =>
        h.service.prepareCheckout('user_1', {
          shippingAddress,
          ...(shippingChargePaise === undefined ? {} : { shippingChargePaise })
        });

      await expect(submit(5500)).rejects.toMatchObject({ code: 'PRICE_CHANGED', statusCode: 409 });
      expect(h.createProviderOrder).not.toHaveBeenCalled();

      await expect(submit(10000)).resolves.toMatchObject({ amount: 30000 });
      await expect(submit()).resolves.toMatchObject({ amount: 30000 });
    });

    it('also when the charge went down', async () => {
      const h = setUp();
      await expect(
        h.service.prepareCheckout('user_1', { shippingAddress, shippingChargePaise: 12000 })
      ).rejects.toMatchObject({ code: 'PRICE_CHANGED' });
    });

    it('a merchant delivery fee that was edited is refused once, then accepted', async () => {
      const h = setUp();
      vi.mocked(CartService.prototype.getLocalDeliveryQuoteForCheckout).mockResolvedValue({
        provider: 'LOCAL',
        shippingChargePaise: 4000,
        estimatedDays: 1
      });
      const submit = (shippingChargePaise: number) =>
        h.service.prepareCheckout('user_1', { shippingAddress, shippingChargePaise });

      await expect(submit(3000)).rejects.toMatchObject({ code: 'PRICE_CHANGED' });
      await expect(submit(4000)).resolves.toMatchObject({ amount: 24000 });
    });

    it.each(['COD', 'PREPAID'] as const)('%s: a free-shipping coupon shows 0 and 0 is accepted', async (paymentMode) => {
      const h = setUp({ ...liveCoupon, type: CouponType.FREE_SHIPPING });
      h.courier.mockResolvedValue(quoted(0));
      if (paymentMode === 'COD') {
        await expect(
          h.service.createOrder('user_1', { shippingAddress, paymentMode, shippingChargePaise: 0 })
        ).rejects.toBe(h.reached);
      } else {
        await expect(
          h.service.prepareCheckout('user_1', { shippingAddress, shippingChargePaise: 0 })
        ).resolves.toMatchObject({ amount: 20000 });
      }
    });
  });

  describe('asks the couriers before the order transaction opens', () => {
    const quoteOf = (shippingChargePaise: number) => ({
      provider: 'DELHIVERY' as const,
      shippingChargePaise,
      estimatedDays: 3
    });
    const setUp = (shownPaise: number | null) => {
      vi.spyOn(CartService.prototype, 'usesNoopShipping').mockReturnValue(false);
      vi.spyOn(CartService.prototype, 'getLocalDeliveryQuoteForCheckout').mockResolvedValue(null);
      const h = buildCheckout();
      h.prisma.storeSettings.findUnique.mockResolvedValue({
        minOrderValuePaise: 0,
        couponsEnabled: true,
        isCodEnabled: true,
        pickupPincode: '500001'
      });
      const reached = new Error('order written');
      h.orderCreate.mockRejectedValue(reached);
      if (shownPaise !== null) {
        // No fingerprint of the cart: shown before the cart last changed.
        h.cache.set('shipping:quote:user_1:560001:COD', JSON.stringify({ cartId: 'cart_1', ...quoteOf(shownPaise) }));
      }
      const asked: string[] = [];
      const courier = vi.spyOn(CartService.prototype, 'getCheapestProviderQuoteForCart').mockImplementation(async () => {
        asked.push(h.inTransaction() ? 'inside' : 'outside');
        return quoteOf(6000);
      });
      const submit = () => h.service.createOrder('user_1', { shippingAddress, paymentMode: 'COD' });
      return { ...h, asked, courier, reached, submit };
    };

    it('and uses that answer inside it', async () => {
      const h = setUp(null);
      await expect(h.submit()).rejects.toBe(h.reached);
      expect(h.asked).toEqual(['outside']);
      expect(h.orderCreate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ shippingCharge: 6000 }) })
      );
    });

    it('and still reports a charge that differs from the one shown', async () => {
      const h = setUp(9000);
      await expect(h.submit()).rejects.toMatchObject({ code: 'PRICE_CHANGED', statusCode: 409 });
      expect(h.orderCreate).not.toHaveBeenCalled();
      await expect(h.submit()).rejects.toBe(h.reached);
      expect(h.asked).toEqual(['outside', 'outside']);
    });
  });

  it('does not interrupt a customer who was shown the charge being applied', async () => {
    const h = buildCheckout();
    h.cache.set(
      'shipping:quote:user_1:560001:PREPAID',
      JSON.stringify({ cartId: 'cart_1', provider: 'LOCAL', shippingChargePaise: 4000 })
    );

    await expect(h.service.prepareCheckout('user_1', { shippingAddress })).resolves.toMatchObject({ amount: 24000 });
  });

  it('holds the stock for the whole time the session can be paid', async () => {
    const h = buildCheckout();
    const before = Date.now();

    await h.service.prepareCheckout('user_1', { shippingAddress });

    const [call] = h.prisma.cartReservation.upsert.mock.calls as unknown as Array<
      [{ create: { cartId: string; variantId: string; quantity: number; expiresAt: Date } }]
    >;
    expect(call![0].create).toMatchObject({ cartId: 'cart_1', variantId: 'variant_1', quantity: 2 });
    expect(call![0].create.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 30 * 60 * 1000);
  });

  it.each(['createOrder', 'prepareCheckout'] as const)(
    '%s names the sold-out product, and the client receives it (JSTO-4)',
    async (method) => {
      const h = buildCheckout();
      h.cart.items[0]!.variant.inventory.quantity = 1;
      const app = Fastify();
      await registerGlobalErrorHandler(app);
      app.post('/checkout', { schema: { response: standardErrorResponses } }, () =>
        method === 'createOrder'
          ? h.service.createOrder('user_1', { shippingAddress, paymentMode: 'COD' })
          : h.service.prepareCheckout('user_1', { shippingAddress })
      );

      const response = await app.inject({ method: 'POST', url: '/checkout' });

      expect(response.statusCode).toBe(422);
      expect(response.json().error).toMatchObject({
        code: 'INSUFFICIENT_STOCK',
        message: 'Only 1 of "Rice" (1kg) can be ordered',
        details: { productName: 'Rice', variantName: '1kg', availableQuantity: 1 }
      });
      await app.close();
    }
  );

  it('sends details.items through the declared 409 response schema', async () => {
    const app = Fastify();
    const items = [{ variantId: 'variant_1', previousPricePaise: 8000, currentPricePaise: 10000 }];
    app.get('/checkout', { schema: { response: standardErrorResponses } }, async (_request, reply) =>
      reply.status(409).send({
        success: false,
        error: {
          code: 'PRICE_CHANGED',
          message: 'changed',
          statusCode: 409,
          details: { retryable: false, remediation: 'Review', items }
        }
      })
    );

    const response = await app.inject({ method: 'GET', url: '/checkout' });

    expect(response.json().error.details.items).toEqual(items);
    await app.close();
  });
});

describe('retryPayment holds stock without giving the cart units away', () => {
  function buildRetry(opts: {
    inCart: number;
    stock: number;
    heldElsewhere?: number;
    coupon?: { id: string; usesCount: number; maxUsesTotal: number | null; maxUsesPerUser: number | null };
    couponUses?: number;
    paymentStatus?: PaymentStatus;
    status?: OrderStatus;
  }) {
    const reservation = { quantity: opts.inCart };
    const statusWrite = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      order: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'order_1',
          status: opts.status ?? OrderStatus.PAYMENT_FAILED,
          paymentMode: 'PREPAID',
          payment: { status: opts.paymentStatus ?? PaymentStatus.FAILED },
          coupons: opts.coupon ? [opts.coupon] : [],
          items: [{ variantId: 'variant_1', quantity: 2 }]
        }),
        count: vi.fn().mockResolvedValue(0),
        updateMany: statusWrite
      },
      couponUsage: { count: vi.fn().mockResolvedValue(opts.couponUses ?? 0) },
      orderStatusHistory: { create: vi.fn() },
      cart: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'cart_1',
          items: opts.inCart > 0 ? [{ variantId: 'variant_1', quantity: opts.inCart }] : []
        })
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
      inventory: { findUnique: vi.fn().mockResolvedValue({ quantity: opts.stock }) },
      cartReservation: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: opts.heldElsewhere ?? null } }),
        upsert: vi.fn(async ({ update }: { update: { quantity: number } }) => {
          reservation.quantity = update.quantity;
        })
      }
    };
    const service = new OrdersService({
      log: { error: vi.fn(), warn: vi.fn() },
      prisma: { ...prisma, $transaction: async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma) },
      redis: {},
      queues: {},
      checkoutRisk: {}
    } as unknown as ServiceDeps);
    const initiate = vi.spyOn(service, 'initiatePayment').mockResolvedValue({} as never);
    return { service, reservation, statusWrite, initiate };
  }

  it('refuses a retry when the money was already captured, and changes nothing', async () => {
    const h = buildRetry({ inCart: 1, stock: 10, paymentStatus: PaymentStatus.CAPTURED });
    await expect(h.service.retryPayment('user_1', 'order_1')).rejects.toMatchObject({
      code: 'ORDER_PAYMENT_CAPTURED',
      statusCode: 409
    });
    expect(h.reservation.quantity).toBe(1);
    expect(h.statusWrite).not.toHaveBeenCalled();
    expect(h.initiate).not.toHaveBeenCalled();
  });

  it('marks an order that still waits for its payment as changed, so the hourly check leaves it alone (M7-1)', async () => {
    const h = buildRetry({ inCart: 1, stock: 10, paymentStatus: PaymentStatus.CREATED, status: OrderStatus.PENDING_PAYMENT });
    await h.service.retryPayment('user_1', 'order_1');
    expect(h.statusWrite).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'order_1', userId: 'user_1', status: OrderStatus.PENDING_PAYMENT },
      data: { updatedAt: expect.any(Date) }
    });
    expect(h.initiate).toHaveBeenCalledTimes(1);
  });

  it('adds the order quantity to the cart hold instead of replacing it', async () => {
    const h = buildRetry({ inCart: 5, stock: 10 });
    await h.service.retryPayment('user_1', 'order_1');
    expect(h.reservation.quantity).toBe(7);
    // Retrying again must not keep adding.
    await h.service.retryPayment('user_1', 'order_1');
    expect(h.reservation.quantity).toBe(7);
  });

  it('refuses before payment when other shoppers hold the stock', async () => {
    const h = buildRetry({ inCart: 0, stock: 3, heldElsewhere: 2 });
    await expect(h.service.retryPayment('user_1', 'order_1')).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
    expect(h.statusWrite).not.toHaveBeenCalled();
    expect(h.initiate).not.toHaveBeenCalled();
  });

  it('refuses before payment when the order coupon was used on another order meanwhile', async () => {
    const h = buildRetry({
      inCart: 0,
      stock: 10,
      coupon: { id: 'coupon_1', usesCount: 1, maxUsesTotal: null, maxUsesPerUser: 1 },
      couponUses: 1
    });
    await expect(h.service.retryPayment('user_1', 'order_1')).rejects.toMatchObject({ code: 'COUPON_USAGE_EXCEEDED' });
    expect(h.initiate).not.toHaveBeenCalled();
  });
});
