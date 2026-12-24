import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REPLAY_AUDIT_CHAIN, verifyAuditChain } from '@common/audit/audit-chain';
import { createFakeAuditChainStore } from '@common/audit/audit-chain.fake';
import { buildWebhookInboxRedriveSpec } from '@common/reliability/webhook-inbox-reclaim';
import { OrdersService } from '@modules/orders/orders.service';
import { AnalyticsService } from './analytics.service';

const RAW_PAYLOAD = '{"event":"payment.captured"}';
const REASON = 'provider outage recovered';
const spec = buildWebhookInboxRedriveSpec(
  'orderProcessing',
  'deduct-inventory',
  { event: 'payment.captured', providerPaymentId: 'pay_1' },
  'deduct-inventory:abc'
);

type InboxRow = Record<string, unknown> & { id: string; status: string; lastError: string | null };
type OutboxRow = Record<string, unknown> & { id: string; status: string; updatedAt: Date };

/** Applies only the columns named in `where`, so a too-weak CAS shows up as a wrong count. */
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key];
    return actual instanceof Date && expected instanceof Date
      ? actual.getTime() === expected.getTime()
      : actual === expected;
  });
}

function createHarness(input: { inbox?: Partial<InboxRow>; outbox?: OutboxRow[] } = {}) {
  const audit = createFakeAuditChainStore();
  let tick = Date.parse('2026-12-22T10:00:00.000Z');
  const inbox: InboxRow = {
    id: 'inbox_1',
    provider: 'razorpay',
    eventName: 'payment.captured',
    eventKey: 'evt_1',
    payloadHash: createHash('sha256').update(RAW_PAYLOAD).digest('hex'),
    status: 'FAILED',
    redriveSpec: spec,
    lastError: 'db blip',
    updatedAt: new Date(tick),
    ...input.inbox
  };
  const outbox: OutboxRow[] = [...(input.outbox ?? [])];

  const updateMany = (rows: () => Array<Record<string, unknown>>) =>
    async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = rows().filter((row) => matches(row, where));
      for (const row of hit) {
        tick += 1;
        Object.assign(row, data, { updatedAt: new Date(tick) });
      }
      return { count: hit.length };
    };

  const delegates = {
    ...audit.delegates,
    webhookInboxEvent: {
      findUnique: async () => ({ ...inbox }),
      updateMany: updateMany(() => [inbox])
    },
    outboxMessage: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = outbox.find((candidate) => candidate.id === where.id);
        return row ? { ...row } : null;
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        outbox.find((row) => matches(row, where)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `outbox_${outbox.length + 1}`, status: 'PENDING', updatedAt: new Date(tick), ...data };
        outbox.push(row);
        return row;
      },
      updateMany: updateMany(() => outbox)
    },
    adminAuditLog: { create: vi.fn(async () => ({})) }
  };

  // Transactions run one at a time and roll back on throw, like row locks in Postgres.
  let queue: Promise<unknown> = Promise.resolve();
  const $transaction = (fn: (tx: unknown) => Promise<unknown>) => {
    const next = queue.then(() =>
      audit.runWithRollback(async () => {
        const inboxBefore = { ...inbox };
        const outboxBefore = outbox.map((row) => ({ ...row }));
        try {
          return await fn(delegates);
        } catch (error) {
          Object.assign(inbox, inboxBefore);
          outbox.splice(0, outbox.length, ...outboxBefore);
          throw error;
        }
      })
    );
    queue = next.catch(() => undefined);
    return next;
  };

  const add = vi.fn(async () => ({}));
  const multi = { incr: () => multi, expire: () => multi, exec: async () => [[null, 1]] };
  const fastify = {
    prisma: { ...delegates, $transaction },
    redis: { multi: () => multi },
    queues: { outboxDispatch: { add } },
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance;

  const decisions = () =>
    audit.entries
      .filter((entry) => entry.kind === 'ENTRY')
      .map((entry) => (JSON.parse(entry.payload) as { decision: string }).decision);
  return { service: new AnalyticsService(fastify), inbox, outbox, add, audit, decisions, delegates };
}

const inboxReplay = { inboxEventId: 'inbox_1', requestedBy: 'admin-1', reason: REASON, approvalToken: 'approve' };
const outboxReplay = { outboxMessageId: 'ob_1', requestedBy: 'admin-1', reason: REASON, approvalToken: 'approve' };
const deadLetter = (): OutboxRow => ({
  id: 'ob_1',
  status: 'FAILED',
  queueName: 'notifications',
  jobName: 'send-email',
  attemptCount: 5,
  lastError: 'boom',
  updatedAt: new Date('2026-12-22T09:00:00.000Z')
});

