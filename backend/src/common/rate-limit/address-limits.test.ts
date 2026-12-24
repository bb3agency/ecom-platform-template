import fastifyJwt from '@fastify/jwt';
import { Role } from '@prisma/client';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { registerRateLimitPlugin } from '@common/plugins/rate-limit.plugin';
import { registerAnalyticsRoutes } from '@modules/analytics/analytics.routes';
import { registerCartRoutes } from '@modules/cart/cart.routes';
import { CartService } from '@modules/cart/cart.service';

type Call = { method: 'GET' | 'POST'; url: string; payload?: Record<string, unknown> };

const PINCODE: Call = { method: 'POST', url: '/api/v1/cart/check-pincode', payload: { pincode: '500001' } };
const RATES: Call = { method: 'GET', url: '/api/v1/cart/delivery-rates?pincode=500001' };
const ADD: Call = {
  method: 'POST',
  url: '/api/v1/cart/items',
  payload: { variantId: 'b7e6a1f0-3c52-4d0b-9f7e-2a1c5d8e9f00', quantity: 1 }
};
const EVENT: Call = { method: 'POST', url: '/api/v1/analytics/event', payload: { eventType: 'SEARCH', sessionId: 's1' } };

/** The real routes, access tokens and limiter; only the shop's data is replaced. */
describe('calls that ask a courier or store rows are counted per customer or per address', () => {
  let app: FastifyInstance;
  let nextAddress = 0;
  const newIdempotencyRecord = vi.fn(async () => ({ id: 'record' }));

  beforeAll(async () => {
    const cart = {
      id: 'cart_1', items: [], subtotal: 0, discountAmount: 0, total: 0, minOrderValuePaise: 0, meetsMinimumOrder: true,
      coupon: null, meta: { isGuest: true, reservationExpiresAt: null, reservedItemCount: 0 }
    };
    vi.spyOn(CartService.prototype, 'addItem').mockResolvedValue(cart as never);
    vi.spyOn(CartService.prototype, 'checkPincodeServiceability').mockResolvedValue({ pincode: '500001', serviceable: true });
    vi.spyOn(CartService.prototype, 'getDeliveryRates').mockResolvedValue({ pincode: '500001', shippingCharge: 0, estimatedDays: 1 });

    app = Fastify({ trustProxy: true });
    app.decorate('prisma', {
      user: {
        findUnique: async ({ where }: { where: { id: string } }) => ({ id: where.id, role: Role.CUSTOMER, isBanned: false })
      },
      analyticsEvent: { create: async () => ({}) },
      idempotencyRecord: { findUnique: async () => null, create: newIdempotencyRecord, update: async () => ({}) }
    } as never);
    app.decorate('redis', {} as never);
    await app.register(fastifyJwt, { secret: 'test-secret' });
    await registerRateLimitPlugin(app);
    await registerGlobalErrorHandler(app);
    await app.register(registerCartRoutes);
    await app.register(registerAnalyticsRoutes);
    await app.ready();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
  });

  const newAddress = () => `203.0.113.${(nextAddress += 1)}`;
  const signIn = (customer: string, session = 0) => `Bearer ${app.jwt.sign({ sub: customer, role: 'CUSTOMER', session } as never)}`;

  /** How many of the calls are refused. */
  async function refused(times: number, call: Call, headersOf: (index: number) => Record<string, string>): Promise<number> {
    let count = 0;
    for (let index = 0; index < times; index += 1) {
      const { statusCode } = await app.inject({ ...call, headers: headersOf(index) });
      expect([200, 201, 429]).toContain(statusCode);
      if (statusCode === 429) count += 1;
    }
    return count;
  }

  it.each([
    ['check-pincode', PINCODE, 120],
    ['delivery-rates', RATES, 120],
    ['a new cart line', ADD, 120],
    ['a visitor event', EVENT, 300]
  ])('%s: guests are counted per address', async (_name, call, limit) => {
    const address = newAddress();
    const guest = (index: number) => ({ 'x-forwarded-for': address, cookie: `cart_session=guest-${index}` });
    expect(await refused(limit + 5, call, guest)).toBe(5);
    // Somebody else is not affected.
    expect(await refused(1, call, () => ({ 'x-forwarded-for': newAddress() }))).toBe(0);
  });

  it.each([
    ['check-pincode', PINCODE, 120],
    ['a visitor event', EVENT, 300]
  ])('%s: an expired sign-in counts as a guest', async (_name, call, limit) => {
    const address = newAddress();
    expect(await refused(limit + 5, call, (index) => ({ 'x-forwarded-for': address, authorization: `Bearer text-${index}` }))).toBe(5);
  });

  it.each([
    ['delivery-rates', RATES],
    ['a new cart line', ADD],
    ['a visitor event', EVENT]
  ])('%s: a signed-in customer is counted alone, also with a renewed token', async (_name, call) => {
    const address = newAddress();
    const customer = `customer-${address}`;
    expect(await refused(95, call, (index) => ({ 'x-forwarded-for': address, authorization: signIn(customer, index) }))).toBe(5);
    // Forty others at the same address go on.
    expect(await refused(80, call, (index) => ({ 'x-forwarded-for': address, authorization: signIn(`${customer}-${index % 40}`) }))).toBe(0);
  });

  it('a refused cart line leaves no idempotency record', async () => {
    const address = newAddress();
    newIdempotencyRecord.mockClear();
    const headers = (index: number) => ({ 'x-forwarded-for': address, 'idempotency-key': `add-${index}` });
    expect(await refused(125, ADD, headers)).toBe(5);
    expect(newIdempotencyRecord).toHaveBeenCalledTimes(120);
  });

  it('calls this machine makes itself are not counted', async () => {
    expect(await refused(130, PINCODE, () => ({}))).toBe(0);
  });
});
