import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { CartService } from '@modules/cart/cart.service';
import { RazorpayAdapter } from '@modules/payments/adapters/razorpay.adapter';
import { registerOrdersRoutes } from './orders.routes';

const shippingAddress = { fullName: 'A', phone: '9999999999', line1: 'x', city: 'C', state: 'S', pincode: '560001' };

const cart = {
  id: 'cart_1',
  coupon: null,
  reservations: [],
  items: [
    {
      id: 'ci_1',
      variantId: 'v1',
      quantity: 1,
      priceSnapshot: 10000,
      variant: {
        name: '1kg',
        sku: 'R1',
        price: 10000,
        isActive: true,
        inventory: { quantity: 5 },
        product: { categoryId: 'c1', name: 'Rice', isActive: true, isLocalDeliveryOnly: false }
      }
    }
  ]
};

/** The real routes, schemas, service and payment provider; only the call to Razorpay is replaced. */
async function app() {
  const prisma = {
    idempotencyRecord: {
      findUnique: async () => null,
      create: async () => ({ id: 'idem_1' }),
      upsert: async () => ({ id: 'idem_1' }),
      update: async () => undefined,
      updateMany: async () => ({ count: 1 })
    },
    order: {
      findFirst: async () => ({
        id: 'o1',
        orderNumber: 'N-1',
        status: 'PENDING_PAYMENT',
        paymentMode: 'PREPAID',
        total: 10000,
        coupons: [],
        items: [],
        payment: null
      }),
      updateMany: async () => ({ count: 1 })
    },
    payment: { create: async () => undefined },
    cart: { findFirst: async () => cart },
    cartReservation: { aggregate: async () => ({ _sum: { quantity: null } }), upsert: async () => undefined },
    inventory: { findUnique: async () => ({ quantity: 5 }) },
    storeSettings: { findUnique: async () => ({ minOrderValuePaise: 0 }) },
    outboxMessage: { create: async () => undefined },
    $queryRaw: async () => []
  };
  const server = Fastify();
  await registerGlobalErrorHandler(server);
  server.decorate('prisma', { ...prisma, $transaction: async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma) } as never);
  server.decorate('redis', { get: async () => null, set: async () => 'OK', del: async () => 1 } as never);
  server.decorate('checkoutRisk', { assertInitiatePaymentAllowed: async () => undefined } as never);
  server.decorateRequest('jwtVerify', async function (this: { user?: unknown }) {
    this.user = { sub: 'u1', role: 'CUSTOMER' };
    return this.user;
  } as never);
  await registerOrdersRoutes(server);
  return server;
}

describe('the Razorpay key the payment window is opened with (C6-1)', () => {
  beforeEach(() => {
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');
    vi.stubEnv('RAZORPAY_KEY_ID', 'rzp_test_rotated');
    vi.stubEnv('RAZORPAY_KEY_SECRET', 'secret');
    vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', 'hook');
    vi.spyOn(RazorpayAdapter.prototype, 'createOrder').mockImplementation(async ({ amount }) => ({
      providerOrderId: 'order_rzp',
      amount,
      currency: 'INR',
      status: 'created'
    }));
    vi.spyOn(CartService.prototype, 'checkPincodeServiceability').mockResolvedValue({
      pincode: '560001',
      serviceable: true
    } as never);
    vi.spyOn(CartService.prototype, 'getLocalDeliveryQuoteForCheckout').mockResolvedValue({
      provider: 'LOCAL',
      shippingChargePaise: 4000,
      estimatedDays: 1
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    ['prepare-checkout', { shippingAddress }],
    ['initiate', { orderId: 'o1' }],
    ['retry', { orderId: 'o1' }]
  ])('%s answers with the key the server itself uses', async (path, payload) => {
    const server = await app();
    // The order above was made with the key read at start; a value saved later waits for the restart.
    vi.stubEnv('RAZORPAY_KEY_ID', 'rzp_test_saved_later');
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/payments/${path}`,
      headers: { 'idempotency-key': `k-${path}` },
      payload
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ razorpayKeyId: 'rzp_test_rotated' });
    await server.close();
  });
});
