import type { Job, Queue } from 'bullmq';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { readDeadLetterPayload, type DeadLetterPayload } from '@common/queues/dead-letter';

export type DeadLetterStatus = 'REPLAYABLE' | 'IN_PROGRESS' | 'DONE' | 'GONE' | 'NOT_ALLOWED';

export interface DeadLetterEntry extends DeadLetterPayload {
  id: string;
  status: DeadLetterStatus;
  /** Why it cannot be replayed, in words for the operator. Null when it can. */
  note: string | null;
}

type Assessment = { status: DeadLetterStatus; note: string | null; sourceJob: Job | null };

/**
 * Jobs that must not be run again from here, with what to do instead. A refund that
 * failed may since have been paid under another job id ("Retry refund"), and the
 * provider only recognises a repeat by job id, so a replay could pay it twice.
 */
const BLOCKED_JOBS: Readonly<Record<string, string>> = {
  'initiate-razorpay-refund': 'Use "Retry refund" on the order page. It works out what is still owed.',
  'scheduled-process-restart': 'Schedule a new restart from Ops > System.',
  'maintenance-activation': 'Set maintenance again from Ops > System.',
  'replay-dead-letter': 'Replay the outbox message itself from the reliability screen.'
};

/** Messages that carry a one-time code; hours later the code is useless. */
const EXPIRING_TEMPLATES = new Set(['OtpVerification', 'OpsActionOtp']);

const DONE_NOTE = 'A later attempt already completed this job.';

/**
 * Lists the dead-letter queue and puts jobs back on the queue they came from.
 *
 * A replay retries the ORIGINAL failed job in place (`job.retry`), it never adds a copy.
 * The job id stays the same, and with it every idempotency key built from it, and the
 * attempt count stays above zero, which is how the workers know to look for the result
 * of an earlier attempt before calling a provider. BullMQ moves the job out of the failed
 * set atomically, so of two replays at the same moment one wins and the other gets 409.
 *
 * Failed jobs are kept for 7 days (`defaultJobOptions.removeOnFail`). After that there is
 * nothing to retry in place, and the replay is refused.
 */
export class DeadLetterReplayService {
  constructor(private readonly queues: Readonly<Record<string, Queue | undefined>>) {}

  async list(input: { page: number; limit: number }): Promise<{ items: DeadLetterEntry[]; total: number }> {
    const deadLetter = this.queues.deadLetter;
    if (!deadLetter) return { items: [], total: 0 };
    const start = (input.page - 1) * input.limit;
    const [jobs, counts] = await Promise.all([
      deadLetter.getJobs(['completed'], start, start + input.limit - 1),
      deadLetter.getJobCounts('completed')
    ]);
    const items = await Promise.all(
      jobs
        .filter((job): job is Job => Boolean(job))
        .map(async (job): Promise<DeadLetterEntry> => {
          const payload = readDeadLetterPayload(job.data);
          const { status, note } = await this.assess(payload);
          return { ...payload, errorMessage: payload.errorMessage.slice(0, 500), id: String(job.id), status, note };
        })
    );
    return { items, total: counts.completed ?? 0 };
  }

  /**
   * @param audit written before anything changes; if it throws, nothing is replayed
   */
  async replay(id: string, audit: (entry: DeadLetterPayload) => Promise<void>): Promise<DeadLetterPayload> {
    const entryJob = (await this.queues.deadLetter?.getJob(id)) as Job | undefined;
    if (!entryJob) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Dead-letter entry not found. It may already have been replayed.', 404);
    }
    const payload = readDeadLetterPayload(entryJob.data);
    const { status, note, sourceJob } = await this.assess(payload);
    if (status !== 'REPLAYABLE' || !sourceJob) {
      throw new AppError(ERROR_CODES.CONFLICT, note ?? 'This job cannot be replayed.', 409);
    }

    await audit(payload);

    try {
      await sourceJob.retry('failed');
    } catch (error) {
      const now = await this.assess(payload);
      if (now.status === 'REPLAYABLE') throw error;
      throw new AppError(ERROR_CODES.CONFLICT, now.note ?? 'This job was replayed by someone else.', 409);
    }
    // If it fails again it comes back as a new entry. An entry that could not be
    // removed is harmless: replaying it again is refused by the checks above.
    await entryJob.remove().catch(() => undefined);
    return payload;
  }

  private async assess(payload: DeadLetterPayload): Promise<Assessment> {
    const refuse = (status: DeadLetterStatus, note: string): Assessment => ({ status, note, sourceJob: null });

    const blocked = BLOCKED_JOBS[payload.jobName];
    if (blocked) return refuse('NOT_ALLOWED', blocked);

    const source = Object.values(this.queues).find((queue) => queue?.name === payload.sourceQueue);
    if (!source || !payload.jobId) return refuse('NOT_ALLOWED', 'The queue this job came from is unknown.');

    const sourceJob = (await source.getJob(payload.jobId)) as Job | undefined;
    if (!sourceJob) return refuse('GONE', 'The queue no longer holds this job. Failed jobs are kept for 7 days.');
    if (sourceJob.repeatJobKey) return refuse('NOT_ALLOWED', 'This job runs on a schedule and tries again by itself.');
    // Ids can be reused once the failed job is gone; the newer job is not this failure.
    if (sourceJob.name !== payload.jobName || sourceJob.timestamp > Date.parse(payload.failedAt)) {
      return refuse('GONE', 'The queue holds a newer job under the same id.');
    }
    const template = (sourceJob.data as { template?: unknown } | null)?.template;
    if (typeof template === 'string' && EXPIRING_TEMPLATES.has(template)) {
      return refuse('NOT_ALLOWED', 'The one-time code in this message has expired.');
    }

    const state = await sourceJob.getState();
    if (state === 'failed') return { status: 'REPLAYABLE', note: null, sourceJob };
    if (state === 'completed') return refuse('DONE', DONE_NOTE);
    if (state === 'unknown') return refuse('GONE', 'The queue no longer holds this job. Failed jobs are kept for 7 days.');
    return refuse('IN_PROGRESS', 'This job is already queued or running again.');
  }
}
