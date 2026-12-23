import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { type AnalyticsEventType, PrismaClient } from '@prisma/client';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { AnalyticsService } from './analytics.service';

const databaseUrl = process.env.DATABASE_URL;

/** Writes its own events on a day no store has data for, and removes them again. */
describe.skipIf(!databaseUrl)('getFunnel against Postgres (MTH2-2)', () => {
  const unique = `funnel-test-${crypto.randomUUID()}`;
  const day = new Date(Date.UTC(1971, 0, 1 + crypto.randomInt(3000), 6));
  const range = { from: day.toISOString(), to: new Date(day.getTime() + 3_600_000).toISOString() };
  let prisma: PrismaClient;
  let service: AnalyticsService;

  beforeAll(() => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    service = new AnalyticsService({ prisma } as unknown as FastifyInstance);
  });
  afterEach(async () => {
    await prisma.analyticsEvent.deleteMany({ where: { payload: { path: ['test'], equals: unique } } });
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  const record = (events: Array<[AnalyticsEventType, string, string?]>) =>
    prisma.analyticsEvent.createMany({
      data: events.map(([eventType, sessionId, userId]) => ({
        eventType,
        sessionId,
        ...(userId ? { userId } : {}),
        payload: { test: unique },
        occurredAt: day
      }))
    });
  const counts = async () => (await service.getFunnel(range)).steps.map((step) => step.count);

  it('counts one signed-in shopper once at every stage, however many products and orders', async () => {
    const user = `${unique}-u1`;
    await record([
      ['PRODUCT_VIEW', `${unique}-browser`],
      ['PRODUCT_VIEW', 'product:honey'],
      ['ADD_TO_CART', `${unique}-browser`],
      ['ADD_TO_CART', `user:${user}`, user],
      ['CHECKOUT_STARTED', `${unique}-browser`, user],
      ['CHECKOUT_STARTED', `prepare:${user}`, user],
      ['PAYMENT_INITIATED', 'order:1', user],
      ['PAYMENT_INITIATED', 'order:2', user],
      ['PAYMENT_INITIATED', 'order:3', user],
      ['PURCHASE', `${unique}-browser`, user],
      ['PURCHASE', 'order-1', user],
      ['PURCHASE', 'order-2', user],
      ['PURCHASE', 'order-3', user]
    ]);

    expect(await counts()).toEqual([1, 1, 1, 1, 1]);
  });

  it('counts two guests on one product as two, and their server-side carts not again', async () => {
    await record([
      ['PRODUCT_VIEW', `${unique}-a`],
      ['PRODUCT_VIEW', `${unique}-b`],
      ['PRODUCT_VIEW', 'product:honey'],
      ['ADD_TO_CART', `${unique}-a`],
      ['ADD_TO_CART', `${unique}-cart-token-a`]
    ]);

    expect(await counts()).toEqual([2, 1, 0, 0, 0]);
  });

  it('counts the same events when the database session is not in UTC (N6-8)', async () => {
    await record([['PRODUCT_VIEW', `${unique}-a`]]);
    const url = new URL(databaseUrl!);
    url.searchParams.set('options', '-c TimeZone=Asia/Kolkata');
    const indian = new PrismaClient({ datasourceUrl: url.toString() });
    try {
      expect(await indian.$queryRaw`SELECT current_setting('TimeZone') AS zone`).toEqual([{ zone: 'Asia/Kolkata' }]);
      const { steps } = await new AnalyticsService({ prisma: indian } as unknown as FastifyInstance).getFunnel(range);
      expect(steps[0]).toMatchObject({ eventType: 'PRODUCT_VIEW', count: 1 });
    } finally {
      await indian.$disconnect();
    }
  });

  it('never shows more than 100%: a buyer who viewed nothing in the period is not in the funnel', async () => {
    await record([
      ['PRODUCT_VIEW', `${unique}-a`],
      ['PURCHASE', 'order-1', `${unique}-u1`],
      ['PURCHASE', 'order-2', `${unique}-u2`]
    ]);

    expect(await counts()).toEqual([1, 0, 0, 0, 0]);
  });
});
