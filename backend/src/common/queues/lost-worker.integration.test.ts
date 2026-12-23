import crypto from 'node:crypto';
import { Queue, Worker, type ConnectionOptions, type Job, type JobsOptions, type WorkerOptions } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createQueueRegistry,
  defaultJobOptions,
  MAX_STALLED_COUNT,
  MAX_STALLED_COUNT_MESSAGES
} from '@queues/queue-registry';
import { createAnalyticsWorker } from '../../../queues/workers/analytics.worker';
import { createCartCleanupWorker } from '../../../queues/workers/cart-cleanup.worker';
import { createDeadLetterWorker } from '../../../queues/workers/dead-letter.worker';
import { createInventoryAlertsWorker } from '../../../queues/workers/inventory-alerts.worker';
import { createNotificationsWorker } from '../../../queues/workers/notifications.worker';
import { createOrderProcessingWorker } from '../../../queues/workers/order-processing.worker';
import { createOutboxDispatchWorker } from '../../../queues/workers/outbox-dispatch.worker';
import { createReconciliationWorker } from '../../../queues/workers/reconciliation.worker';
import { createRefundsWorker } from '../../../queues/workers/refunds.worker';
import { createShippingWorker } from '../../../queues/workers/shipping.worker';

const redisUrl = process.env.REDIS_URL;
const connection = { url: redisUrl, maxRetriesPerRequest: null } as ConnectionOptions;

/** The options every worker is really created with, by queue name. */
function collectWorkerOptions(): Map<string, WorkerOptions> {
  const found = new Map<string, WorkerOptions>();
  function WorkerSpy(name: string, _processor: unknown, options: WorkerOptions) {
    found.set(name, options);
    return { on: () => undefined };
  }
  const deps = { Worker: WorkerSpy as never, prisma: {} as never };
  const queue = { add: async () => undefined } as never;
  createOrderProcessingWorker(connection, queue, queue, {} as never, queue, queue, deps);
  createShippingWorker(connection, queue, deps);
  for (const create of [
    createNotificationsWorker,
    createInventoryAlertsWorker,
    createRefundsWorker,
    createCartCleanupWorker,
    createAnalyticsWorker,
    createOutboxDispatchWorker,
    createReconciliationWorker,
    createDeadLetterWorker
  ]) {
    create(connection, deps);
  }
  return found;
}

/** Real BullMQ and Redis, on a queue name of its own that is removed again. */
describe.skipIf(!redisUrl)('a job whose worker dies (H8-1)', () => {
  const workers = collectWorkerOptions();
  const name = `lost-worker-${crypto.randomUUID()}`;
  let options: { messages: JobsOptions; webhooks: JobsOptions };
  let queue: Queue;

  beforeAll(async () => {
    const registry = createQueueRegistry(connection);
    options = { messages: registry.notifications.defaultJobOptions, webhooks: registry.orderProcessing.defaultJobOptions };
    await Promise.all(Object.values(registry).map((item) => item.close()));
    queue = new Queue(name, { connection, defaultJobOptions });
  });

  afterAll(async () => {
    await queue?.obliterate({ force: true });
    await queue?.close();
  });

  /** A worker with the limits of the refunds worker, only faster to notice a lost job. */
  const startWorker = (run: (job: Job) => Promise<void>) => {
    const options = { ...workers.get('refunds')!, lockDuration: 100, lockRenewTime: 40, stalledInterval: 60 };
    const worker = new Worker(name, run, options);
    worker.on('error', () => undefined);
    return worker;
  };
  /** Starts the job, and is gone before it answers. */
  const loseWorker = async () => {
    let started: () => void = () => undefined;
    const hasStarted = new Promise<void>((resolve) => (started = resolve));
    const worker = startWorker(() => {
      started();
      return new Promise<void>(() => undefined);
    });
    await hasStarted;
    await worker.close(true);
  };

  it('every worker gives a job more than the single second chance BullMQ gives by itself', () => {
    expect(workers.size).toBe(10);
    for (const [queueName, { maxStalledCount }] of workers) {
      expect(maxStalledCount, queueName).toBe(
        queueName === 'notifications' ? MAX_STALLED_COUNT_MESSAGES : MAX_STALLED_COUNT
      );
    }
  });

  it('is run again after its worker was lost three times', async () => {
    const job = await queue.add('refund', {});
    for (let i = 0; i < 3; i += 1) await loseWorker();

    let runs = 0;
    const worker = startWorker(async () => void (runs += 1));
    await expect.poll(() => job.getState(), { timeout: 10_000 }).toBe('completed');
    expect(runs).toBe(1);
    await worker.close();
  }, 30_000);

  it('ends after 20 more runs when it is the job itself that ends its worker', async () => {
    const job = await queue.add('poison', {});
    let runs = 0;
    for (; runs < MAX_STALLED_COUNT + 1; runs += 1) await loseWorker();

    const worker = startWorker(async () => void (runs += 1));
    await expect.poll(() => job.getState(), { timeout: 10_000 }).toBe('failed');
    expect(runs).toBe(MAX_STALLED_COUNT + 1);
    await worker.close();
  }, 60_000);

  it.each([
    ['messages', 10, 'a mail service that is away (H8-2)'],
    ['webhooks', 4, 'a database that is away (H8-3)']
  ] as const)('%s are tried for %i minutes, which outlasts %s', (kind, minutes, _reason) => {
    const { attempts, backoff } = options[kind] as { attempts: number; backoff: { type: string; delay: number } };
    expect(backoff.type).toBe('exponential');
    const waits = Array.from({ length: attempts - 1 }, (_, i) => backoff.delay * 2 ** i);
    const total = waits.reduce((sum, wait) => sum + wait, 0);
    expect(total).toBeGreaterThan(minutes * 60_000);
    // The mail service forgets after 24 hours which messages it has sent.
    expect(total).toBeLessThan(60 * 60_000);
  });
});
