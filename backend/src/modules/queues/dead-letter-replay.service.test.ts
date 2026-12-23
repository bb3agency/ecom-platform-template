import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { summarizeDeadLetters } from '@common/queues/dead-letter';
import { DeadLetterReplayService } from './dead-letter-replay.service';

type State = 'failed' | 'waiting' | 'completed';
type SourceJob = { id: string; name: string; state: State; data?: unknown; repeatJobKey?: string; timestamp?: number };

const FAILED_AT = '2026-12-22T10:00:00.000Z';

function harness(source: SourceJob | null, entry: { jobName?: string; data?: unknown } = {}) {
  const deadLetters = new Map([
    ['1', { sourceQueue: 'shipping', jobName: entry.jobName ?? source?.name ?? 'create-shipment', jobId: 'ship-1', errorMessage: 'boom', failedAt: FAILED_AT, originalData: entry.data ?? { phone: '9999999999' } }]
  ]);
  const retried: string[] = [];
  const shipping = {
    name: 'shipping',
    getJob: async (id: string) => {
      if (!source || source.id !== id) return undefined;
      return {
        timestamp: Date.parse(FAILED_AT) - 60_000,
        data: {},
        ...source,
        getState: async () => source.state,
        // Same contract as BullMQ's reprocessJob script: only from the failed set, atomically.
        retry: async (from: State) => {
          if (source.state !== from) throw new Error(`Job ${id} is not in the ${from} state. reprocessJob`);
          source.state = 'waiting';
          retried.push(id);
        }
      };
    }
  };
  const toEntry = (id: string) => ({ id, data: deadLetters.get(id), remove: async () => void deadLetters.delete(id) });
  const deadLetter = {
    name: 'dead-letter',
    getJob: async (id: string) => (deadLetters.has(id) ? toEntry(id) : undefined),
    getJobs: async () => [...deadLetters.keys()].map(toEntry),
    getJobCounts: async () => ({ completed: deadLetters.size })
  };
  const findOrderNumbers = vi.fn(async (ids: string[]) => new Map(ids.filter((id) => id === 'order-1').map((id) => [id, 'ORD-1001'])));
  const service = new DeadLetterReplayService({ shipping, deadLetter } as unknown as Record<string, Queue>, findOrderNumbers);
  return { service, findOrderNumbers, retried, deadLetters, audit: vi.fn(async () => undefined) };
}

const failedJob = (overrides: Partial<SourceJob> = {}): SourceJob => ({
  id: 'ship-1',
  name: 'create-shipment',
  state: 'failed',
  ...overrides
});

