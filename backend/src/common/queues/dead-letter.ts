/** Minimal BullMQ surface used here, so tests can pass plain objects. */
export interface DeadLetterQueueLike {
  getJobCounts(...types: string[]): Promise<Record<string, number>>;
  getJobs(types: string[], start?: number, end?: number): Promise<Array<{ data?: unknown } | undefined>>;
}

/** What worker-logging stores for a job that gave up. */
export interface DeadLetterPayload {
  sourceQueue: string;
  jobName: string;
  jobId: string;
  errorMessage: string;
  failedAt: string;
}

/** Entries are "completed" once the dead-letter worker has raised their alert. */
const DEAD_LETTER_STATES = ['completed', 'waiting', 'active', 'delayed', 'failed'];
const PAGE_SIZE = 500;
/** Matches the retention in queue-registry; older entries are only counted. */
const MAX_INSPECTED = 2000;

const text = (value: unknown, fallback = ''): string =>
  typeof value === 'string' && value.length > 0 ? value : fallback;

export function readDeadLetterPayload(data: unknown): DeadLetterPayload {
  const record = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
  return {
    sourceQueue: text(record.sourceQueue, 'unknown'),
    jobName: text(record.jobName, 'unknown'),
    jobId: text(record.jobId),
    errorMessage: text(record.errorMessage),
    failedAt: text(record.failedAt)
  };
}

/**
 * Exact number of dead-letter entries plus where they came from. The total is the
 * queue's own count, never the number of entries that happened to be read.
 */
export async function summarizeDeadLetters(
  queue: DeadLetterQueueLike
): Promise<{ total: number; bySourceQueue: Record<string, number> }> {
  const counts = await queue.getJobCounts(...DEAD_LETTER_STATES);
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const bySourceQueue: Record<string, number> = {};
  let inspected = 0;
  for (const state of DEAD_LETTER_STATES) {
    for (let start = 0; start < (counts[state] ?? 0) && inspected < MAX_INSPECTED; start += PAGE_SIZE) {
      const jobs = await queue.getJobs([state], start, start + PAGE_SIZE - 1);
      for (const job of jobs) {
        if (!job) continue;
        const { sourceQueue } = readDeadLetterPayload(job.data);
        bySourceQueue[sourceQueue] = (bySourceQueue[sourceQueue] ?? 0) + 1;
        inspected += 1;
      }
    }
  }
  if (total > inspected) {
    bySourceQueue['older-entries'] = total - inspected;
  }
  return { total, bySourceQueue };
}
