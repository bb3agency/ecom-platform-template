import type { FastifyInstance } from 'fastify';
import { CouponType } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CartService } from './cart.service';
import { buildShippingQuoteFingerprint } from './shipping-quote-fingerprint';

/**
 * Regression: `Cart.userId` is @unique, so a signed-in customer's `cartId` is stable for
 * the life of the account — it does not change when items are added, removed or
 * re-quantified. The stored shipping quote used to be validated on `cartId` alone, so a
 * quote taken on a 200 g cart was charged verbatim on a 20 kg cart and the merchant ate
 * the courier's bill. The quote must now only be honoured for the contents it was
 * computed for, and must still be honoured when nothing has changed.
 */

type CartItemRow = {
  variantId: string;
  quantity: number;
  priceSnapshot: number;
  variant: {
    id: string;
    weight: number | null;
    packageLengthCm: number | null;
    packageWidthCm: number | null;
    packageHeightCm: number | null;
    keepUpright: boolean | null;
  };
};

function item(variantId: string, quantity: number, weight: number): CartItemRow {
  return {
    variantId,
    quantity,
    priceSnapshot: 10000,
    variant: {
      id: variantId,
      weight,
      packageLengthCm: 10,
      packageWidthCm: 10,
      packageHeightCm: 10,
      keepUpright: false
    }
  };
}

type PrivateCartService = {
  persistShippingQuote: (
    userId: string | undefined,
    sessionToken: string | undefined,
    cartId: string,
    pincode: string,
    paymentMode: 'COD' | 'PREPAID',
    quote: { provider: 'DELHIVERY' | 'SHIPROCKET' | 'LOCAL'; shippingChargePaise: number; estimatedDays: number },
    cartFingerprint: string
  ) => Promise<void>;
  buildCartQuoteFingerprint: (cart: { coupon: unknown; items: CartItemRow[] }) => string;
  calculateDiscount: (
    subtotal: number,
    coupon: unknown,
    items: Array<{
      priceSnapshot: number;
      quantity: number;
      variant: { productId: string; product: { categoryId: string } };
    }>
  ) => number;
};

function buildHarness(initialItems: CartItemRow[]) {
  const store = new Map<string, string>();
  const cart = { id: 'cart_1', coupon: null as unknown, items: initialItems };
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
  const fastify = {
    redis: {
      set: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      }),
      get: vi.fn(async (key: string) => store.get(key) ?? null)
    },
    log,
    prisma: {
      cart: { findUnique: vi.fn(async () => cart) }
    }
  } as unknown as FastifyInstance;

  const service = new CartService(fastify);
  const priv = service as unknown as PrivateCartService;
  return { service, priv, cart, log, store };
}

const QUOTE = { provider: 'SHIPROCKET' as const, shippingChargePaise: 9500, estimatedDays: 3 };

async function storeQuoteForCurrentCart(h: ReturnType<typeof buildHarness>) {
  await h.priv.persistShippingQuote(
    'user_1',
    undefined,
    'cart_1',
    '500001',
    'PREPAID',
    QUOTE,
    h.priv.buildCartQuoteFingerprint(h.cart)
  );
}

