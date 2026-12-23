import { OrderStatus, PaymentStatus } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { invalidateStorefrontCouponsCache } from '@common/coupons/coupons-feature';
import { OrdersService } from './orders.service';
import { CartService } from '@modules/cart/cart.service';

function buildFastifyForCreateOrder(couponType: 'PERCENTAGE_OFF' | 'FREE_SHIPPING') {
  const createdOrders: Array<{ shippingCharge: number; total: number }> = [];
  const address = {
    id: 'address_1',
    userId: 'user_1',
    fullName: 'Test User',
    phone: '9999999999',
    line1: 'Street 1',
    line2: null,
    city: 'Hyderabad',
    state: 'Telangana',
    pincode: '500001'
  };

  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(undefined),
    $queryRaw: vi.fn().mockResolvedValue([{ nextval: 1n }]),
    address: {
      findFirst: vi.fn().mockResolvedValue(address)
    },
    cart: {
      findFirst: vi.fn().mockResolvedValue({
        id: 'cart_1',
        coupon: {
          id: 'coupon_1',
          type: couponType,
          value: couponType === 'PERCENTAGE_OFF' ? 10 : 0,
          minOrderPaise: 0,
          maxUsesTotal: null,
          maxUsesPerUser: 10,
          usesCount: 0,
          validFrom: new Date('2026-01-01T00:00:00.000Z'),
          validUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          isActive: true,
          applicableTo: null
        },
        items: [
          {
            variantId: 'variant_1',
            quantity: 2,
            priceSnapshot: 5000,
            variant: {
              id: 'variant_1',
              name: 'Variant 1',
              sku: 'SKU-1',
              productId: 'product_1',
              isActive: true,
              product: {
                categoryId: 'category_1',
                isActive: true
              },
              inventory: {
                quantity: 10
              }
            }
          }
        ]
      }),
      update: vi.fn().mockResolvedValue(undefined)
    },
    order: {
      // generateUniqueOrderNumber pre-insert check — null = candidate unused
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockImplementation(({ data }: { data: { shippingCharge: number; total: number } }) => {
        createdOrders.push({
          shippingCharge: data.shippingCharge,
          total: data.total
        });
        return Promise.resolve({
          id: 'order_1'
        });
      }),
      findUniqueOrThrow: vi.fn().mockImplementation(() => {
        const latest = createdOrders[createdOrders.length - 1] ?? { shippingCharge: 0, total: 0 };
        return Promise.resolve({
          id: 'order_1',
          orderNumber: 'ORD-2026-00001',
          userId: 'user_1',
          status: OrderStatus.PENDING_PAYMENT,
          shippingAddress: {
            fullName: 'Test User',
            phone: '9999999999',
            line1: 'Street 1',
            city: 'Hyderabad',
            state: 'Telangana',
            pincode: '500001'
          },
          subtotal: 10000,
          shippingCharge: latest.shippingCharge,
          discountAmount: couponType === 'PERCENTAGE_OFF' ? 1000 : 0,
          total: latest.total,
          notes: null,
          createdAt: new Date('2026-04-26T00:00:00.000Z'),
          updatedAt: new Date('2026-04-26T00:00:00.000Z'),
          items: [
            {
              id: 'item_1',
              variantId: 'variant_1',
              productName: 'Variant 1',
              variantName: 'Variant 1',
              sku: 'SKU-1',
              quantity: 2,
              unitPrice: 5000,
              totalPrice: 10000
            }
          ],
          statusHistory: [],
          payment: {
            id: 'payment_1',
            provider: 'RAZORPAY',
            providerOrderId: 'provider_order_1',
            providerPaymentId: 'provider_payment_1',
            amount: latest.total,
            status: PaymentStatus.CREATED,
            method: null
          },
          shipment: null
        });
      }),
      count: vi.fn().mockResolvedValue(0)
    },
    orderItem: {
      create: vi.fn().mockResolvedValue(undefined)
    },
    orderStatusHistory: {
      create: vi.fn().mockResolvedValue(undefined)
    },
    inventory: { findMany: vi.fn().mockResolvedValue([{ variantId: 'variant_1', quantity: 10 }]) },
    cartItem: {
      deleteMany: vi.fn().mockResolvedValue({ count: 1 })
    },
    coupon: {
      update: vi.fn().mockResolvedValue(undefined)
    },
    storeSettings: {
      findUnique: vi.fn().mockImplementation(({ select }: { select?: Record<string, boolean> }) => {
        if (select?.couponsEnabled) {
          return Promise.resolve({ couponsEnabled: true });
        }
        return Promise.resolve({ minOrderValuePaise: 0 });
      })
    },
    couponUsage: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn(),
      delete: vi.fn()
    }
  };

  const fastify = {
    prisma: {
        order: {
          count: vi.fn().mockResolvedValue(0)
        },
      storeSettings: {
        findUnique: vi.fn().mockImplementation(({ select }: { select?: Record<string, boolean> }) => {
          if (select?.couponsEnabled) {
            return Promise.resolve({ couponsEnabled: true });
          }
          return Promise.resolve({ minOrderValuePaise: 0 });
        })
      },
      address: {
        findFirst: vi.fn().mockResolvedValue(address)
      },
      $transaction: vi.fn().mockImplementation(async (fn: (arg0: typeof tx) => Promise<unknown>) => fn(tx))
    },
    log: {
      error: vi.fn(),
      warn: vi.fn()
    },
    queues: {
      analytics: { add: vi.fn() },
      shipping: { add: vi.fn() },
      orderProcessing: { add: vi.fn() },
      refunds: { add: vi.fn() },
      notifications: { add: vi.fn() }
    },
    redis: {
      set: vi.fn()
    }
  } as unknown as FastifyInstance;

  return { fastify, createdOrders, tx };
}

