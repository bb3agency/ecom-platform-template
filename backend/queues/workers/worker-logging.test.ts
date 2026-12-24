import { EventEmitter } from 'events';
import { Job, UnrecoverableError } from 'bullmq';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { attachWorkerLogging, isTerminalFailure } from './worker-logging';

class WorkerMock extends EventEmitter {
  constructor(public readonly name: string) {
    super();
  }
}

describe('attachWorkerLogging', () => {
  it('logs active and completed with duration', () => {
    const worker = new WorkerMock('order-processing');
    const logger = {
      info: vi.fn(),
      error: vi.fn()
    };

    attachWorkerLogging(worker, logger as never);
    worker.emit('active', { id: 'job_1', name: 'payment-webhook', attemptsMade: 0 });
    // BullMQ increments attemptsMade before emitting 'completed'.
    worker.emit('completed', { id: 'job_1', name: 'payment-webhook', attemptsMade: 1 });

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        queue: 'order-processing',
        jobName: 'payment-webhook',
        jobId: 'job_1',
        attempt: 1,
        status: 'active'
      }),
      'BullMQ job started'
    );

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        queue: 'order-processing',
        jobName: 'payment-webhook',
        jobId: 'job_1',
        attempt: 1,
        status: 'success',
        durationMs: expect.any(Number)
      }),
      'BullMQ job completed'
    );
  });

  it('writes down why a lost job could not be put in the dead-letter queue', async () => {
    const lines: string[] = [];
    const worker = new WorkerMock('shipping');
    const deadLetterQueue = { add: async () => Promise.reject(new Error('OOM command not allowed')) };
    attachWorkerLogging(worker, pino({}, { write: (line: string) => void lines.push(line) }), deadLetterQueue as never);
    worker.emit('failed', { id: 'job_9', name: 'create-shipment', attemptsMade: 1 }, new Error('x'));
    await vi.waitFor(() => expect(lines.at(-1)).toContain('Failed to enqueue terminal failure'));
    expect(lines.at(-1)).toContain('OOM command not allowed');
  });

  it('logs the runs of the outbox sweep for debugging only', () => {
    const worker = new WorkerMock('outbox-dispatch');
    const logger = { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() };
    attachWorkerLogging(worker as never, logger as never);
    worker.emit('active', { id: 'repeat:1', name: 'publish-pending', attemptsMade: 0 });
    worker.emit('completed', { id: 'repeat:1', name: 'publish-pending', attemptsMade: 1 });
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledTimes(2);
  });

  it('logs failed jobs with error and attempt', () => {
    const worker = new WorkerMock('refunds');
    const logger = {
      info: vi.fn(),
      error: vi.fn()
    };

    attachWorkerLogging(worker, logger as never);
    worker.emit('failed', { id: 'job_2', name: 'initiate-razorpay-refund', attemptsMade: 1 }, new Error('provider timeout'));

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        queue: 'refunds',
        jobName: 'initiate-razorpay-refund',
        jobId: 'job_2',
        attempt: 1,
        status: 'failure',
        errorMessage: 'provider timeout'
      }),
      'BullMQ job failed'
    );
  });

  describe('terminal failure detection (be-rel-01)', () => {
    function setup() {
      const worker = new WorkerMock('notifications');
      const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
      const deadLetterQueue = { add: vi.fn().mockResolvedValue(undefined) };
      const onFailure = vi.fn();
      attachWorkerLogging(worker, logger as never, deadLetterQueue as never, onFailure);
      return { worker, deadLetterQueue, onFailure };
    }

    it('does not dead-letter when BullMQ still has a retry left (2nd of 3 attempts)', () => {
      const { worker, deadLetterQueue, onFailure } = setup();
      // attemptsMade is already incremented by moveToFailed when 'failed' fires.
      worker.emit('failed', { id: 'j', name: 'send-sms', attemptsMade: 2, opts: { attempts: 3 } }, new Error('x'));
      expect(deadLetterQueue.add).not.toHaveBeenCalled();
      expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ attempt: 2, terminalFailure: false }));
    });

    it('dead-letters exactly once after the last attempt', () => {
      const { worker, deadLetterQueue, onFailure } = setup();
      worker.emit('failed', { id: 'j', name: 'send-sms', attemptsMade: 1, opts: { attempts: 3 } }, new Error('x'));
      worker.emit('failed', { id: 'j', name: 'send-sms', attemptsMade: 2, opts: { attempts: 3 } }, new Error('x'));
      worker.emit('failed', { id: 'j', name: 'send-sms', attemptsMade: 3, opts: { attempts: 3 } }, new Error('x'));
      expect(deadLetterQueue.add).toHaveBeenCalledTimes(1);
      expect(onFailure).toHaveBeenLastCalledWith(expect.objectContaining({ attempt: 3, terminalFailure: true }));
    });

    it('treats UnrecoverableError on the first attempt as terminal', () => {
      const { worker, deadLetterQueue, onFailure } = setup();
      worker.emit(
        'failed',
        { id: 'j', name: 'send-email', attemptsMade: 1, opts: { attempts: 3 } },
        new UnrecoverableError('bad template')
      );
      expect(deadLetterQueue.add).toHaveBeenCalledTimes(1);
      expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1, terminalFailure: true }));
    });

    it('agrees with BullMQ Job.shouldRetryJob for every attempt (replicates moveToFailed ordering)', async () => {
      const shouldRetryJob = (Job.prototype as unknown as { shouldRetryJob: unknown }).shouldRetryJob as (
        this: unknown,
        err: Error
      ) => Promise<[boolean, number]>;
      for (const attempts of [1, 2, 3, 5]) {
        for (let before = 0; before < attempts; before += 1) {
          for (const err of [new Error('transient'), new UnrecoverableError('fatal')]) {
            const bullJob = { attemptsMade: before, opts: { attempts }, discarded: false, queue: { opts: {} } };
            const [shouldRetry] = await shouldRetryJob.call(bullJob, err);
            // moveToFailed increments attemptsMade before the 'failed' event fires.
            const afterIncrement = { name: 'n', attemptsMade: before + 1, opts: { attempts } };
            expect(isTerminalFailure(afterIncrement, err)).toBe(!shouldRetry);
          }
        }
      }
    });
  });

  describe('runs of a schedule', () => {
    it('keep one dead-letter entry per schedule, with the latest failure, and are alerted every time', async () => {
      const entries = new Map<string, unknown>();
      const deadLetterQueue = {
        remove: async (id: string) => Number(entries.delete(id)),
        // As BullMQ: an id that is still there is not added again.
        add: async (_name: string, data: { jobId: string }, options?: { jobId?: string }) => {
          const id = options?.jobId ?? `entry-${entries.size}`;
          if (!entries.has(id)) entries.set(id, data);
        }
      };
      const onFailure = vi.fn();
      const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
      const worker = new WorkerMock('outbox-dispatch');
      attachWorkerLogging(worker, logger as never, deadLetterQueue as never, onFailure);

      for (const run of [1, 2, 3]) {
        const id = `repeat:outbox-dispatch:publish-pending:${run}`;
        worker.emit('failed', { id, name: 'publish-pending', attemptsMade: 3, opts: { attempts: 3 } }, new Error(`failure ${run}`));
        await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledTimes(run));
      }
      expect([...entries.values()]).toEqual([expect.objectContaining({ errorMessage: 'failure 3', sourceQueue: 'outbox-dispatch' })]);
      expect(onFailure).toHaveBeenCalledTimes(3);

      worker.emit('failed', { id: 'repeat:cleanup:1', name: 'cleanup', attemptsMade: 1 }, new Error('x'));
      worker.emit('failed', { id: 'publish-1', name: 'publish-pending', attemptsMade: 1 }, new Error('x'));
      worker.emit('failed', { id: 'publish-2', name: 'publish-pending', attemptsMade: 1 }, new Error('x'));
      await vi.waitFor(() => expect(entries.size).toBe(4));
    });
  });
});
