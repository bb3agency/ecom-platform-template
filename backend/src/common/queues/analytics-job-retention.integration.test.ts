import crypto from 'node:crypto';
import { Queue, Worker, type ConnectionOptions, type JobsOptions } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createQueueRegistry, defaultJobOptions } from '@queues/queue-registry';

const redisUrl = process.env.REDIS_URL;

/** Uses a queue name of its own with the options of the analytics queue, and removes it again. */
describe.skipIf(!redisUrl)('finished analytics jobs in Redis (P8-1)', () => {
  const connection = { url: redisUrl, maxRetriesPerRequest: null } as ConnectionOptions;
  const name = `analytics-retention-${crypto.randomUUID()}`;
  let options: JobsOptions;
  let queue: Queue;
  let worker: Worker;

  beforeAll(async () => {
    const registry = createQueueRegistry(connection);
    options = registry.analytics.defaultJobOptions;
    await Promise.all(Object.values(registry).map((item) => item.close()));
    queue = new Queue(name, { connection });
    worker = new Worker(name, async () => undefined, { connection, concurrency: 100 });
  });

  afterAll(async () => {
    await worker?.close();
    await queue?.obliterate({ force: true });
    await queue?.close();
  });

  const allDone = () => expect
    .poll(() => queue.getJobCounts('waiting', 'active', 'prioritized'), { timeout: 20_000 })
    .toMatchObject({ waiting: 0, active: 0, prioritized: 0 });

  it('keeps at most 5000, and the next one clears a set that was already larger', async () => {
    // As written before the limit existed: still run, and kept by age only.
    await queue.addBulk(Array.from({ length: 5_200 }, () => ({ name: 'record-event', data: {}, opts: defaultJobOptions })));
    await allDone();
    expect(await queue.getCompletedCount()).toBe(5_200);

    await queue.add('record-event', {}, options);
    await allDone();
    expect(await queue.getCompletedCount()).toBe(5_000);
  }, 60_000);
});
