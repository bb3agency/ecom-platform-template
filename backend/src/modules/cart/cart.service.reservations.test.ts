import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateStorefrontCouponsCache } from '@common/coupons/coupons-feature';
import { CartService } from './cart.service';

type CartRow = { id: string; userId: string | null; sessionToken: string | null; couponId: string | null };
type ItemRow = { id: string; cartId: string; variantId: string; quantity: number; priceSnapshot: number };
type ReservationRow = { cartId: string; variantId: string; quantity: number; expiresAt: Date; createdAt: Date };
type DateFilter = { gt?: Date; lt?: Date };
type CartIdFilter = string | { not?: string; notIn?: string[] };

const MINUTE = 60 * 1000;

function matchesCart(filter: CartIdFilter | undefined, cartId: string): boolean {
  if (filter === undefined) return true;
  if (typeof filter === 'string') return filter === cartId;
  if (filter.notIn) return !filter.notIn.includes(cartId);
  return filter.not !== cartId;
}

function matchesDate(filter: DateFilter | undefined, value: Date): boolean {
  if (!filter) return true;
  return (!filter.gt || value > filter.gt) && (!filter.lt || value < filter.lt);
}

/** Small in-memory store, so the stock rule itself runs instead of a canned answer. */
function createStore(seed: {
  carts: CartRow[];
  items: ItemRow[];
  reservations: ReservationRow[];
  stock: Record<string, number>;
}, Service = CartService) {
  const { carts, items, reservations, stock } = seed;
  const variant = (id: string) => ({
    id,
    name: id,
    sku: id,
    price: 1000,
    isActive: true,
    productId: `product_${id}`,
    product: { categoryId: 'category', name: id, metaDescription: null, images: [] }
  });
  const withItems = (cart: CartRow) => ({
    ...cart,
    coupon: null,
    reservations: reservations.filter((row) => row.cartId === cart.id),
    items: items.filter((row) => row.cartId === cart.id).map((row) => ({ ...row, variant: variant(row.variantId) }))
  });
  const findCart = (where: { id?: string; userId?: string; sessionToken?: string }) =>
    carts.find((cart) =>
      Object.entries(where).every(([key, value]) => cart[key as keyof CartRow] === value)
    );
  const findReservation = (where: { cartId_variantId: { cartId: string; variantId: string } }) =>
    reservations.find(
      (row) =>
        row.cartId === where.cartId_variantId.cartId && row.variantId === where.cartId_variantId.variantId
    );

  const prisma = {
    storeSettings: { findUnique: async () => ({ minOrderValuePaise: 0, couponsEnabled: false }) },
    $queryRaw: async () => [],
    cart: {
      upsert: async ({ where, create }: { where: { userId?: string }; create: Partial<CartRow> }) => {
        let cart = findCart(where);
        if (!cart) {
          cart = { id: `cart_${carts.length + 1}`, userId: null, sessionToken: null, couponId: null, ...create };
          carts.push(cart);
        }
        return withItems(cart);
      },
      findUnique: async ({ where }: { where: { sessionToken?: string } }) => {
        const cart = findCart(where);
        return cart ? withItems(cart) : null;
      },
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => withItems(findCart(where)!),
      count: async ({ where }: { where: { id: string } }) => (findCart(where) ? 1 : 0),
      delete: async ({ where }: { where: { id: string } }) => {
        carts.splice(carts.findIndex((cart) => cart.id === where.id), 1);
        for (const table of [items, reservations] as Array<Array<{ cartId: string }>>) {
          for (let index = table.length - 1; index >= 0; index -= 1) {
            if (table[index]!.cartId === where.id) table.splice(index, 1);
          }
        }
      }
    },
    cartItem: {
      findFirst: async ({ where }: { where: Partial<ItemRow> }) => {
        const row = items.find((item) =>
          Object.entries(where).every(([key, value]) => item[key as keyof ItemRow] === value)
        );
        return row ? { ...row, variant: variant(row.variantId) } : null;
      },
      findMany: async ({ where }: { where: { cartId: string | { in: string[] } } }) =>
        items.filter((row) =>
          typeof where.cartId === 'string' ? row.cartId === where.cartId : where.cartId.in.includes(row.cartId)
        ),
      create: async ({ data }: { data: Omit<ItemRow, 'id'> }) => {
        items.push({ id: `item_${items.length + 1}`, ...data });
      },
      updateMany: async ({ where, data }: { where: { id: string; quantity: number }; data: { quantity: number } }) => {
        const row = items.find((item) => item.id === where.id && item.quantity === where.quantity);
        if (row) row.quantity = data.quantity;
        return { count: row ? 1 : 0 };
      }
    },
    productVariant: { findFirst: async ({ where }: { where: { id: string } }) => variant(where.id) },
    inventory: {
      findUnique: async ({ where }: { where: { variantId: string } }) => ({ quantity: stock[where.variantId] ?? 0 })
    },
    cartReservation: {
      findUnique: async ({ where }: { where: Parameters<typeof findReservation>[0] }) =>
        findReservation(where) ?? null,
      findMany: async ({ where }: { where: { cartId: string } }) =>
        reservations.filter((row) => row.cartId === where.cartId),
      aggregate: async ({ where }: { where: { variantId: string; cartId?: CartIdFilter; expiresAt?: DateFilter } }) => ({
        _sum: {
          quantity: reservations
            .filter(
              (row) =>
                row.variantId === where.variantId &&
                matchesCart(where.cartId, row.cartId) &&
                matchesDate(where.expiresAt, row.expiresAt)
            )
            .reduce((sum, row) => sum + row.quantity, 0)
        }
      }),
      updateMany: async ({
        where,
        data
      }: {
        where: { cartId: string; expiresAt?: DateFilter; createdAt?: DateFilter };
        data: Partial<ReservationRow>;
      }) => {
        const rows = reservations.filter(
          (row) =>
            row.cartId === where.cartId &&
            matchesDate(where.expiresAt, row.expiresAt) &&
            matchesDate(where.createdAt, row.createdAt)
        );
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      },
      upsert: async ({
        where,
        create,
        update
      }: {
        where: Parameters<typeof findReservation>[0];
        create: Omit<ReservationRow, 'createdAt'> & { createdAt?: Date };
        update: Partial<ReservationRow>;
      }) => {
        const row = findReservation(where);
        if (row) Object.assign(row, update);
        else reservations.push({ createdAt: new Date(), ...create });
      }
    }
  };
  const fastify = {
    prisma: { ...prisma, $transaction: async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma) },
    queues: { analytics: { add: vi.fn() } },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance;
  return { service: new Service(fastify), items, reservations };
}

