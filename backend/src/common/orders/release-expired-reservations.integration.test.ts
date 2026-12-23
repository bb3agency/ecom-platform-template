import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCartCleanupWorker } from '@queues/workers/cart-cleanup.worker';

const databaseUrl = process.env.DATABASE_URL;

/** Runs the real clean-up job on a copy of the empty holds table in a schema of its own. */
describe.skipIf(!databaseUrl)('the clean-up of lapsed stock holds', () => {
  const schema = 'lapsed_holds_test';
  const url = new URL(databaseUrl ?? 'postgresql://localhost/unused');
  url.searchParams.set('schema', schema);
  url.searchParams.set('connection_limit', '3');
  // A database server whose clock runs ahead of UTC, as many do.
  url.searchParams.set('options', '-c timezone=Asia/Kolkata');
  const prisma = new PrismaClient({ datasourceUrl: url.toString() });
  const MINUTE_MS = 60_000;

  const addHold = async (minutesLeft: number) => {
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + minutesLeft * MINUTE_MS);
    await prisma.cartReservation.create({ data: { id, cartId: id, variantId: id, quantity: 1, expiresAt } });
    return id;
  };
  const holds = async () => (await prisma.cartReservation.findMany({ select: { id: true } })).map(({ id }) => id).sort();
  const cleanUp = async () => {
    let run: ((job: { name: string; data: unknown }) => Promise<void>) | undefined;
    createCartCleanupWorker({}, {
      prisma,
      Worker: function FakeWorker(_queue: string, processor: typeof run) {
        run = processor;
      } as never
    });
    await run!({ name: 'release-expired-reservations', data: {} });
  };

  beforeAll(async () => {
    // Left behind when an earlier run was stopped.
    await prisma.$executeRaw`DROP SCHEMA IF EXISTS "lapsed_holds_test" CASCADE`;
    await prisma.$executeRaw`CREATE SCHEMA "lapsed_holds_test"`;
    await prisma.$executeRaw`CREATE TABLE "lapsed_holds_test"."CartReservation" (LIKE "public"."CartReservation" INCLUDING ALL)`;
  });

  afterAll(async () => {
    await prisma.$executeRaw`DROP SCHEMA IF EXISTS "lapsed_holds_test" CASCADE`;
    await prisma.$disconnect();
  });

  it('removes lapsed holds only, whatever time zone the database is set to', async () => {
    await addHold(-1);
    const live = [await addHold(1), await addHold(30)].sort();
    await cleanUp();
    expect(await holds()).toEqual(live);
    await prisma.cartReservation.deleteMany();
  });

  it('leaves a hold that an order is working on for the next run, without waiting for it (R5-3)', async () => {
    const [busy] = [await addHold(-1), await addHold(-1)];
    await prisma.$transaction(async (order) => {
      await order.cartReservation.update({ where: { id: busy }, data: { quantity: 1 } });
      const waited = new Promise((resolve) => setTimeout(() => resolve('waited'), 2000));
      expect(await Promise.race([cleanUp().then(() => 'done'), waited])).toBe('done');
    });
    expect(await holds()).toEqual([busy]);
    await cleanUp();
    expect(await holds()).toEqual([]);
  });
});