describe('OrdersService createOrder pricing composition', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateStorefrontCouponsCache();
    vi.spyOn(CartService.prototype, 'usesNoopShipping').mockReturnValue(true);
    vi.spyOn(CartService.prototype, 'checkPincodeServiceability').mockResolvedValue({
      pincode: '500001',
      serviceable: true
    });
  });

  afterEach(() => {
    invalidateStorefrontCouponsCache();
  });

  it('applies Delhivery-derived shipping charge to order total', async () => {
    vi.spyOn(CartService.prototype, 'computeShippingChargeForCart').mockResolvedValue({
      shippingChargePaise: 4500,
      estimatedDays: 3
    });
    const { fastify } = buildFastifyForCreateOrder('PERCENTAGE_OFF');
    const service = new OrdersService(fastify);

    const result = await service.createOrder('user_1', { addressId: 'address_1' });
    expect(result.shippingCharge).toBe(4500);
    expect(result.total).toBe(13500);
  });

  it('forces shipping charge to zero for FREE_SHIPPING coupon', async () => {
    vi.spyOn(CartService.prototype, 'computeShippingChargeForCart').mockResolvedValue({
      shippingChargePaise: 0,
      estimatedDays: 3
    });
    const { fastify } = buildFastifyForCreateOrder('FREE_SHIPPING');
    const service = new OrdersService(fastify);

    const result = await service.createOrder('user_1', { addressId: 'address_1' });
    expect(result.shippingCharge).toBe(0);
    expect(result.total).toBe(10000);
  });

  describe('a COD total that changed after the customer saw it', () => {
    /** A COD order that goes through unless the price or the coupon stands in the way. */
    const build = () => {
      vi.spyOn(CartService.prototype, 'computeShippingChargeForCart').mockResolvedValue({
        shippingChargePaise: 4500,
        estimatedDays: 3
      });
      const { fastify, createdOrders, tx } = buildFastifyForCreateOrder('PERCENTAGE_OFF');
      const cart = tx.cart.findFirst as unknown as () => Promise<{
        coupon: { usesCount: number; maxUsesTotal: number | null };
        items: Array<{ id?: string; variant: { price?: number } }>;
      }>;
      const cartUpdate = vi.fn().mockResolvedValue({ count: 1 });
      const lineUpdate = vi.fn().mockResolvedValue({ count: 1 });
      const claimCoupon = vi.fn().mockResolvedValue({ count: 1 });
      const couponNow = vi.fn().mockResolvedValue({ usesCount: 0, maxUsesTotal: null, maxUsesPerUser: null });
      const outboxCreate = vi.fn().mockResolvedValue(undefined);
      Object.assign(tx, {
        payment: { create: vi.fn().mockResolvedValue(undefined) },
        outboxMessage: { create: outboxCreate },
        storeSettings: {
          findUnique: vi.fn().mockResolvedValue({ couponsEnabled: true, minOrderValuePaise: 0, isCodEnabled: true })
        }
      });
      Object.assign(tx.coupon, { findUnique: couponNow, updateMany: claimCoupon });
      Object.assign(tx.couponUsage, { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() });
      Object.assign(fastify.prisma, { cart: { updateMany: cartUpdate }, cartItem: { updateMany: lineUpdate } });
      const placeOrder = () =>
        new OrdersService(fastify).createOrder('user_1', { addressId: 'address_1', paymentMode: 'COD' });
      return { tx, cart, cartUpdate, lineUpdate, claimCoupon, couponNow, outboxCreate, createdOrders, placeOrder };
    };

    it('a price edited meanwhile: stores no order and puts the new price in the cart', async () => {
      const h = build();
      const [line] = (await h.cart()).items;
      Object.assign(line!, { id: 'ci_1' });
      line!.variant.price = 6000;

      await expect(h.placeOrder()).rejects.toMatchObject({
        code: 'PRICE_CHANGED',
        statusCode: 409,
        details: { items: [{ variantId: 'variant_1', previousPricePaise: 5000, currentPricePaise: 6000 }] }
      });
      expect(h.tx.order.create).not.toHaveBeenCalled();
      expect(h.lineUpdate).toHaveBeenCalledExactlyOnceWith({ where: { id: 'ci_1' }, data: { priceSnapshot: 6000 } });
    });

    it('the last use of the coupon went to another order meanwhile: takes the coupon off the cart', async () => {
      const h = build();
      (await h.cart()).coupon.maxUsesTotal = 1;
      // Free when the total was calculated, used by the time this order claims it.
      h.couponNow.mockResolvedValue({ usesCount: 1, maxUsesTotal: 1, maxUsesPerUser: null });

      await expect(h.placeOrder()).rejects.toMatchObject({
        code: 'PRICE_CHANGED',
        statusCode: 409,
        details: { items: [] }
      });
      expect(h.claimCoupon).not.toHaveBeenCalled();
      expect(h.outboxCreate).not.toHaveBeenCalled();
      expect(h.cartUpdate).toHaveBeenCalledExactlyOnceWith({
        where: { userId: 'user_1', couponId: 'coupon_1' },
        data: { couponId: null }
      });
    });

    it('is stored when price and coupon are as shown', async () => {
      const h = build();
      (await h.cart()).items[0]!.variant.price = 5000;
      await expect(h.placeOrder()).resolves.toMatchObject({ total: 13500 });
      expect(h.claimCoupon).toHaveBeenCalledTimes(1);
      expect(h.outboxCreate).toHaveBeenCalledTimes(1);
      expect(h.cartUpdate).not.toHaveBeenCalled();
    });
  });
});