const userCart: CartRow = { id: 'user_cart', userId: 'user_1', sessionToken: null, couponId: null };
const guestCart: CartRow = { id: 'guest_cart', userId: null, sessionToken: 'session_1', couponId: null };
const NOW = new Date('2026-12-22T10:00:00.000Z');
const minutesFromNow = (minutes: number) => new Date(NOW.getTime() + minutes * MINUTE);

function line(cartId: string, variantId: string, quantity: number): ItemRow {
  return { id: `${cartId}_${variantId}`, cartId, variantId, quantity, priceSnapshot: 1000 };
}

function hold(cartId: string, variantId: string, quantity: number, takenAt: number, expires: number): ReservationRow {
  return {
    cartId,
    variantId,
    quantity,
    createdAt: minutesFromNow(takenAt),
    expiresAt: minutesFromNow(expires)
  };
}

describe('CartService stock holds', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    invalidateStorefrontCouponsCache();
  });
  afterEach(() => {
    vi.useRealTimers();
    invalidateStorefrontCouponsCache();
  });

  it('merges a guest cart whose own hold covers all of the stock', async () => {
    const { service, items, reservations } = createStore({
      carts: [{ ...userCart }, { ...guestCart }],
      items: [line('guest_cart', 'jar', 5)],
      reservations: [hold('guest_cart', 'jar', 5, -5, 15)],
      stock: { jar: 5 }
    });

    await service.mergeGuestCart('user_1', 'session_1');

    expect(items).toEqual([expect.objectContaining({ cartId: 'user_cart', variantId: 'jar', quantity: 5 })]);
    expect(reservations).toEqual([expect.objectContaining({ cartId: 'user_cart', variantId: 'jar', quantity: 5 })]);
  });

  it('keeps the rest of the guest cart when one line is short of stock', async () => {
    const { service, items } = createStore({
      carts: [{ ...userCart }, { ...guestCart }],
      items: [line('guest_cart', 'jar', 4), line('guest_cart', 'box', 2), line('guest_cart', 'tin', 1)],
      reservations: [hold('another_shopper', 'jar', 3, -5, 15)],
      stock: { jar: 5, box: 10, tin: 0 }
    });

    await service.mergeGuestCart('user_1', 'session_1');

    expect(Object.fromEntries(items.map((item) => [item.variantId, item.quantity]))).toEqual({
      jar: 2,
      box: 2,
      tin: 1
    });
    expect(items.every((item) => item.cartId === 'user_cart')).toBe(true);
  });

  it('does not reset the age of a hold when it moves to the signed-in cart', async () => {
    const { service, reservations } = createStore({
      carts: [{ ...userCart }, { ...guestCart }],
      items: [line('guest_cart', 'jar', 1)],
      reservations: [hold('guest_cart', 'jar', 1, -115, 4)],
      stock: { jar: 5 }
    });

    await service.mergeGuestCart('user_1', 'session_1');

    expect(reservations[0]).toMatchObject({ createdAt: minutesFromNow(-115), expiresAt: minutesFromNow(4) });
  });

  it('renews a hold on each cart touch until the maximum hold time, then lets it run out', async () => {
    const { service, reservations } = createStore({
      carts: [{ ...userCart }],
      items: [line('user_cart', 'jar', 1)],
      reservations: [hold('user_cart', 'jar', 1, 0, 20)],
      stock: { jar: 1 }
    });

    let lastExpiry = 0;
    for (let elapsed = 15; elapsed <= 240; elapsed += 15) {
      vi.setSystemTime(minutesFromNow(elapsed));
      await service.updateItem('user_1', undefined, 'user_cart_jar', { quantity: 1 });
      lastExpiry = Math.max(lastExpiry, reservations[0]!.expiresAt.getTime());
    }

    expect(lastExpiry).toBeGreaterThan(minutesFromNow(60).getTime());
    expect(lastExpiry).toBeLessThanOrEqual(minutesFromNow(120).getTime());
  });

  it.each(['', '20m', '0'])('CART_RESERVATION_TTL_MINUTES=%j holds the stock for the default 20 minutes', async (ttl) => {
    vi.stubEnv('CART_RESERVATION_TTL_MINUTES', ttl);
    vi.resetModules();
    const { CartService: FreshCartService } = await import('./cart.service');
    vi.unstubAllEnvs();
    const { service, reservations } = createStore({
      carts: [{ ...userCart }],
      items: [line('user_cart', 'jar', 1)],
      reservations: [],
      stock: { jar: 1 }
    }, FreshCartService);

    await service.updateItem('user_1', undefined, 'user_cart_jar', { quantity: 1 });

    expect(reservations).toEqual([expect.objectContaining({ expiresAt: minutesFromNow(20) })]);
  });

  it('never shortens the longer window that checkout granted', async () => {
    const { service, reservations } = createStore({
      carts: [{ ...userCart }],
      items: [line('user_cart', 'jar', 1)],
      reservations: [hold('user_cart', 'jar', 1, 0, 30)],
      stock: { jar: 1 }
    });

    await service.getCart('user_1', undefined);

    expect(reservations[0]!.expiresAt).toEqual(minutesFromNow(30));
  });

  it('takes the hold again for the rest of an idle cart when one line changes', async () => {
    const { service, reservations } = createStore({
      carts: [{ ...userCart }],
      items: [line('user_cart', 'jar', 1), line('user_cart', 'box', 4), line('user_cart', 'tin', 2)],
      reservations: [
        // `box` lapsed and has not been swept yet; `tin` was swept already.
        hold('user_cart', 'box', 4, -30, -5),
        hold('another_shopper', 'tin', 1, -3, 17)
      ],
      stock: { jar: 5, box: 4, tin: 2 }
    });

    await service.updateItem('user_1', undefined, 'user_cart_jar', { quantity: 2 });

    const mine = reservations.filter((row) => row.cartId === 'user_cart' && row.expiresAt > new Date());
    expect(Object.fromEntries(mine.map((row) => [row.variantId, row.quantity]))).toEqual({
      jar: 2,
      box: 4,
      // Another shopper took one of the two while this cart was idle.
      tin: 1
    });
  });

  it('rejects a quantity change that lost a race instead of overwriting it', async () => {
    const { service, items } = createStore({
      carts: [{ ...userCart }],
      items: [line('user_cart', 'jar', 1)],
      reservations: [],
      stock: { jar: 9 }
    });
    const inventorySpy = vi
      .spyOn(service as unknown as { assertInventory: (a: number, b: number) => void }, 'assertInventory')
      .mockImplementation(() => {
        items[0] = { ...items[0]!, quantity: 7 };
      });

    // The row is read before the concurrent write lands, so the compare-and-set must miss.
    await expect(
      service.updateItem('user_1', undefined, 'user_cart_jar', { quantity: 2 })
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
    expect(items[0]!.quantity).toBe(7);
    inventorySpy.mockRestore();
  });
});
