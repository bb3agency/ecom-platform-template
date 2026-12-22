import Fastify from 'fastify';
import { CouponType } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { invalidateStorefrontCouponsCache } from '@common/coupons/coupons-feature';
import { deliveryRatesSchema } from './cart.schemas';
import { CartService } from './cart.service';

function createFastify(deliveryEnabled: boolean | 'unreadable', gst = false, selfDeliveryChargePaise = 0) {
  const redisSet = vi.fn().mockResolvedValue('OK');
  const log = { error: vi.fn(), warn: vi.fn() };
  const fastify = {
    prisma: {
      deliveryModeState: {
        findUnique: async () => {
          if (deliveryEnabled === 'unreadable') throw new Error('db down');
          return { deliveryEnabled, reason: null, setByOpsUserId: null, setAt: new Date() };
        }
      },
      storeSettings: {
        findUnique: async () => ({
          couponsEnabled: true,
          gstInvoicingEnabled: gst,
          gstBillingEnabled: gst,
          pickupPincode: '500001',
          selfDeliveryChargePaise
        })
      },
      order: { count: async () => 0 },
      cart: {
        findUnique: async () => ({
          id: 'cart_1',
          coupon: null,
          items: [
            {
              variantId: 'v1',
              quantity: 2,
              priceSnapshot: 10500,
              variant: {
                id: 'v1',
                productId: 'p1',
                name: 'Default',
                sku: 'SKU-1',
                weight: 500,
                gstRatePercent: 5,
                product: { categoryId: 'c1', name: 'Greens', attributes: {}, isLocalDeliveryOnly: true }
              }
            }
          ]
        })
      }
    },
    redis: { set: redisSet, get: vi.fn().mockResolvedValue(null) },
    log
  } as unknown as FastifyInstance;
  return { service: new CartService(fastify), redisSet, log };
}

type ValidateCoupon = {
  validateCoupon(coupon: unknown, subtotal: number, userId: string, session: null, items: unknown[]): Promise<void>;
};
const coupon = (type: CouponType) => ({
  id: 'coupon_1',
  type,
  value: 0,
  minOrderPaise: 0,
  maxUsesTotal: null,
  maxUsesPerUser: null,
  usesCount: 0,
  isActive: true,
  startsAt: null,
  expiresAt: null,
  scope: null
});

describe('CartService with the delivery switch off', () => {
  const fetchMock = vi.fn(async () => {
    throw new Error('a courier was called');
  });

  beforeEach(() => {
    invalidateStorefrontCouponsCache();
    fetchMock.mockClear();
    // A courier IS configured, so a call would really go out.
    vi.stubEnv('DELHIVERY_API_KEY', 'test_key');
    vi.stubEnv('DELHIVERY_PICKUP_PINCODE', '110001');
    vi.stubEnv('DELHIVERY_BASE_URL', 'https://delhivery.test');
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    invalidateStorefrontCouponsCache();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('accepts any pincode and quotes zero without calling a courier or caching a quote', async () => {
    const { service, redisSet } = createFastify(false);
    await expect(service.checkPincodeServiceability('999999')).resolves.toEqual({
      pincode: '999999',
      serviceable: true
    });
    const rates = await service.getDeliveryRates('user_1', undefined, '999999');
    expect(rates).toEqual({ pincode: '999999', shippingCharge: 0, estimatedDays: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(redisSet).not.toHaveBeenCalled();
  });

  it("quotes the merchant's own charge, untaxed, without calling a courier", async () => {
    const { service, redisSet } = createFastify(false, true, 6000);
    const rates = await service.getDeliveryRates('user_1', undefined, '500001');
    expect(rates.shippingCharge).toBe(6000);
    // The breakup covers the goods only, exactly as without a charge.
    expect(rates.taxBreakup).toMatchObject({ taxableAmountPaise: 20000, cgstPaise: 500, sgstPaise: 500 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(redisSet).not.toHaveBeenCalled();
  });

  it('still returns the GST breakup, and the response satisfies the published schema', async () => {
    const { service } = createFastify(false, true);
    const app = Fastify();
    app.get('/rates', { schema: { response: { 200: deliveryRatesSchema.response[200] } } }, async () =>
      service.getDeliveryRates('user_1', undefined, '500001')
    );
    const response = await app.inject({ url: '/rates' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { shippingCharge: number; taxBreakup: Record<string, number> };
    expect(body.shippingCharge).toBe(0);
    // 21000 paise including 5% GST, same state: 20000 + 500 + 500.
    expect(body.taxBreakup).toMatchObject({ taxableAmountPaise: 20000, cgstPaise: 500, sgstPaise: 500, igstPaise: 0 });
    await app.close();
  });

  it('refuses a FREE_SHIPPING coupon only while delivery is off', async () => {
    const run = (deliveryEnabled: boolean, type: CouponType) =>
      (createFastify(deliveryEnabled).service as unknown as ValidateCoupon).validateCoupon(
        coupon(type),
        21000,
        'user_1',
        null,
        []
      );
    await expect(run(false, CouponType.FREE_SHIPPING)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(run(false, CouponType.FLAT_AMOUNT_OFF)).resolves.toBeUndefined();
    await expect(run(true, CouponType.FREE_SHIPPING)).resolves.toBeUndefined();
  });

  it('keeps the courier path when the state cannot be read', async () => {
    const { service, log } = createFastify('unreadable');
    await expect(service.checkPincodeServiceability('999999')).rejects.toMatchObject({ statusCode: 503 });
    expect(fetchMock).toHaveBeenCalled();
    expect(log.error).toHaveBeenCalled();
  });
});
