import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateStorefrontCouponsCache } from '@common/coupons/coupons-feature';
import { CartService } from './cart.service';
import { fakeCounterMulti } from '@common/redis/window-counter.fake';

/** A guest cart whose coupon and per-session coupon counters really change. */
function createGuestCart(maxUsesPerUser: number) {
  const coupon = (id: string) => ({
    id,
    code: id.toUpperCase(),
    type: 'PERCENTAGE_OFF',
    value: 10,
    minOrderPaise: 0,
    maxUsesTotal: null,
    maxUsesPerUser,
    usesCount: 0,
    isActive: true,
    deletedAt: null,
    validFrom: new Date('2026-01-01T00:00:00.000Z'),
    validUntil: null,
    applicableTo: null
  });
  const coupons = [coupon('first'), coupon('second')];
  let couponId: string | null = null;
  const readCart = async () => ({
    id: 'guest_cart_1',
    userId: null,
    sessionToken: 'session_abc',
    coupon: coupons.find((entry) => entry.id === couponId) ?? null,
    reservations: [],
    items: [
      {
        id: 'item_1',
        variantId: 'variant_1',
        quantity: 1,
        priceSnapshot: 1000,
        variant: {
          id: 'variant_1',
          name: 'Variant 1',
          sku: 'SKU-1',
          price: 1000,
          productId: 'product_1',
          product: { categoryId: 'category_1' }
        }
      }
    ]
  });
  const counters = new Map<string, string>();
  const fastify = {
    prisma: {
      coupon: {
        findFirst: vi.fn(async ({ where }: { where: { code: string } }) =>
          coupons.find((entry) => entry.code === where.code) ?? null
        )
      },
      cart: {
        findUnique: vi.fn(readCart),
        upsert: vi.fn(readCart),
        findUniqueOrThrow: vi.fn(readCart),
        update: vi.fn(async ({ data }: { data: { couponId: string | null } }) => {
          couponId = data.couponId;
        })
      },
      cartReservation: { findMany: vi.fn(async () => []), updateMany: vi.fn(async () => ({ count: 0 })) },
      order: { count: vi.fn(async () => 0) },
      storeSettings: {
        findUnique: vi.fn(async () => ({ couponsEnabled: true, minOrderValuePaise: 0 }))
      }
    },
    redis: {
      get: vi.fn(async (key: string) => counters.get(key) ?? null),
      multi() {
        return fakeCounterMulti(this);
      },
      incr: vi.fn(async (key: string) => {
        const next = Number(counters.get(key) ?? 0) + 1;
        counters.set(key, String(next));
        return next;
      }),
      expire: vi.fn(async () => 1),
      set: vi.fn(async (key: string, value: string) => {
        counters.set(key, value);
        return 'OK';
      }),
      del: vi.fn(async (key: string) => Number(counters.delete(key)))
    },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance;
  const service = new CartService(fastify);
  return {
    counters,
    apply: (code: string) => service.applyCoupon(undefined, 'session_abc', { code }),
    read: () => service.getCart(undefined, 'session_abc')
  };
}

describe('a guest coupon with a limit per customer', () => {
  beforeEach(() => invalidateStorefrontCouponsCache());
  afterEach(() => invalidateStorefrontCouponsCache());

  it('stays on the cart when it may be used once', async () => {
    const guest = createGuestCart(1);
    expect(await guest.apply('FIRST')).toMatchObject({ coupon: { code: 'FIRST' }, discountAmount: 100 });
    expect(await guest.read()).toMatchObject({ coupon: { code: 'FIRST' }, discountAmount: 100 });
  });

  it.each([1, 2])('counts applying the same code again as one use (limit %i)', async (limit) => {
    const guest = createGuestCart(limit);
    await guest.apply('FIRST');
    await guest.apply('FIRST');
    expect(await guest.apply('FIRST')).toMatchObject({ coupon: { code: 'FIRST' } });
    expect([...guest.counters.values()]).toEqual(['1']);
  });

  it('gives the use back when another coupon replaces it', async () => {
    const guest = createGuestCart(1);
    await guest.apply('FIRST');
    expect(await guest.apply('SECOND')).toMatchObject({ coupon: { code: 'SECOND' } });
    expect(await guest.apply('FIRST')).toMatchObject({ coupon: { code: 'FIRST' } });
    expect([...guest.counters.values()]).toEqual(['1']);
  });
});