describe('stored shipping quote is bound to the cart it was quoted for', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('honours the quote while the cart is unchanged (shown rate == charged rate)', async () => {
    const h = buildHarness([item('v1', 1, 200)]);
    await storeQuoteForCurrentCart(h);

    await expect(h.service.getStoredShippingQuote('user_1', undefined, 'cart_1', '500001', 'PREPAID')).resolves.toEqual({
      provider: 'SHIPROCKET',
      shippingChargePaise: 9500,
      estimatedDays: 3
    });
  });

  it('refuses the quote after items are ADDED to the same cart row', async () => {
    const h = buildHarness([item('v1', 1, 200)]);
    await storeQuoteForCurrentCart(h);

    // The exact production scenario: 1 x 200 g quoted, then 10 x 2 kg added within the TTL.
    h.cart.items.push(item('v2', 10, 2000));

    await expect(
      h.service.getStoredShippingQuote('user_1', undefined, 'cart_1', '500001', 'PREPAID')
    ).resolves.toBeNull();
    // Not silent: the discard is logged, and null makes the caller re-quote (no dead-end error).
    expect(h.log.info).toHaveBeenCalled();
  });

  it('refuses the quote after a quantity change alone', async () => {
    const h = buildHarness([item('v1', 1, 200)]);
    await storeQuoteForCurrentCart(h);
    h.cart.items[0]!.quantity = 9;
    await expect(
      h.service.getStoredShippingQuote('user_1', undefined, 'cart_1', '500001', 'PREPAID')
    ).resolves.toBeNull();
  });

  it('refuses the quote after an item is REMOVED', async () => {
    const h = buildHarness([item('v1', 1, 200), item('v2', 1, 2000)]);
    await storeQuoteForCurrentCart(h);
    h.cart.items.splice(1, 1);
    await expect(
      h.service.getStoredShippingQuote('user_1', undefined, 'cart_1', '500001', 'PREPAID')
    ).resolves.toBeNull();
  });

  it('refuses a legacy quote written before the fingerprint existed', async () => {
    const h = buildHarness([item('v1', 1, 200)]);
    h.store.set(
      'shipping:quote:user_1:500001:PREPAID',
      JSON.stringify({ cartId: 'cart_1', ...QUOTE })
    );
    await expect(
      h.service.getStoredShippingQuote('user_1', undefined, 'cart_1', '500001', 'PREPAID')
    ).resolves.toBeNull();
  });

  it('is insensitive to item ORDER — a reordered but identical cart still hits the cache', () => {
    const a = buildShippingQuoteFingerprint({ items: [
      { variantId: 'v1', quantity: 1, priceSnapshot: 100 },
      { variantId: 'v2', quantity: 2, priceSnapshot: 200 }
    ] });
    const b = buildShippingQuoteFingerprint({ items: [
      { variantId: 'v2', quantity: 2, priceSnapshot: 200 },
      { variantId: 'v1', quantity: 1, priceSnapshot: 100 }
    ] });
    expect(a).toBe(b);
  });

  it('changes when a FREE_SHIPPING coupon is attached (it moves the local-delivery rate)', () => {
    const items = [{ variantId: 'v1', quantity: 1, priceSnapshot: 100 }];
    expect(buildShippingQuoteFingerprint({ items })).not.toBe(
      buildShippingQuoteFingerprint({ items, couponId: 'c1', couponType: 'FREE_SHIPPING' })
    );
  });
});

describe('stored PERCENTAGE_OFF value above the cap cannot zero an order', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const cartItems = [
    { priceSnapshot: 100000, quantity: 1, variant: { productId: 'p1', product: { categoryId: 'c1' } } }
  ];

  it('clamps a pre-existing value of 500 instead of discounting the whole subtotal', () => {
    const h = buildHarness([]);
    const discount = h.priv.calculateDiscount(100000, {
      id: 'coupon_bad',
      code: 'OOPS',
      type: CouponType.PERCENTAGE_OFF,
      value: 500
    }, cartItems);

    // Before the fix this returned the full 100000 (a free order).
    expect(discount).toBe(99000);
    expect(discount).toBeLessThan(100000);
    // Loud, not silent: the corrupt row is reported so someone fixes the coupon.
    expect(h.log.error).toHaveBeenCalled();
  });

  it('leaves a healthy percentage coupon exactly as it was', () => {
    const h = buildHarness([]);
    const discount = h.priv.calculateDiscount(100000, {
      id: 'coupon_ok',
      code: 'SAVE20',
      type: CouponType.PERCENTAGE_OFF,
      value: 20
    }, cartItems);
    expect(discount).toBe(20000);
    expect(h.log.error).not.toHaveBeenCalled();
  });
});
