import crypto from 'node:crypto';
import Redis from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { createShippingWorker } from '../../../queues/workers/shipping.worker';

const redisUrl = process.env.REDIS_URL;
type Deps = NonNullable<Parameters<typeof createShippingWorker>[2]>;
type Run = (job: { name: string; data: unknown; moveToDelayed: () => Promise<void> }) => Promise<void>;

/** The claim on an order that is being booked, in a real Redis. Order ids of its own, no database. */
describe.skipIf(!redisUrl)('two workers with a booking job of the same order (H8-6)', () => {
  const redis = new Redis(redisUrl ?? 'redis://localhost:6379', { lazyConnect: true });
  const orderId = crypto.randomUUID();
  const key = (id: string) => `shipping:booking-claim:${id}`;
  let running = 0;
  let mostAtOnce = 0;
  const prisma = {
    order: {
      // The first step of a booking. The order is gone, so the job ends right after it.
      findUnique: async () => {
        running += 1;
        mostAtOnce = Math.max(mostAtOnce, running);
        await new Promise((resolve) => setTimeout(resolve, 50));
        running -= 1;
        return null;
      }
    }
  };
  const startWorker = (): Run => {
    let run: Run | undefined;
    function FakeWorker(_name: string, processor: Run) {
      run = processor;
      return { on: () => undefined };
    }
    createShippingWorker({}, { add: async () => undefined } as never, {
      Worker: FakeWorker as unknown as NonNullable<Deps['Worker']>,
      prisma: prisma as unknown as NonNullable<Deps['prisma']>,
      createShippingProvider: () => null as never,
      redis
    });
    return run!;
  };
  const book = (run: Run, id = orderId) =>
    run({ name: 'create-shipment', data: { orderId: id }, moveToDelayed: async () => undefined }).then(
      () => 'done',
      (error: Error) => error.name
    );

  afterAll(async () => {
    await redis.del(key(orderId));
    redis.disconnect();
  });

  it('runs one at a time, puts the other off and leaves no claim behind', async () => {
    const [first, second] = [startWorker(), startWorker()];
    expect((await Promise.all([book(first), book(second)])).sort()).toEqual(['DelayedError', 'done']);
    expect(mostAtOnce).toBe(1);
    expect(await redis.exists(key(orderId))).toBe(0);
    expect(await book(second)).toBe('done');
  });

  it('does not hold up another order, and a claim left by a worker that died has an end', async () => {
    const [first, second] = [startWorker(), startWorker()];
    const running = book(first);
    await expect.poll(() => redis.pttl(key(orderId))).toBeGreaterThan(0);
    expect(await book(second, crypto.randomUUID())).toBe('done');
    expect(await running).toBe('done');
  });

  it('never takes away a claim that is not its own any more', async () => {
    const booking = book(startWorker());
    await expect.poll(() => redis.exists(key(orderId))).toBe(1);
    await redis.set(key(orderId), 'the claim of a later job', 'PX', 10_000);
    await booking;
    expect(await redis.get(key(orderId))).toBe('the claim of a later job');
  });
});
