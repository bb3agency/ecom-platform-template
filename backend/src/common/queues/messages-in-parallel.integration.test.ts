import crypto from 'node:crypto';
import { Queue, Worker, type ConnectionOptions, type Job, type JobsOptions, type Processor, type WorkerOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as alerts from '@modules/notifications/notification-failure-alert';
import { Msg91Adapter } from '@modules/notifications/adapters/msg91.adapter';
import { ResendAdapter } from '@modules/notifications/adapters/resend.adapter';
import { createNotificationsWorker } from '../../../queues/workers/notifications.worker';

const redisUrl = process.env.REDIS_URL;
const connection = { url: redisUrl, maxRetriesPerRequest: null } as ConnectionOptions;

/** Real BullMQ and Redis, on a queue of its own that is removed again. The database and the services are stand-ins. */
describe.skipIf(!redisUrl)('the notifications worker with a real queue', () => {
  const prefix = `messages-test-${crypto.randomUUID()}`;
  const accepted = new Set<string>();
  const options: JobsOptions = { attempts: 8, backoff: { type: 'fixed', delay: 20 } };
  let queue: Queue;
  let redis: Redis;
  let worker: Worker;
  let sendEmail: MockInstance<ResendAdapter['sendEmail']>;
  let sendSms: MockInstance<Msg91Adapter['sendSms']>;

  const prisma = {
    notificationLog: { create: async () => undefined },
    order: { findUnique: async () => ({ status: 'CONFIRMED' }) },
    opsConfigSecret: { findMany: async () => [] },
    storeSettings: {
      findUnique: async () => ({
        notifyEmailEnabled: true,
        notifySmsEnabled: true,
        notifyWhatsappEnabled: false,
        primaryNotificationChannels: { OrderConfirmed: ['SMS', 'EMAIL'] },
        storeName: 'Test Store',
        smsTemplates: null
      })
    },
    notificationAcceptance: {
      findUnique: async ({ where }: { where: { dedupeKey: string } }) => (accepted.has(where.dedupeKey) ? { id: '1' } : null),
      create: async ({ data }: { data: { dedupeKey: string } }) => void accepted.add(data.dedupeKey)
    }
  };

  class WorkerOnOwnQueue extends Worker {
    constructor(name: string, processor: Processor, workerOptions: WorkerOptions) {
      super(name, processor, { ...workerOptions, prefix });
    }
  }
  const start = (slowRedis: Pick<Redis, 'eval'> = redis) => {
    worker = createNotificationsWorker(connection, {
      Worker: WorkerOnOwnQueue as unknown as typeof Worker,
      prisma: prisma as never,
      redis: slowRedis
    });
    worker.on('error', () => undefined);
  };
  const ended = (job: Job) => expect.poll(() => job.getState(), { timeout: 10_000 });
  const orderConfirmed = () =>
    queue.add(
      'send-primary',
      { email: 'a@example.com', phone: '9876543210', template: 'OrderConfirmed', data: { orderId: 'order-1' } },
      options
    );
  const noAnswer = async () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  const taken = { messageId: 'm1', providerPayload: {} };

  beforeAll(() => {
    for (const [key, value] of Object.entries({
      RESEND_API_KEY: 'test',
      RESEND_FROM: 'shop@example.com',
      SMS_PROVIDER: 'msg91',
      MSG91_AUTH_KEY: 'test'
    })) vi.stubEnv(key, value);
    queue = new Queue('notifications', { connection, prefix });
    redis = new Redis(redisUrl!, { maxRetriesPerRequest: null });
  });
  beforeEach(() => {
    vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    sendEmail = vi.spyOn(ResendAdapter.prototype, 'sendEmail').mockResolvedValue(taken);
    sendSms = vi.spyOn(Msg91Adapter.prototype, 'sendSms').mockResolvedValue(taken);
  });
  afterEach(async () => {
    await worker?.close();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await queue?.obliterate({ force: true });
    await queue?.close();
    await redis?.quit();
  });

  it('an SMS without a clear answer goes out three times, also while the mail beside it is tried eight times (R9-1)', async () => {
    sendSms.mockImplementation(noAnswer);
    sendEmail.mockRejectedValue(new Error('mail service 503'));
    start();
    const job = await orderConfirmed();
    await ended(job).toBe('failed');
    expect([sendEmail.mock.calls.length, sendSms.mock.calls.length]).toEqual([8, 3]);

    const failed = (await queue.getJob(job.id!))!;
    expect(failed.failedReason).toContain('SMS: ');
    expect(failed.failedReason).toContain('mail service 503');

    // Replay on Ops > Queues tries every missing channel once more.
    await failed.retry('failed');
    await expect.poll(() => sendEmail.mock.calls.length, { timeout: 10_000 }).toBe(9);
    await ended(job).toBe('failed');
    expect([sendEmail.mock.calls.length, sendSms.mock.calls.length]).toEqual([9, 4]);
  }, 30_000);

  it('a job whose mail got through in the end still fails for the SMS that did not', async () => {
    sendSms.mockImplementation(noAnswer);
    for (let i = 0; i < 4; i += 1) sendEmail.mockRejectedValueOnce(new Error('mail service 503'));
    start();
    const job = await orderConfirmed();
    await ended(job).toBe('failed');
    expect([sendEmail.mock.calls.length, sendSms.mock.calls.length]).toEqual([5, 3]);
    expect((await queue.getJob(job.id!))!.failedReason).toContain('SMS: ');

    sendSms.mockResolvedValue(taken);
    await (await queue.getJob(job.id!))!.retry('failed');
    await ended(job).toBe('completed');
    expect([sendEmail.mock.calls.length, sendSms.mock.calls.length]).toEqual([5, 4]);
  }, 30_000);

  it('the channel that ended is noted before the next one is tried, so a lost worker does not repeat it', async () => {
    let noted: unknown;
    sendSms.mockImplementation(noAnswer);
    sendEmail.mockImplementation(async ({ idempotencyKey }) => {
      const id = idempotencyKey!.split(':')[1]!;
      noted = (await queue.getJob(id))!.data.givenUp;
      throw new Error('mail service 503');
    });
    start();
    const job = await queue.add(
      'send-primary',
      { email: 'a@example.com', phone: '9876543210', template: 'OrderConfirmed', data: { orderId: 'order-1' } },
      { ...options, attempts: 4 }
    );
    await ended(job).toBe('failed');
    expect(noted).toEqual({ SMS: expect.stringContaining('timeout') });
  }, 30_000);

  it('a code by SMS does not wait for mails that get no answer (R9-3)', async () => {
    let release: () => void = () => undefined;
    const answer = new Promise<void>((resolve) => (release = resolve));
    sendEmail.mockImplementation(async () => {
      await answer;
      return taken;
    });
    start();
    const mails = await Promise.all(
      [1, 2, 3].map((n) => queue.add('send-email', { to: `${n}@example.com`, template: 'OrderCancelled', data: {} }, options))
    );
    const code = { phone: '9876543210', template: 'CustomerOtpVerification', data: { otp: '123456' }, expiresAt: new Date(Date.now() + 5_000).toISOString() };
    await queue.add('send-sms', code, options);
    await expect.poll(() => sendSms.mock.calls.length, { timeout: 5_000 }).toBe(1);
    release();
    for (const mail of mails) await ended(mail).toBe('completed');
  }, 30_000);

  it('sends no more than five messages a second', async () => {
    const times: number[] = [];
    sendEmail.mockImplementation(async () => {
      times.push(Date.now());
      return taken;
    });
    const mails = await Promise.all(
      Array.from({ length: 11 }, (_, n) => queue.add('send-email', { to: `${n}@example.com`, template: 'OrderCancelled', data: {} }, options))
    );
    start();
    for (const mail of mails) await ended(mail).toBe('completed');
    expect(times).toHaveLength(11);
    expect(times[10]! - times[0]!).toBeGreaterThan(1_500);
  }, 30_000);

  it('of two codes for one person that are handled at the same time, only the newer one is sent again', async () => {
    const to = `${crypto.randomUUID()}@example.com`;
    const code = (otp: string) => ({ to, template: 'CustomerOtpVerification', data: { otp }, expiresAt: new Date(Date.now() + 5_000).toISOString() });
    const now = Date.now();
    // The answer of Redis about the older code is slow.
    const slow = new Proxy(redis, {
      get: (target, command) => {
        const value = Reflect.get(target, command) as unknown;
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          if (args.map(String).includes(String(now - 60_000))) await new Promise((resolve) => setTimeout(resolve, 100));
          return (value as (...input: unknown[]) => unknown).apply(target, args);
        };
      }
    });
    sendEmail.mockRejectedValueOnce(new Error('503')).mockRejectedValueOnce(new Error('503'));
    const jobs = [
      await queue.add('send-email', code('111111'), { ...options, backoff: { type: 'fixed', delay: 20 }, timestamp: now - 60_000 }),
      await queue.add('send-email', code('222222'), { ...options, backoff: { type: 'fixed', delay: 1_000 }, timestamp: now })
    ];
    start(slow);
    for (const job of jobs) await ended(job).toBe('completed');
    const sent = await Promise.all(sendEmail.mock.results.map((result) => (result.value as Promise<unknown>).then(() => true, () => false)));
    const codes = sendEmail.mock.calls.filter((_, index) => sent[index]).map(([input]) => input.data.otp);
    expect(codes).toEqual(['222222']);
  }, 30_000);
});
