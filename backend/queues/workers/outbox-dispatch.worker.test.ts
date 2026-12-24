import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OUTBOX_MAX_BATCHES_PER_SWEEP, createOutboxDispatchWorker } from './outbox-dispatch.worker';

type OutboxDispatchDeps = NonNullable<Parameters<typeof createOutboxDispatchWorker>[1]>;
type OutboxDispatchWorkerType = NonNullable<OutboxDispatchDeps['Worker']>;
type OutboxDispatchPrismaType = NonNullable<OutboxDispatchDeps['PrismaClient']>;
type OutboxDispatchQueueRegistryFactory = NonNullable<OutboxDispatchDeps['createQueueRegistry']>;

describe('outbox-dispatch worker', () => {
  let processor: undefined | ((job: { name: string; data: Record<string, unknown> }) => Promise<void>);
  let pending: Array<Record<string, unknown>> = [];
  let failedCount = 0;
  const outboxUpdate = vi.fn();
  const outboxUpdateMany = vi.fn(async () => ({ count: 1 }));
  const queueAdd = vi.fn();
  const queueClose = vi.fn();

  function MockWorker(_name: string, proc: (job: { name: string; data: Record<string, unknown> }) => Promise<void>) {
    processor = proc;
  }

  function MockPrismaClient() {
    return {
      outboxMessage: {
        findMany: vi.fn(async () => pending),
        update: outboxUpdate,
        updateMany: outboxUpdateMany,
        count: vi.fn(async () => failedCount)
      }
    };
  }

  function mockCreateQueueRegistry() {
    return {
      notifications: { add: queueAdd, close: queueClose },
      orderProcessing: { add: queueAdd, close: queueClose },
      shipping: { add: queueAdd, close: queueClose },
      refunds: { add: queueAdd, close: queueClose },
      analytics: { add: queueAdd, close: queueClose },
      inventoryAlerts: { add: queueAdd, close: queueClose },
      cartCleanup: { add: queueAdd, close: queueClose },
      outboxDispatch: { add: queueAdd, close: queueClose },
      reconciliation: { add: queueAdd, close: queueClose }
    };
  }

  const workerDeps = {
    Worker: MockWorker as unknown as OutboxDispatchWorkerType,
    PrismaClient: MockPrismaClient as unknown as OutboxDispatchPrismaType,
    createQueueRegistry: mockCreateQueueRegistry as unknown as OutboxDispatchQueueRegistryFactory
  };

  beforeEach(() => {
    processor = undefined;
    pending = [];
    failedCount = 0;
    outboxUpdate.mockReset();
    outboxUpdateMany.mockClear();
    queueAdd.mockReset();
    queueClose.mockReset();
  });

  it('publishes pending messages and marks them published', async () => {
    createOutboxDispatchWorker({} as never, workerDeps);
    pending = [
      {
        id: 'outbox_1',
        queueName: 'notifications',
        jobName: 'send-email',
        payload: { to: 'x@example.com' },
        jobId: 'job_1',
        attemptCount: 0,
        createdAt: new Date()
      }
    ];

    await processor?.({ name: 'publish-pending', data: {} });

    expect(queueAdd).toHaveBeenCalledWith('send-email', { to: 'x@example.com' }, { jobId: 'job_1' });
    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox_1' },
        data: expect.objectContaining({ status: 'PUBLISHED' })
      })
    );
  });

  it('sanitizes colon jobIds before queue.add (BullMQ rejects ids with ":" — cancel-shipment / OrderShipped regression)', async () => {
    createOutboxDispatchWorker({} as never, workerDeps);
    pending = [
      {
        id: 'outbox_colon',
        queueName: 'shipping',
        jobName: 'cancel-shipment',
        payload: { orderId: 'order_1', awbNumber: 'AWB1' },
        jobId: 'cancel-shipment:order_1',
        attemptCount: 0,
        createdAt: new Date()
      }
    ];

    await processor?.({ name: 'publish-pending', data: {} });

    expect(queueAdd).toHaveBeenCalledWith(
      'cancel-shipment',
      { orderId: 'order_1', awbNumber: 'AWB1' },
      { jobId: 'cancel-shipment-order_1' }
    );
    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox_colon' },
        data: expect.objectContaining({ status: 'PUBLISHED' })
      })
    );
  });

  it('moves dead-letter message back to pending on replay request', async () => {
    createOutboxDispatchWorker({} as never, workerDeps);
    await processor?.({
      name: 'replay-dead-letter',
      data: { outboxMessageId: 'outbox_failed', requestedBy: 'admin_1' }
    });

    expect(outboxUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox_failed', status: 'FAILED' }
      })
    );
  });

  it('replay clears the exhausted attempt count and the lease (async 15)', async () => {
    createOutboxDispatchWorker({} as never, workerDeps);
    await processor?.({ name: 'replay-dead-letter', data: { outboxMessageId: 'outbox_failed', requestedBy: 'admin_1' } });

    expect(outboxUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'PENDING', attemptCount: 0, lockedUntil: null }) })
    );
  });

  describe('claim lease against a stateful table', () => {
    type Row = {
      id: string;
      queueName: string;
      jobName: string;
      payload: object;
      jobId: string | null;
      status: string;
      attemptCount: number;
      lockedUntil: Date | null;
      createdAt: Date;
    };
    type LeaseWhere = { id?: string; status?: string; OR?: Array<{ lockedUntil: null | { lt: Date } }> };
    let row: Row;

    function matches(where: LeaseWhere): boolean {
      if (where.id && where.id !== row.id) return false;
      if (where.status && where.status !== row.status) return false;
      if (!where.OR) return true;
      return where.OR.some((c) =>
        c.lockedUntil === null ? row.lockedUntil === null : row.lockedUntil !== null && row.lockedUntil < c.lockedUntil.lt
      );
    }
    function apply(data: Record<string, unknown>) {
      const { attemptCount, ...rest } = data;
      Object.assign(row, rest);
      if (attemptCount && typeof attemptCount === 'object') row.attemptCount += 1;
      else if (typeof attemptCount === 'number') row.attemptCount = attemptCount;
    }

    /** Both sweeps read the row before either claims it. */
    function start(overrides: Partial<Row> = {}, reads = 1) {
      row = {
        id: 'ob_1', queueName: 'refunds', jobName: 'initiate-razorpay-refund', payload: { orderId: 'o1' },
        jobId: null, status: 'PENDING', attemptCount: 0, lockedUntil: null, createdAt: new Date(), ...overrides
      };
      let seen = 0;
      let release: () => void = () => undefined;
      const allRead = new Promise<void>((resolve) => { release = resolve; });
      const prisma = {
        outboxMessage: {
          findMany: vi.fn(async (args: { where: LeaseWhere }) => {
            const found = matches(args.where) ? [{ ...row }] : [];
            seen += 1;
            if (seen >= reads) release();
            await allRead;
            return found;
          }),
          update: vi.fn(async (args: { data: Record<string, unknown> }) => apply(args.data)),
          updateMany: vi.fn(async (args: { where: LeaseWhere; data: Record<string, unknown> }) => {
            if (!matches(args.where)) return { count: 0 };
            apply(args.data);
            return { count: 1 };
          }),
          count: vi.fn(async () => 0)
        }
      };
      createOutboxDispatchWorker({} as never, {
        Worker: MockWorker as unknown as OutboxDispatchWorkerType,
        prisma: prisma as unknown as NonNullable<OutboxDispatchDeps['prisma']>,
        createQueueRegistry: mockCreateQueueRegistry as unknown as OutboxDispatchQueueRegistryFactory
      });
      return prisma;
    }

    it('two overlapping sweeps publish a row once', async () => {
      start({}, 2);
      await Promise.all([
        processor?.({ name: 'publish-pending', data: {} }),
        processor?.({ name: 'publish-pending', data: {} })
      ]);

      expect(queueAdd).toHaveBeenCalledTimes(1);
      expect(row).toMatchObject({ status: 'PUBLISHED', attemptCount: 1, lockedUntil: null });
    });

    it('leaves a row alone while another worker holds it, and recovers it once that lease expires', async () => {
      start({ lockedUntil: new Date(Date.now() + 60_000), attemptCount: 1 });
      await processor?.({ name: 'publish-pending', data: {} });
      expect(queueAdd).not.toHaveBeenCalled();

      // The worker that claimed it died: nothing ever cleared the lease.
      row.lockedUntil = new Date(Date.now() - 1);
      await processor?.({ name: 'publish-pending', data: {} });
      expect(queueAdd).toHaveBeenCalledTimes(1);
      expect(row.status).toBe('PUBLISHED');
    });

    it('releases the lease on a failed publish so the next sweep retries at once', async () => {
      start();
      queueAdd.mockRejectedValueOnce(new Error('redis down'));
      await processor?.({ name: 'publish-pending', data: {} });
      expect(row).toMatchObject({ status: 'PENDING', attemptCount: 1, lockedUntil: null });
    });

    it('gives a row without a jobId a stable one, so a re-publish after a crash is deduplicated', async () => {
      start();
      await processor?.({ name: 'publish-pending', data: {} });
      expect(queueAdd).toHaveBeenCalledWith('initiate-razorpay-refund', { orderId: 'o1' }, { jobId: 'outbox-ob_1' });
    });

    it('a failed PUBLISHED write after a successful enqueue is not counted as a failed publish', async () => {
      const prisma = start({ attemptCount: 4 });
      prisma.outboxMessage.update.mockRejectedValueOnce(new Error('db blip'));
      await processor?.({ name: 'publish-pending', data: {} });
      expect(row.status).toBe('PENDING');
      expect(row.lockedUntil).not.toBeNull();
    });
  });

  describe('more rows than one batch', () => {
    type QueuedRow = { id: string; status: string; attemptCount: number };
    let rows: QueuedRow[];
    let worker: { closing?: Promise<void> };

    function start(count: number) {
      rows = Array.from({ length: count }, (_, index) => ({ id: `ob_${index}`, status: 'PENDING', attemptCount: 0 }));
      const byId = (id: string) => rows.find((row) => row.id === id)!;
      const prisma = {
        outboxMessage: {
          findMany: vi.fn(async ({ where, take }: { where: { id?: { notIn: string[] } }; take: number }) =>
            rows
              .filter((row) => row.status === 'PENDING' && !where.id?.notIn.includes(row.id))
              .slice(0, take)
              .map((row) => ({ ...row, queueName: 'analytics', jobName: 'record-event', payload: {}, jobId: row.id, createdAt: new Date() }))
          ),
          update: vi.fn(async ({ where, data }: { where: { id: string }; data: { status: string } }) =>
            Object.assign(byId(where.id), { status: data.status })
          ),
          updateMany: vi.fn(async ({ where, data }: { where: { id: string }; data: { status?: string; attemptCount?: object } }) => {
            const row = byId(where.id);
            if (data.attemptCount) row.attemptCount += 1;
            if (data.status) row.status = data.status;
            return { count: 1 };
          }),
          count: vi.fn(async () => 0)
        }
      };
      worker = createOutboxDispatchWorker({} as never, {
        Worker: MockWorker as unknown as OutboxDispatchWorkerType,
        prisma: prisma as unknown as NonNullable<OutboxDispatchDeps['prisma']>,
        createQueueRegistry: mockCreateQueueRegistry as unknown as OutboxDispatchQueueRegistryFactory
      }) as unknown as typeof worker;
      return prisma;
    }
    const sweep = async () => processor?.({ name: 'publish-pending', data: {} });
    const publishedIds = () => queueAdd.mock.calls.map(([, , options]) => (options as { jobId: string }).jobId);

    it('one sweep sends all of them, in order', async () => {
      start(500);
      await sweep();
      expect(publishedIds()).toEqual(rows.map(({ id }) => id));
      expect(rows.every(({ status }) => status === 'PUBLISHED')).toBe(true);
    });

    it('tries a failing row once and still sends the rest', async () => {
      start(120);
      queueAdd.mockImplementation(async (_name: string, _payload: object, { jobId }: { jobId: string }) => {
        if (jobId === 'ob_0') throw new Error('refused');
      });
      await sweep();
      expect(rows[0]).toMatchObject({ status: 'PENDING', attemptCount: 1 });
      expect(rows.slice(1).every(({ status }) => status === 'PUBLISHED')).toBe(true);
    });

    it('stops when nothing in a batch could be sent, so an outage does not use up the attempts of every row', async () => {
      start(500);
      queueAdd.mockRejectedValue(new Error('redis down'));
      await sweep();
      expect(queueAdd).toHaveBeenCalledTimes(50);
      expect(rows.filter(({ attemptCount }) => attemptCount > 0)).toHaveLength(50);
    });

    it('stops at the cap and leaves the rest to the next sweep', async () => {
      start(OUTBOX_MAX_BATCHES_PER_SWEEP * 50 + 1);
      await sweep();
      expect(rows.filter(({ status }) => status === 'PENDING')).toHaveLength(1);
      await sweep();
      expect(rows.filter(({ status }) => status === 'PENDING')).toHaveLength(0);
    });

    it('finishes only the batch in hand once the worker is closing', async () => {
      start(500);
      queueAdd.mockImplementationOnce(async () => {
        worker.closing = Promise.resolve();
      });
      await sweep();
      expect(queueAdd).toHaveBeenCalledTimes(50);
      expect(queueClose).toHaveBeenCalled();
    });
  });

  it('marks notification outbox message as FAILED after terminal publish error', async () => {
    createOutboxDispatchWorker({} as never, workerDeps);
    pending = [
      {
        id: 'outbox_terminal_1',
        queueName: 'notifications',
        jobName: 'send-primary',
        payload: { template: 'OrderConfirmed', email: 'customer@example.com' },
        jobId: 'job_terminal_1',
        attemptCount: 4,
        createdAt: new Date()
      }
    ];
    queueAdd.mockRejectedValueOnce(new Error('redis publish failed'));

    await processor?.({ name: 'publish-pending', data: {} });

    // Guarded on PENDING so a worker that outlived its lease cannot un-publish the row.
    expect(outboxUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox_terminal_1', status: 'PENDING' },
        data: expect.objectContaining({
          status: 'FAILED',
          lastError: 'redis publish failed'
        })
      })
    );
  });
});
