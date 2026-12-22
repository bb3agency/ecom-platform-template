import Fastify from 'fastify';
import { CouponType, OrderStatus, PaymentStatus } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateStorefrontCouponsCache } from '@common/coupons/coupons-feature';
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
  type: CouponType.PERCENTAGE_OFF,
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
  const createProviderOrder = vi
    .fn()
    .mockImplementation(async ({ amount }: { amount: number }) => ({ providerOrderId: 'order_rzp', amount, currency: 'INR' }));
  const orderCreate = vi.fn();
  const prisma = {
    cart: {
      findFirst: vi.fn(async () => cart),
      updateMany: vi.fn(async ({ where }: { where: { couponId: string } }) => {
        const matched = cart.couponId === where.couponId;
        if (matched) Object.assign(cart, { couponId: null, coupon: null });
        return { count: matched ? 1 : 0 };
      })
    },
    order: { count: vi.fn().mockResolvedValue(0), findUnique: vi.fn().mockResolvedValue(null), create: orderCreate },
    couponUsage: { count: vi.fn().mockResolvedValue(0) },
    cartReservation: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: null } }),
      upsert: vi.fn().mockResolvedValue(undefined)
    },
    outboxMessage: { create: vi.fn().mockResolvedValue(undefined) },
    storeSettings: { findUnique: vi.fn().mockResolvedValue({ minOrderValuePaise: 0, couponsEnabled: true }) }
  };
  const service = new OrdersService({
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    prisma: { ...prisma, $transaction: async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma) },
    redis: {
      get: async (key: string) => cache.get(key) ?? null,
      set: async (key: string, value: string) => void cache.set(key, value),
      del: async (key: string) => Number(cache.delete(key))
    },
    queues: {},
    checkoutRisk: { assertInitiatePaymentAllowed: vi.fn() }
  } as unknown as ServiceDeps);
  Object.assign(service, { razorpayAdapter: { createOrder: createProviderOrder } });
  return { service, cart, cache, prisma, createProviderOrder, orderCreate };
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
  }) {
    const reservation = { quantity: opts.inCart };
    const statusWrite = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      order: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'order_1',
          status: OrderStatus.PAYMENT_FAILED,
          paymentMode: 'PREPAID',
          payment: { status: PaymentStatus.FAILED },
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
