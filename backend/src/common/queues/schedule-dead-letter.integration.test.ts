import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dlqJobOptions } from '@queues/queue-registry';
import { attachWorkerLogging } from '../../../queues/workers/worker-logging';

const redisUrl = process.env.REDIS_URL;
const connection = { url: redisUrl, maxRetriesPerRequest: null } as ConnectionOptions;

/** Real BullMQ and Redis, on a queue name of its own that is removed again. */
describe.skipIf(!redisUrl)('dead-letter entries of a schedule', () => {
  const name = `schedule-dead-letter-${crypto.randomUUID()}`;
  let deadLetter: Queue;
  let deadLetterWorker: Worker;

  beforeAll(() => {
    deadLetter = new Queue(name, { connection, defaultJobOptions: dlqJobOptions });
    deadLetterWorker = new Worker(name, async () => undefined, { connection });
  });

  afterAll(async () => {
    await deadLetterWorker?.close();
    await deadLetter?.obliterate({ force: true });
    await deadLetter?.close();
  });

  it('are one per schedule, with the latest failure', async () => {
    const worker = Object.assign(new EventEmitter(), { name: 'outbox-dispatch' });
    attachWorkerLogging(worker, pino({ level: 'silent' }), deadLetter);
    const entries = async () => (await deadLetter.getJobs(['completed'])).map(({ data }) => data as { errorMessage: string });

    for (const run of [1, 2, 3]) {
      const id = `repeat:outbox-dispatch:publish-pending:${run}`;
      worker.emit('failed', { id, name: 'publish-pending', attemptsMade: 3, opts: { attempts: 3 } }, new Error(`failure ${run}`));
      await vi.waitFor(async () => expect(await entries()).toEqual([expect.objectContaining({ errorMessage: `failure ${run}` })]), 5000);
    }
    worker.emit('failed', { id: 'send-1', name: 'send', attemptsMade: 1 }, new Error('lost'));
    await vi.waitFor(async () => expect(await entries()).toHaveLength(2), 5000);
  });
});
