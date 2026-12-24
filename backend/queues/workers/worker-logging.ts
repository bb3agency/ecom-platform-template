import type { Queue } from 'bullmq';
import type { Logger } from 'pino';
import { recordQueueDeadLetterGrowth, recordQueueFailure, recordQueueJob, recordQueueWorkerStall } from '@common/observability/metrics';
import { redactSensitiveData } from '@common/security/redaction';

type WorkerLike = {
  readonly name: string;
  on(event: 'active' | 'completed', handler: (job: JobLike) => void): void;
  on(event: 'failed', handler: (job: JobLike, error?: Error) => void): void;
  on(event: 'stalled', handler: (jobId: string) => void): void;
};

type TerminalFailureContext = {
  queue: string;
  jobName: string;
  jobId: string;
  attempt: number;
  maxAttempts: number;
  terminalFailure: boolean;
  errorMessage: string;
  originalData: unknown;
};

type JobLike = {
  id?: string | undefined;
  name: string;
  attemptsMade: number;
  discarded?: boolean;
  data?: unknown;
  opts?: {
    attempts?: number;
  };
};

/**
 * BullMQ increments `job.attemptsMade` inside moveToCompleted/moveToFailed, i.e.
 * BEFORE the worker emits 'completed'/'failed'. In those handlers `attemptsMade`
 * therefore already counts the attempt that just finished (1 on the first run).
 * Only the 'active' event sees the pre-increment value.
 */
function finishedAttemptNumber(job: JobLike): number {
  return Math.max(1, job.attemptsMade);
}

/**
 * Mirrors BullMQ's Job.shouldRetryJob: a failure is terminal when no attempts
 * remain, when the processor threw UnrecoverableError, or the job was discarded.
 */
export function isTerminalFailure(job: JobLike, error?: Error): boolean {
  const maxAttempts = Math.max(1, Number(job.opts?.attempts ?? 1));
  return (
    job.attemptsMade >= maxAttempts ||
    job.discarded === true ||
    error?.name === 'UnrecoverableError'
  );
}

const startedAtByJobId = new Map<string, number>();

// M1: Bounded Map sweep — evict orphaned entries older than 10 minutes.
// If a job enters 'active' but never hits 'completed' or 'failed' (e.g., worker crash,
// stall detection failure), the Map entry leaks. This sweep runs every 60s and cleans
// entries that are impossibly old, preventing unbounded memory growth over weeks.
const STARTED_AT_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes
const STARTED_AT_SWEEP_INTERVAL_MS = 60 * 1000; // 1 minute

const sweepInterval = setInterval(() => {
  const now = Date.now();
  for (const [jobId, startedAt] of startedAtByJobId) {
    if (now - startedAt > STARTED_AT_MAX_AGE_MS) {
      startedAtByJobId.delete(jobId);
    }
  }
}, STARTED_AT_SWEEP_INTERVAL_MS);
sweepInterval.unref(); // Prevent blocking graceful shutdown