beforeEach(() => {
  vi.stubEnv('REPLAY_APPROVAL_TOKEN', 'approve');
  vi.stubEnv('AUDIT_ANCHOR_SECRET', 'replay-chain-key');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('inbox replay', () => {
  it('applies a failed payment webhook once when two operators replay it at the same time', async () => {
    const h = createHarness();
    const handler = vi.spyOn(OrdersService.prototype, 'processPaymentWebhook').mockResolvedValue({ received: true });
    const request = { ...inboxReplay, rawPayload: RAW_PAYLOAD, verificationHeader: 'sig' };

    const results = await Promise.allSettled([
      h.service.replayInboxFailure(request),
      h.service.replayInboxFailure(request)
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect(h.outbox).toHaveLength(1);
    expect(h.outbox[0]).toMatchObject({ jobName: 'deduct-inventory', jobId: 'deduct-inventory-abc' });
    expect(handler).not.toHaveBeenCalled();
    expect(h.inbox.status).toBe('ENQUEUED');
  });

  it('needs no raw payload when the event stored its own message', async () => {
    const h = createHarness();
    await expect(h.service.replayInboxFailure(inboxReplay)).resolves.toMatchObject({
      status: 'ENQUEUED',
      mode: 'canonical_reprocess'
    });
    expect(h.decisions()).toEqual(['enqueued']);
    await expect(verifyAuditChain(h.audit.prisma, REPLAY_AUDIT_CHAIN)).resolves.toMatchObject({ valid: true });
  });

  it.each(['', '0'])('keeps earlier audit entries when the retention is "%s" (N6-7)', async (days) => {
    vi.stubEnv('REPLAY_AUDIT_RETENTION_DAYS', days);
    const h = createHarness();
    await h.service.replayInboxFailure({ ...inboxReplay, dryRun: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.service.replayInboxFailure(inboxReplay);
    expect(h.decisions()).toEqual(['dry-run', 'enqueued']);
  });

  it('leaves the event FAILED and enqueues nothing when its audit record cannot be written', async () => {
    const h = createHarness();
    await h.service.replayInboxFailure({ ...inboxReplay, dryRun: true });
    vi.spyOn(h.delegates.auditChainEntry, 'create').mockRejectedValue(new Error('connection lost'));

    await expect(h.service.replayInboxFailure(inboxReplay)).rejects.toThrow('connection lost');

    expect(h.inbox).toMatchObject({ status: 'FAILED', lastError: 'db blip' });
    expect(h.outbox).toHaveLength(0);
  });

  it('re-arms an outbox message that had itself dead-lettered instead of calling it done', async () => {
    const h = createHarness({
      outbox: [
        {
          id: 'ob_9',
          status: 'FAILED',
          queueName: spec.queueName,
          jobName: spec.jobName,
          jobId: spec.jobId,
          attemptCount: 5,
          updatedAt: new Date()
        }
      ]
    });
    await h.service.replayInboxFailure(inboxReplay);
    expect(h.outbox).toHaveLength(1);
    expect(h.outbox[0]).toMatchObject({ status: 'PENDING', attemptCount: 0 });
  });

  it('refuses a payload that is not the one that failed', async () => {
    const h = createHarness();
    await expect(
      h.service.replayInboxFailure({ ...inboxReplay, rawPayload: '{"event":"other"}', verificationHeader: 'sig' })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(h.outbox).toHaveLength(0);
  });

  it('does not claim success when the provider handler took no action on a legacy event', async () => {
    const h = createHarness({ inbox: { redriveSpec: null } });
    vi.spyOn(OrdersService.prototype, 'processPaymentWebhook').mockResolvedValue({ received: true });

    await expect(
      h.service.replayInboxFailure({ ...inboxReplay, rawPayload: RAW_PAYLOAD, verificationHeader: 'sig' })
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(h.inbox.status).toBe('FAILED');
    expect(h.decisions()).toEqual(['requested', 'failed']);
  });

  it('reports success for a legacy event the handler claimed itself', async () => {
    const h = createHarness({ inbox: { redriveSpec: null } });
    vi.spyOn(OrdersService.prototype, 'processPaymentWebhook').mockImplementation(async () => {
      h.inbox.status = 'ENQUEUED';
      return { received: true };
    });
    await expect(
      h.service.replayInboxFailure({ ...inboxReplay, rawPayload: RAW_PAYLOAD, verificationHeader: 'sig' })
    ).resolves.toMatchObject({ status: 'ENQUEUED' });
  });
});

describe('outbox dead-letter replay', () => {
  it('lets exactly one of two concurrent replays through', async () => {
    const h = createHarness({ outbox: [deadLetter()] });

    const results = await Promise.allSettled([
      h.service.replayOutboxDeadLetter(outboxReplay),
      h.service.replayOutboxDeadLetter(outboxReplay)
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect(h.add).toHaveBeenCalledTimes(1);
    expect(h.decisions()).toEqual(['requested', 'enqueued']);
  });

  it('previews the clean attempt count the dispatcher gives a replayed message', async () => {
    const h = createHarness({ outbox: [{ ...deadLetter(), payload: { orderId: 'o1' } }] });
    const preview = await h.service.previewOutboxDeadLetterReplay({ outboxMessageId: 'ob_1', requestedBy: 'admin_1' });
    expect(preview.current.attemptCount).toBe(5);
    expect(preview.proposed.nextAttemptCount).toBe(0);
  });

  it('changes nothing on a dry run', async () => {
    const h = createHarness({ outbox: [deadLetter()] });
    await expect(h.service.replayOutboxDeadLetter({ ...outboxReplay, dryRun: true })).resolves.toMatchObject({
      mode: 'dry-run',
      lastError: 'boom'
    });
    expect(h.outbox[0]).toEqual(deadLetter());
    expect(h.add).not.toHaveBeenCalled();
  });

  it('refuses to replay while the audit chain is unavailable', async () => {
    const h = createHarness({ outbox: [deadLetter()] });
    vi.spyOn(h.delegates.auditChainHead, 'findUnique').mockRejectedValue(new Error('db down'));
    await expect(h.service.replayOutboxDeadLetter(outboxReplay)).rejects.toMatchObject({ statusCode: 503 });
    expect(h.add).not.toHaveBeenCalled();
    expect(h.outbox[0]).toEqual(deadLetter());
  });

  it('records a failed enqueue and leaves the message replayable', async () => {
    const h = createHarness({ outbox: [deadLetter()] });
    h.add.mockRejectedValueOnce(new Error('redis down'));
    await expect(h.service.replayOutboxDeadLetter(outboxReplay)).rejects.toThrow('redis down');
    expect(h.decisions()).toEqual(['requested', 'failed']);
    await expect(h.service.replayOutboxDeadLetter(outboxReplay)).resolves.toMatchObject({ mode: 'enqueued' });
  });
});
