import { Worker, type ConnectionOptions } from 'bullmq';
import { PrismaClient as RealPrismaClient } from '@prisma/client';
import { createQueueRegistry, MAX_STALLED_COUNT } from '@queues/queue-registry';
import { recordOutboxDeadLetterDepth, recordOutboxLag, recordQueueDeadLetterGrowth } from '@common/observability/metrics';
import { sendTechnicalFailureAlert, type TechnicalFailureChannel } from '@modules/notifications/notification-failure-alert';

const MAX_OUTBOX_ATTEMPTS = 5;

/**
 * How long a claimed row is hidden from other sweeps. The claim used to match
 * `status: 'PENDING'` and leave the row PENDING, so two overlapping sweeps both "claimed"
 * and both published it. The lease makes the claim exclusive, and because it expires, a
 * row whose worker died mid-publish is simply picked up again.
 * Far longer than one queue.add; rows are claimed one at a time, right before publishing.
 */
export const OUTBOX_CLAIM_LEASE_MS = 5 * 60 * 1000;

const OUTBOX_BATCH_SIZE = 50;

/**
 * A sweep runs every 2 seconds and repeats until the outbox is empty. The cap keeps one job
 * bounded; whatever is left is taken by the next sweep.
 */
export const OUTBOX_MAX_BATCHES_PER_SWEEP = 20;

function mapChannelFromJob(jobName: string): TechnicalFailureChannel {
  if (jobName === 'send-email') {
    return 'EMAIL';
  }
  if (jobName === 'send-sms') {
    return 'SMS';
  }
  if (jobName === 'send-whatsapp') {
    return 'WHATSAPP';
  }
  return 'UNKNOWN';
}

function resolveRecipient(payload: unknown): string {
  if (!payload || typeof payload !== 'object') {
    return 'unknown-recipient';
  }
  const record = payload as Record<string, unknown>;
  const to = typeof record.to === 'string' ? record.to.trim() : '';
  if (to) {
    return to;
  }
  const email = typeof record.email === 'string' ? record.email.trim() : '';
  if (email) {
    return email;
  }
  const phone = typeof record.phone === 'string' ? record.phone.trim() : '';
  if (phone) {
    return phone;
  }
  return 'unknown-recipient';
}

function resolveTemplate(payload: unknown): string {
  if (!payload || typeof payload !== 'object') {
    return 'UnknownTemplate';
  }
  const template = (payload as Record<string, unknown>).template;
  return typeof template === 'string' && template.trim() ? template : 'UnknownTemplate';
}

/** Rows nobody holds: never claimed, or claimed by a worker whose lease ran out. */
function unleased(now: Date) {
  return { OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] };
}

type OutboxDispatchWorkerDeps = {
  PrismaClient?: typeof RealPrismaClient;
  /** Shared process-wide client (workers/index.ts) — avoids one connection pool per worker. */
  prisma?: RealPrismaClient;
  Worker?: typeof Worker;
  createQueueRegistry?: typeof createQueueRegistry;
};

