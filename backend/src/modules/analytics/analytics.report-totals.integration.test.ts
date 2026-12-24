import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { OrderStatus, PrismaClient, ShipmentStatus, type ShippingProvider } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DashboardService } from '@modules/dashboard/dashboard.service';
import { AnalyticsService } from './analytics.service';

const databaseUrl = process.env.DATABASE_URL;
const counted: OrderStatus[] = ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'REFUNDED'];

/**
 * The reports add up in the database. Here every order line is read and added up one by one, as the
 * reports did before, and both results are compared. Own rows on a day no store has data for.
 */
describe.skipIf(!databaseUrl)('report totals against adding up every line (P8-3)', () => {
  const unique = `report-${crypto.randomUUID()}`;
  const day = Date.UTC(1961, 0, 1 + crypto.randomInt(3000), 6);
  const at = (ms: number) => new Date(day + ms);
  const HOUR = 3_600_000;
  let prisma: PrismaClient;
  let analytics: AnalyticsService;
  let dashboard: DashboardService;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    analytics = new AnalyticsService({ prisma } as unknown as FastifyInstance);
    dashboard = new DashboardService({ prisma } as unknown as FastifyInstance);

    const user = await prisma.user.create({ data: { email: `${unique}@example.com`, passwordHash: 'x' } });
    // Sizes 0-1 and 2-3 share a product, products 0 and 1 share a category; the last ones are off sale.
    const variantIds: string[] = [];
    for (const [index, category] of ['a', 'a', 'b', 'c'].entries()) {
      const product = await prisma.product.create({
        data: {
          name: `${unique}-p${index}`,
          slug: `${unique}-p${index}`,
          description: '',
          isActive: index !== 3,
          category: { connectOrCreate: { where: { slug: `${unique}-${category}` }, create: { slug: `${unique}-${category}`, name: `Cat ${category}` } } },
          variants: {
            create: [0, 1].map((size) => ({ sku: `${unique}-${index}-${size}`, name: `S${size}`, price: 1, isActive: size === 0 }))
          }
        },
        include: { variants: { orderBy: { sku: 'asc' } } }
      });
      variantIds.push(...product.variants.map((variant) => variant.id));
    }

    const statuses = Object.values(OrderStatus);
    const providers: ShippingProvider[] = ['DELHIVERY', 'SHIPROCKET', 'LOCAL'];
    const shipmentStatuses = Object.values(ShipmentStatus);
    // One before the range, on its first and last millisecond, one after it, the rest inside.
    const times = [-1, 0, HOUR, HOUR + 1, ...Array.from({ length: 50 }, (_, i) => 1 + i * 1000)];
    for (const [i, ms] of times.entries()) {
      const lines = [0, 1, 2, 3, 1][i % 5]!; // some orders have no lines
      const status = i < 4 ? 'DELIVERED' : statuses[i % statuses.length]!;
      const createdAt = at(ms);
      await prisma.order.create({
        data: {
          orderNumber: `${unique}-${i}`,
          userId: user.id,
          status,
          shippingAddress: {},
          subtotal: 101 * i,
          total: 1000 + 101 * i,
          createdAt,
          items: {
            create: Array.from({ length: lines }, (_, n) => {
              const v = (i * 3 + n) % variantIds.length;
              return {
                variantId: variantIds[v]!,
                productName: `P${v}`,
                variantName: `S${v}`,
                sku: 's',
                quantity: 1 + ((i + n) % 4),
                unitPrice: 0,
                totalPrice: 137 * (i + 1) + 11 * n + v
              };
            })
          },
          ...(i % 4 === 3
            ? {}
            : {
                shipment: {
                  create: {
                    provider: providers[i % 3]!,
                    status: shipmentStatuses[(i * 7) % shipmentStatuses.length]!,
                    // Booked at other times than ordered: the report goes by the shipment's own time.
                    createdAt: at(i % 2 ? ms : HOUR - ms)
                  }
                }
              })
        }
      });
    }
    // Two lines near the largest amount one line can hold: their sum needs more than 32 bits.
    // The same size under an older name, with less revenue.
    for (const [i, totalPrice] of [2_000_000_000, 2_000_000_000, 50].entries()) {
      await prisma.order.create({
        data: {
          orderNumber: `${unique}-big${i}`,
          userId: user.id,
          status: 'REFUNDED',
          shippingAddress: {},
          subtotal: totalPrice,
          total: totalPrice,
          createdAt: at(10),
          items: {
            create: { variantId: variantIds[7]!, productName: i === 2 ? 'Old name' : 'P7', variantName: 'S7', sku: 's', quantity: 2, unitPrice: 0, totalPrice }
          },
          shipment: { create: { provider: 'LOCAL', status: 'DELIVERED', createdAt: at(10) } }
        }
      });
    }
  }, 60_000);

  afterAll(async () => {
    // By name, not by id: an id left undefined by a failed setup would match every row.
    const order = { orderNumber: { startsWith: unique } };
    await prisma.shipment.deleteMany({ where: { order } });
    await prisma.orderItem.deleteMany({ where: { order } });
    await prisma.order.deleteMany({ where: order });
    await prisma.user.deleteMany({ where: { email: `${unique}@example.com` } });
    await prisma.product.deleteMany({ where: { slug: { startsWith: unique } } });
    await prisma.category.deleteMany({ where: { slug: { startsWith: unique } } });
    await prisma.$disconnect();
  });

  const share = (part: number, all: number) => (all > 0 ? Number(((part / all) * 100).toFixed(2)) : 0);

  async function categoriesLineByLine(from: Date, to: Date) {
    const orders = await prisma.order.findMany({
      where: { createdAt: { gte: from, lte: to }, status: { in: counted } },
      select: { items: { select: { totalPrice: true, variant: { select: { product: { select: { category: true } } } } } } }
    });
    const totals = new Map<string, { categoryId: string; categoryName: string; revenuePaise: number }>();
    for (const item of orders.flatMap((order) => order.items)) {
      const { id, name } = item.variant.product.category;
      const entry = totals.get(id) ?? { categoryId: id, categoryName: name, revenuePaise: 0 };
      entry.revenuePaise += item.totalPrice;
      totals.set(id, entry);
    }
    const all = [...totals.values()].reduce((sum, entry) => sum + entry.revenuePaise, 0);
    return [...totals.values()]
      .map((entry) => ({ ...entry, sharePercent: share(entry.revenuePaise, all) }))
      .sort((a, b) => b.revenuePaise - a.revenuePaise);
  }

  async function providersLineByLine(from: Date, to: Date) {
    const shipments = await prisma.shipment.findMany({
      where: { createdAt: { gte: from, lte: to }, order: { status: { in: counted } } },
      select: { provider: true, status: true, order: { select: { total: true } } }
    });
    const totals = new Map<string, { shipmentsCount: number; revenuePaise: number; deliveredCount: number }>();
    for (const shipment of shipments) {
      const entry = totals.get(shipment.provider) ?? { shipmentsCount: 0, revenuePaise: 0, deliveredCount: 0 };
      entry.shipmentsCount += 1;
      entry.revenuePaise += shipment.order.total;
      entry.deliveredCount += shipment.status === 'DELIVERED' ? 1 : 0;
      totals.set(shipment.provider, entry);
    }
    return {
      providers: [...totals].map(([provider, entry]) => ({
        provider, ...entry, sharePercent: share(entry.shipmentsCount, shipments.length)
      })),
      totalShipments: shipments.length
    };
  }

  async function topProductsLineByLine(from: Date, to: Date, limit: number) {
    const items = await prisma.orderItem.findMany({
      where: { order: { createdAt: { gte: from, lte: to }, status: { in: counted } } }
    });
    const totals = new Map<string, { variantId: string; quantitySold: number; revenuePaise: number }>();
    for (const item of items) {
      const entry = totals.get(item.variantId) ?? { variantId: item.variantId, quantitySold: 0, revenuePaise: 0 };
      entry.quantitySold += item.quantity;
      entry.revenuePaise += item.totalPrice;
      totals.set(item.variantId, entry);
    }
    return [...totals.values()].sort((a, b) => b.revenuePaise - a.revenuePaise).slice(0, limit);
  }

  it.each([
    ['the whole range', 0, HOUR],
    ['one millisecond more on both sides', -1, HOUR + 1],
    ['one millisecond less on both sides', 1, HOUR - 1],
    ['a part of it', 5_000, 25_000],
    ['a single moment', 0, 0],
    ['a range without orders', -10 * HOUR, -9 * HOUR]
  ])('%s: the same numbers', async (_name, start, end) => {
    const from = at(start);
    const to = at(end);
    const query = { from: from.toISOString(), to: to.toISOString() };

    expect((await analytics.getCategoryBreakdown(query)).items).toEqual(await categoriesLineByLine(from, to));

    const byProvider = (a: { provider: string }, b: { provider: string }) => a.provider.localeCompare(b.provider);
    const providers = await analytics.getShippingProviderStats(query);
    const counts = providers.providers.map((entry) => entry.shipmentsCount);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
    const expected = await providersLineByLine(from, to);
    expect(providers.totalShipments).toBe(expected.totalShipments);
    expect(providers.providers.sort(byProvider)).toEqual(expected.providers.sort(byProvider));

    for (const limit of [3, 100]) {
      const { items } = await dashboard.getTopProducts({ ...query, limit });
      expect(items.map(({ variantId, quantitySold, revenuePaise }) => ({ variantId, quantitySold, revenuePaise })))
        .toEqual(await topProductsLineByLine(from, to, limit));
    }
  });

  it('adds up amounts above 32 bits, refunds and all, and shows the usual name of a renamed product', async () => {
    const { items } = await dashboard.getTopProducts({ from: at(0).toISOString(), to: at(HOUR).toISOString(), limit: 1 });
    expect(items[0]).toMatchObject({ productName: 'P7', variantName: 'S7' });
    expect(items[0]!.revenuePaise).toBeGreaterThan(4_000_000_000);
  });

  it('does not load the single order lines or parcels', async () => {
    const queries: string[] = [];
    const watched = prisma.$extends({
      query: { $allModels: { $allOperations: ({ model, operation, args, query }) => { queries.push(`${model}.${operation}`); return query(args); } } }
    });
    const query = { from: at(0).toISOString(), to: at(HOUR).toISOString() };
    const app = { prisma: watched } as unknown as FastifyInstance;
    await new AnalyticsService(app).getCategoryBreakdown(query);
    await new AnalyticsService(app).getShippingProviderStats(query);
    await new DashboardService(app).getTopProducts(query);
    expect(queries.filter((name) => /^(Order|OrderItem|Shipment)\.find/.test(name))).toEqual([]);
  });
});