export function attachWorkerLogging(
  worker: WorkerLike,
  logger: Logger,
  deadLetterQueue?: Queue,
  onFailure?: (context: TerminalFailureContext) => void,
  onDlqFailure?: (context: { queue: string; jobName: string; jobId: string; errorMessage: string }) => void,
  onStall?: (context: { queue: string; jobId: string }) => void
): void {
  // The outbox is swept every 2 seconds, also when there is nothing in it: not worth two lines each time.
  const runLevel = worker.name === 'outbox-dispatch' ? 'debug' : 'info';

  worker.on('active', (job) => {
    const jobId = resolveJobId(job);
    startedAtByJobId.set(jobId, Date.now());

    logger[runLevel](
      {
        queue: worker.name,
        jobName: job.name,
        jobId,
        attempt: job.attemptsMade + 1,
        status: 'active'
      },
      'BullMQ job started'
    );
    recordQueueJob(worker.name, job.name, 'active');
  });

  worker.on('completed', (job) => {
    const jobId = resolveJobId(job);
    const durationMs = resolveDurationMs(jobId);
    logger[runLevel](
      {
        queue: worker.name,
        jobName: job.name,
        jobId,
        attempt: finishedAttemptNumber(job),
        status: 'success',
        durationMs
      },
      'BullMQ job completed'
    );
    recordQueueJob(worker.name, job.name, 'success', durationMs);
  });

  worker.on('failed', (job, error) => {
    const jobId = resolveJobId(job);
    const durationMs = resolveDurationMs(jobId);
    const maxAttempts = Math.max(1, Number(job.opts?.attempts ?? 1));
    const attemptNumber = finishedAttemptNumber(job);
    const terminalFailure = isTerminalFailure(job, error);
    logger.error(
      {
        queue: worker.name,
        jobName: job.name,
        jobId,
        attempt: attemptNumber,
        maxAttempts,
        terminalFailure,
        status: 'failure',
        durationMs,
        errorMessage: redactSensitiveData(error?.message ?? 'Unknown worker error')
      },
      'BullMQ job failed'
    );
    recordQueueJob(worker.name, job.name, 'failure', durationMs);
    recordQueueFailure({
      queue: worker.name,
      jobName: job.name,
      terminal: terminalFailure
    });

    if (onFailure) {
      onFailure({
        queue: worker.name,
        jobName: job.name,
        jobId,
        attempt: attemptNumber,
        maxAttempts,
        terminalFailure,
        errorMessage: String(redactSensitiveData(error?.message ?? 'Unknown worker error')),
        originalData: job.data ?? null
      });
    }

    if (terminalFailure && deadLetterQueue) {
      const entry = {
        sourceQueue: worker.name,
        jobName: job.name,
        jobId: jobId,
        errorMessage: redactSensitiveData(error?.message ?? 'Unknown worker error'),
        failedAt: new Date().toISOString(),
        originalData: job.data ?? null
      };
      // BullMQ names the runs of a schedule `repeat:…`. The next run does the same work, so there is
      // nothing to replay: staff see one entry per schedule, with its latest failure. One entry per
      // run would push the lost jobs out of the list, which holds 2,000.
      const scheduleEntryId = jobId.startsWith('repeat:') ? `schedule-${worker.name}-${job.name}` : undefined;
      const added = scheduleEntryId
        ? deadLetterQueue
            .remove(scheduleEntryId)
            .then(() => deadLetterQueue.add('dead-letter-entry', entry, { jobId: scheduleEntryId }))
        : deadLetterQueue.add('dead-letter-entry', entry);
      added
        .then(() => {
          recordQueueDeadLetterGrowth('dead-letter', job.name);
          logger.warn(
            { sourceQueue: worker.name, jobName: job.name, jobId },
            'Terminal failure routed to dead-letter queue'
          );
        })
        .catch((dlqError: unknown) => {
          logger.error(
            { sourceQueue: worker.name, jobName: job.name, jobId, err: dlqError },
            'Failed to enqueue terminal failure into dead-letter queue'
          );
          if (onDlqFailure) {
            onDlqFailure({
              queue: worker.name,
              jobName: job.name,
              jobId,
              errorMessage: dlqError instanceof Error ? dlqError.message : String(dlqError)
            });
          }
        });
    }
  });

  worker.on('stalled', (jobId) => {
    logger.error(
      {
        queue: worker.name,
        jobId,
        status: 'stalled'
      },
      'BullMQ job stalled'
    );
    recordQueueWorkerStall(worker.name);
    if (onStall) {
      onStall({ queue: worker.name, jobId });
    }
  });
}

function resolveJobId(job: JobLike): string {
  return job.id ?? `unknown-${job.name}`;
}

function resolveDurationMs(jobId: string): number {
  const startedAt = startedAtByJobId.get(jobId);
  if (!startedAt) {
    return 0;
  }
  startedAtByJobId.delete(jobId);
  return Math.max(0, Date.now() - startedAt);
}