export function createOutboxDispatchWorker(
  connection: ConnectionOptions,
  deps?: OutboxDispatchWorkerDeps
): Worker {
  const PrismaClientCtor = deps?.PrismaClient ?? RealPrismaClient;
  const WorkerCtor = deps?.Worker ?? Worker;
  const createRegistry = deps?.createQueueRegistry ?? createQueueRegistry;
  const prisma = deps?.prisma ?? new PrismaClientCtor();

  const worker: Worker = new WorkerCtor(
    'outbox-dispatch',
    async (job) => {
      if (job.name === 'replay-dead-letter') {
        const replayId = typeof job.data?.outboxMessageId === 'string' ? job.data.outboxMessageId : null;
        const requestedBy = typeof job.data?.requestedBy === 'string' ? job.data.requestedBy : 'unknown';
        if (!replayId) {
          return;
        }
        await prisma.outboxMessage.updateMany({
          where: { id: replayId, status: 'FAILED' },
          data: {
            status: 'PENDING',
            // A replay is a fresh start: keeping the exhausted count sent the row straight
            // back to the dead letter after a single hiccup.
            attemptCount: 0,
            lockedUntil: null,
            lastError: `Replay requested by ${requestedBy} at ${new Date().toISOString()}`
          }
        });
        return;
      }
      if (job.name !== 'publish-pending') return;

      const registry = createRegistry(connection);
      try {
        const deadLetterCount = await prisma.outboxMessage.count({
          where: { status: 'FAILED' }
        });
        recordOutboxDeadLetterDepth(deadLetterCount);

        // One attempt per row and sweep: a row that failed is PENDING again at once.
        const failedIds: string[] = [];
        for (let batch = 0; batch < OUTBOX_MAX_BATCHES_PER_SWEEP; batch += 1) {
          // A shutdown waits for this job, so it only has to wait for the batch in hand.
          if (worker?.closing) break;
          const pending = await prisma.outboxMessage.findMany({
            where: {
              status: 'PENDING',
              ...unleased(new Date()),
              ...(failedIds.length > 0 ? { id: { notIn: failedIds } } : {})
            },
            orderBy: { createdAt: 'asc' },
            take: OUTBOX_BATCH_SIZE
          });
          if (batch === 0) {
            const oldestPending = pending[0];
            recordOutboxLag(oldestPending ? (Date.now() - oldestPending.createdAt.getTime()) / 1000 : 0);
          }
          let sent = 0;

          for (const item of pending) {
            let enqueued = false;
            try {
              const claimedAt = new Date();
              const claimResult = await prisma.outboxMessage.updateMany({
                where: {
                  id: item.id,
                  status: 'PENDING',
                  ...unleased(claimedAt)
                },
                data: {
                  attemptCount: {
                    increment: 1
                  },
                  lockedUntil: new Date(claimedAt.getTime() + OUTBOX_CLAIM_LEASE_MS)
                }
              });
              if (claimResult.count === 0) {
                continue;
              }

              const queue = registry[item.queueName as keyof ReturnType<typeof createQueueRegistry>];
              if (!queue) {
                await prisma.outboxMessage.update({
                  where: { id: item.id },
                  data: {
                    status: 'FAILED',
                    lockedUntil: null,
                    lastError: `Unknown queue: ${item.queueName}`
                  }
                });
                recordQueueDeadLetterGrowth('outbox-dispatch', item.jobName);
                await sendTechnicalFailureAlert({
                  prisma,
                  template: resolveTemplate(item.payload),
                  channel: mapChannelFromJob(item.jobName),
                  recipient: resolveRecipient(item.payload),
                  errorMessage: `Unknown queue: ${item.queueName}`,
                  failureStage: 'OUTBOX_DISPATCH',
                  domain: 'outbox',
                  component: 'outbox-dispatch-worker',
                  queueName: item.queueName,
                  jobName: item.jobName,
                  ...(item.jobId ? { jobId: item.jobId } : {}),
                  outboxMessageId: item.id,
                  terminalFailure: true
                });
                continue;
              }

              // BullMQ 5.x rejects custom jobIds containing ':' (unless exactly 3 colon
              // segments — legacy repeatable-job compat). Outbox rows written with ids
              // like `cancel-shipment:<orderId>` or `shipping:primary:<id>:shipped`
              // failed EVERY dispatch attempt and dead-lettered silently — cancels never
              // reached the provider and OrderShipped mails never sent. Sanitize here so
              // existing rows and dead-letter replays relay cleanly too.
              // Rows without an id get a stable one, so a row re-published after a crash
              // between queue.add and the PUBLISHED write is deduplicated by BullMQ.
              const safeJobId = item.jobId ? item.jobId.replace(/:/g, '-') : `outbox-${item.id}`;
              await queue.add(item.jobName, item.payload as object, { jobId: safeJobId });
              enqueued = true;
              sent += 1;
              await prisma.outboxMessage.update({
                where: { id: item.id },
                data: {
                  status: 'PUBLISHED',
                  publishedAt: new Date(),
                  lockedUntil: null,
                  lastError: null
                }
              });
            } catch (error) {
              if (enqueued) {
                // The job is on its queue; only the bookkeeping write failed. Not a failed
                // attempt: the lease expires and the next sweep re-adds the same jobId (a
                // no-op) and marks the row.
                continue;
              }
              failedIds.push(item.id);
              const nextStatus = item.attemptCount + 1 >= MAX_OUTBOX_ATTEMPTS ? 'FAILED' : 'PENDING';
              // Guarded: if this worker outlived its lease and another one published the row,
              // a late failure must not drag it back.
              await prisma.outboxMessage.updateMany({
                where: { id: item.id, status: 'PENDING' },
                data: {
                  status: nextStatus,
                  lockedUntil: null,
                  lastError: error instanceof Error ? error.message : 'Unknown outbox dispatch error'
                }
              });
              if (nextStatus === 'FAILED') {
                recordQueueDeadLetterGrowth('outbox-dispatch', item.jobName);
                await sendTechnicalFailureAlert({
                  prisma,
                  template: resolveTemplate(item.payload),
                  channel: mapChannelFromJob(item.jobName),
                  recipient: resolveRecipient(item.payload),
                  errorMessage: error instanceof Error ? error.message : 'Unknown outbox dispatch error',
                  failureStage: 'OUTBOX_DISPATCH',
                  domain: 'outbox',
                  component: 'outbox-dispatch-worker',
                  queueName: item.queueName,
                  jobName: item.jobName,
                  ...(item.jobId ? { jobId: item.jobId } : {}),
                  outboxMessageId: item.id,
                  terminalFailure: true
                });
              }
            }
          }

          // Nothing got through: either sending is down, and going on would use up the attempts
          // of every row, or another sweep is working on these rows.
          if (pending.length < OUTBOX_BATCH_SIZE || sent === 0) break;
        }
      } finally {
        await Promise.allSettled(Object.values(registry).map(async (queue) => queue.close()));
      }
    },
    { connection, maxStalledCount: MAX_STALLED_COUNT }
  );
  return worker;
}
