import { Worker, type ConnectionOptions } from 'bullmq';
import { PrismaClient as RealPrismaClient } from '@prisma/client';
import { sendTechnicalFailureAlert } from '../../src/modules/notifications/notification-failure-alert';
import { MAX_STALLED_COUNT } from '../queue-registry';

type DeadLetterWorkerDeps = {
  PrismaClient?: typeof RealPrismaClient;
  /** Shared process-wide client (workers/index.ts) — avoids one connection pool per worker. */
  prisma?: RealPrismaClient;
  Worker?: typeof Worker;
  sendTechnicalFailureAlert?: typeof sendTechnicalFailureAlert;
};

/**
 * Dead Letter Queue (DLQ) Worker
 *
 * Holds a record of every job that gave up on its own queue, and alerts ops and admin
 * users when one arrives, except for a run of a schedule. It does not run the job: retrying a dead-letter entry in Bull
 * Board only repeats the alert. To run the original job again use Replay on Ops > Queues
 * (`POST /api/v1/ops/queues/dlq/entries/:id/replay`, DeadLetterReplayService).
 */
export function createDeadLetterWorker(connection: ConnectionOptions, deps?: DeadLetterWorkerDeps): Worker {
  const PrismaClientCtor = deps?.PrismaClient ?? RealPrismaClient;
  const WorkerCtor = deps?.Worker ?? Worker;
  const alertFn = deps?.sendTechnicalFailureAlert ?? sendTechnicalFailureAlert;
  const prisma = deps?.prisma ?? new PrismaClientCtor();

  // Notification delivery jobs that can flood the DLQ when a provider is down.
  // These get deduped via WORKER_TERMINAL cooldown rather than firing per-job.
  const NOTIFICATION_DELIVERY_JOBS = new Set(['send-email', 'send-sms', 'send-whatsapp', 'send-primary']);

  const worker = new WorkerCtor(
    'dead-letter',
    async (job) => {
      // DLQ entries are enqueued as 'dead-letter-entry' by worker-logging; the
      // original job/queue names live in the payload. Fall back to job.name for
      // entries added by hand (e.g. Bull Board).
      const { jobName: originalJobName, sourceQueue, scheduled } = readDeadLetterPayload(job.data, job.name);
      // The failed run was alerted with its own error, and the next run does the same work.
      if (scheduled) return;
      const isNotificationDelivery = NOTIFICATION_DELIVERY_JOBS.has(originalJobName);
      void alertFn({
        prisma,
        template: 'DeadLetterJobArrival',
        channel: 'UNKNOWN',
        recipient: 'dead-letter-queue',
        errorMessage: `Job "${originalJobName}"${sourceQueue ? ` from queue "${sourceQueue}"` : ''} (id: ${job.id ?? 'unknown'}) arrived in the dead-letter queue after exhausting all retries`,
        failureStage: 'WORKER_TERMINAL',
        queueName: 'dead-letter',
        jobName: originalJobName,
        jobId: job.id ?? 'unknown',
        domain: 'workers',
        component: isNotificationDelivery ? `dead-letter-${originalJobName}` : 'dead-letter-worker',
        // Notification delivery jobs use cooldown dedup (not per-job) to avoid
        // flooding admins when a provider like Resend is temporarily down.
        terminalFailure: !isNotificationDelivery
      });
    },
    {
      connection,
      concurrency: 1,
      maxStalledCount: MAX_STALLED_COUNT,
      autorun: true
    }
  );

  return worker;
}

function readDeadLetterPayload(
  data: unknown,
  fallbackJobName: string
): { jobName: string; sourceQueue: string | null; scheduled: boolean } {
  if (typeof data !== 'object' || data === null) {
    return { jobName: fallbackJobName, sourceQueue: null, scheduled: false };
  }
  const { jobName, sourceQueue, jobId } = data as { jobName?: unknown; sourceQueue?: unknown; jobId?: unknown };
  return {
    jobName: typeof jobName === 'string' && jobName.length > 0 ? jobName : fallbackJobName,
    sourceQueue: typeof sourceQueue === 'string' && sourceQueue.length > 0 ? sourceQueue : null,
    // BullMQ names the runs of a schedule `repeat:…`.
    scheduled: typeof jobId === 'string' && jobId.startsWith('repeat:')
  };
}