describe('DeadLetterReplayService', () => {
  it('retries the original job under its own id and clears the entry', async () => {
    const h = harness(failedJob());
    await h.service.replay('1', h.audit);
    expect(h.retried).toEqual(['ship-1']);
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'ship-1', sourceQueue: 'shipping' }));
    expect(h.deadLetters.size).toBe(0);
  });

  it('runs a job once when two operators replay it at the same moment', async () => {
    const h = harness(failedJob());
    const results = await Promise.allSettled([h.service.replay('1', h.audit), h.service.replay('1', h.audit)]);
    expect(h.retried).toHaveLength(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
  });

  it.each([
    ['a job a later attempt completed', failedJob({ state: 'completed' })],
    ['a job that is queued again', failedJob({ state: 'waiting' })],
    ['a job the queue no longer holds', null],
    ['a newer job that reuses the id', failedJob({ timestamp: Date.parse(FAILED_AT) + 1 })],
    ['a scheduled job', failedJob({ repeatJobKey: 'every-hour' })],
    ['a refund, which may have been paid under another job id', failedJob({ name: 'initiate-razorpay-refund' })],
    ['an expired one-time code', failedJob({ name: 'send-sms', data: { template: 'OtpVerification' } })],
    ['an expired customer code', failedJob({ name: 'send-sms', data: { template: 'CustomerOtpVerification' } })],
    ['an expired reset link', failedJob({ name: 'send-email', data: { template: 'PasswordReset', expiresAt: '2026-01-01T00:00:00.000Z' } })],
    ['an expired invite', failedJob({ name: 'send-email', data: { template: 'AdminInviteSetup', data: { expiresAt: '2026-01-01T00:00:00.000Z' } } })]
  ])('refuses %s', async (_label, source) => {
    const h = harness(source);
    await expect(h.service.replay('1', h.audit)).rejects.toMatchObject({ statusCode: 409 });
    expect(h.retried).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.deadLetters.size).toBe(1);
    const { items } = await h.service.list({ page: 1, limit: 20 });
    expect(items[0]?.status).not.toBe('REPLAYABLE');
    expect(items[0]?.note).toBeTruthy();
  });

  it('replays a reset link that still works', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const h = harness(failedJob({ name: 'send-email', data: { template: 'PasswordReset', expiresAt } }));
    await h.service.replay('1', h.audit);
    expect(h.retried).toEqual(['ship-1']);
  });

  it('says what to do about a refund, also when "Retry refund" is refused (H8-1)', async () => {
    const { items } = await harness(failedJob({ name: 'initiate-razorpay-refund' })).service.list({ page: 1, limit: 20 });
    expect(items[0]?.note).toContain('Retry refund');
    expect(items[0]?.note).toContain('Razorpay Dashboard');
  });

  it('replays nothing when the audit record cannot be written', async () => {
    const h = harness(failedJob());
    h.audit.mockRejectedValueOnce(new Error('audit down'));
    await expect(h.service.replay('1', h.audit)).rejects.toThrow('audit down');
    expect(h.retried).toEqual([]);
  });

  it.each([
    ['its order id', { orderId: 'order-1' }, 'ORD-1001'],
    ['the order id of a message', { template: 'OrderShipped', data: { orderId: 'order-1' } }, 'ORD-1001'],
    ['the order number of a message', { template: 'ReturnRequestUpdate', data: { orderId: 'ORD-7', orderNumber: 'ORD-7' } }, 'ORD-7'],
    ['an order that is gone', { orderId: 'order-2' }, null],
    ['no order', { cartId: 'c1' }, null]
  ])('names the order of a job that carries %s', async (_label, data, orderNumber) => {
    const h = harness(failedJob(), { data });
    const { items } = await h.service.list({ page: 1, limit: 20 });
    expect(items[0]?.orderNumber).toBe(orderNumber);
  });

  it('names the order also when the queue no longer holds the job', async () => {
    const h = harness(null, { data: { orderId: 'order-1' } });
    const { items } = await h.service.list({ page: 1, limit: 20 });
    expect(items[0]).toMatchObject({ status: 'GONE', orderNumber: 'ORD-1001' });
  });

  it('never lists the data of the failed job', async () => {
    const h = harness(failedJob());
    const { items, total } = await h.service.list({ page: 1, limit: 20 });
    expect(total).toBe(1);
    expect(JSON.stringify(items)).not.toContain('9999999999');
  });
});

describe('summarizeDeadLetters', () => {
  it('counts every entry, past the first page', async () => {
    const jobs = Array.from({ length: 1200 }, (_, i) => ({ data: { sourceQueue: i % 2 ? 'refunds' : 'shipping' } }));
    const summary = await summarizeDeadLetters({
      getJobCounts: async () => ({ completed: 5000, waiting: 0 }),
      getJobs: async (_types, start = 0, end = 0) =>
        Array.from({ length: end - start + 1 }, (_, i) => jobs[(start + i) % jobs.length])
    });
    expect(summary.total).toBe(5000);
    expect(Object.values(summary.bySourceQueue).reduce((a, b) => a + b, 0)).toBe(5000);
    expect(summary.bySourceQueue['older-entries']).toBe(3000);
  });
});
