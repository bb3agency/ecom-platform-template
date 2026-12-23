import crypto from 'node:crypto';
import { Queue, Worker, type ConnectionOptions, type Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OUTBOX_SWEEP_EVERY_MS, outboxSweepJobOptions } from '@common/plugins/bullmq.plugin';
import { defaultJobOptions } from '@queues/queue-registry';

const redisUrl = process.env.REDIS_URL;

/** The schedule of the outbox on a queue name of its own, and removes it again. */
describe.skipIf(!redisUrl)('the outbox schedule in Redis (L9-2)', () => {
  const connection = { url: redisUrl, maxRetriesPerRequest: null } as ConnectionOptions;
  const name = `outbox-schedule-${crypto.randomUUID()}`;
  const runs: Array<{ worker: number; from: number; to: number }> = [];
  let queue: Queue;
  let workers: Worker[] = [];
  let sweepMs = 0;

  beforeAll(() => {
    queue = new Queue(name, { connection, defaultJobOptions });
    workers = [0, 1].map(
      (worker) =>
        new Worker(
          name,
          async (job: Job) => {
            if (job.name !== 'publish-pending') return;
            const from = Date.now();
            await new Promise((resolve) => setTimeout(resolve, sweepMs));
            runs.push({ worker, from, to: Date.now() });
          },
          { connection, concurrency: 1 }
        )
    );
  });

  afterAll(async () => {
    await Promise.all(workers.map((worker) => worker.close()));
    await queue?.obliterate({ force: true });
    await queue?.close();
  });

  const schedule = (every: number, opts = outboxSweepJobOptions) =>
    queue.upsertJobScheduler('publish-pending', { every }, { name: 'publish-pending', data: {}, opts });

  it('replaces the earlier schedule, sweeps every 2 seconds and keeps few finished sweeps', async () => {
    // As left by the version before: every 10 seconds, finished sweeps kept for a day.
    await queue.addBulk(Array.from({ length: 1_500 }, () => ({ name: 'an-earlier-sweep', data: {}, opts: defaultJobOptions })));
    await expect.poll(() => queue.getCompletedCount(), { timeout: 20_000 }).toBeGreaterThanOrEqual(1_500);
    await schedule(10_000, {});
    await schedule(OUTBOX_SWEEP_EVERY_MS);
    expect(await queue.getJobSchedulersCount()).toBe(1);

    const count = runs.length;
    await expect.poll(() => runs.length, { timeout: 9_000 }).toBeGreaterThanOrEqual(count + 4);
    // The first run comes at once. After it one sweep every 2 seconds, not one per worker.
    const starts = runs.slice(-3).map(({ from }) => from);
    expect(starts[2]! - starts[0]!).toBeGreaterThan(OUTBOX_SWEEP_EVERY_MS * 2 - 500);
    expect(await queue.getCompletedCount()).toBeLessThanOrEqual(500);
  }, 40_000);

  it('does not pile up when a sweep takes longer than the time between two', async () => {
    sweepMs = 5_000;
    await new Promise((resolve) => setTimeout(resolve, 9_000));
    const counts = await queue.getJobCounts('waiting', 'delayed', 'active');
    expect(counts.waiting! + counts.delayed! + counts.active!).toBeLessThanOrEqual(3);
    sweepMs = 0;
  }, 20_000);
});
