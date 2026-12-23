import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateStorefrontCouponsCache } from '@common/coupons/coupons-feature';
import { CartService } from '@modules/cart/cart.service';
import { OrdersService } from './orders.service';

const shippingAddress = {
  fullName: 'Test User',
  phone: '9999999999',
  line1: 'Line 1',
  city: 'City',
  state: 'State',
  pincode: '560001'
};

function build(cartItems: unknown[]) {
  const createProviderOrder = vi.fn(async ({ amount }: { amount: number }) => ({
    providerOrderId: 'order_rzp_1',
    amount,
    currency: 'INR'
  }));
  const redisSet = vi.fn(async (..._args: [key: string, value: string, mode: 'EX', seconds: number]) => 'OK');
  const orderCreate = vi.fn();
  const service = new OrdersService({
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    prisma: {
      cart: { findFirst: async () => ({ id: 'cart_1', coupon: null, reservations: [], items: cartItems }) },
      storeSettings: { findUnique: async () => ({ minOrderValuePaise: 0, couponsEnabled: true }) },
      order: { create: orderCreate },
      outboxMessage: { create: async () => undefined },
      $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
        run({
          $queryRaw: async () => [],
          order: { create: orderCreate },
          inventory: {
            findUnique: async () => ({ quantity: 5 }),
            findMany: async () => [{ variantId: 'variant_1', quantity: 5 }]
          },
          cartReservation: { aggregate: async () => ({ _sum: { quantity: 0 } }), upsert: async () => undefined }
        })
    },
    redis: { get: async () => null, set: redisSet, del: async () => 0 },
    queues: {},
    checkoutRisk: { assertInitiatePaymentAllowed: async () => undefined }
  } as unknown as ConstructorParameters<typeof OrdersService>[0]);
  Object.assign(service, { razorpayAdapter: { createOrder: createProviderOrder } });
  return { service, createProviderOrder, redisSet, orderCreate };
}

const twoBags = {
  id: 'ci_1',
  variantId: 'variant_1',
  quantity: 2,
  priceSnapshot: 10000,
  variant: {
    id: 'variant_1',
    name: '1kg',
    sku: 'RICE-1',
    price: 10000,
    isActive: true,
    inventory: { quantity: 5 },
    product: { categoryId: 'cat_1', name: 'Rice', isActive: true, isLocalDeliveryOnly: false }
  }
};

describe('OrdersService prepareCheckout', () => {
  const serviceability = vi.fn();
  beforeEach(() => {
    invalidateStorefrontCouponsCache();
    serviceability.mockReset().mockResolvedValue({ pincode: '560001', serviceable: true });
    vi.spyOn(CartService.prototype, 'checkPincodeServiceability').mockImplementation(serviceability);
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

  it('asks the gateway for the calculated total and keeps the checkout for 30 minutes, without an order', async () => {
    const h = build([twoBags]);

    const prepared = await h.service.prepareCheckout('user_1', { shippingAddress });

    expect(prepared).toMatchObject({ razorpayOrderId: 'order_rzp_1', amount: 24000, currency: 'INR' });
    expect(h.createProviderOrder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 24000 }));
    const [key, stored, mode, seconds] = h.redisSet.mock.calls.find(([name]) => name === prepared.checkoutSessionId)!;
    expect(key).toMatch(/^checkout:session:/);
    expect([mode, seconds]).toEqual(['EX', 30 * 60]);
    // What confirm-prepaid compares the payment with, and stores the order from.
    expect(JSON.parse(stored)).toMatchObject({
      userId: 'user_1',
      razorpayOrderId: 'order_rzp_1',
      subtotal: 20000,
      shippingCharge: 4000,
      total: 24000,
      items: [{ variantId: 'variant_1', quantity: 2, unitPrice: 10000 }]
    });
    expect(h.orderCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['nobody is signed in', '', [twoBags], true, { code: 'UNAUTHORISED', statusCode: 401 }],
    ['the cart is empty', 'user_1', [], true, { code: 'VALIDATION_ERROR', statusCode: 400 }],
    ['nobody delivers to the pincode', 'user_1', [twoBags], false, { code: 'PINCODE_NOT_SERVICEABLE', statusCode: 422 }]
  ])('asks for no payment when %s', async (_name, userId, items, serviceable, refusal) => {
    serviceability.mockResolvedValue({ pincode: '560001', serviceable });
    const h = build(items);
    await expect(h.service.prepareCheckout(userId, { shippingAddress })).rejects.toMatchObject(refusal);
    expect(h.createProviderOrder).not.toHaveBeenCalled();
  });
});
