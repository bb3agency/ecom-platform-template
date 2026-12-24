import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOutboxDispatchWorker } from '@queues/workers/outbox-dispatch.worker';

const databaseUrl = process.env.DATABASE_URL;

type Processor = (job: { name: string; data: object }) => Promise<void>;
type Deps = NonNullable<Parameters<typeof createOutboxDispatchWorker>[1]>;

/** The real sweep against Postgres, on an outbox table of its own: no other worker sees these rows. */
describe.skipIf(!databaseUrl)('outbox sweep against Postgres', () => {
  const schema = 'outbox_sweep_test';
  let prisma: PrismaClient;
  let published: string[] = [];
  let refuse: (jobId: string) => boolean = () => false;

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', schema);
    prisma = new PrismaClient({ datasourceUrl: url.toString() });
    // Left behind only by a run that was killed.
    await prisma.$executeRaw`DROP SCHEMA IF EXISTS outbox_sweep_test CASCADE`;
    await prisma.$executeRaw`CREATE SCHEMA outbox_sweep_test`;
    await prisma.$executeRaw`CREATE TYPE outbox_sweep_test."OutboxStatus" AS ENUM ('PENDING', 'PUBLISHED', 'FAILED')`;
    await prisma.$executeRaw`CREATE TABLE outbox_sweep_test."OutboxMessage" (LIKE public."OutboxMessage" INCLUDING ALL)`;
    await prisma.$executeRaw`ALTER TABLE outbox_sweep_test."OutboxMessage"
      ALTER COLUMN status DROP DEFAULT,
      ALTER COLUMN status TYPE outbox_sweep_test."OutboxStatus" USING status::text::outbox_sweep_test."OutboxStatus",
      ALTER COLUMN status SET DEFAULT 'PENDING'`;
  });

  afterAll(async () => {
    await prisma.$executeRaw`DROP SCHEMA IF EXISTS outbox_sweep_test CASCADE`;
    await prisma.$disconnect();
  });

  function sweeper(): () => Promise<void> {
    let processor: Processor | undefined;
    const queue = {
      add: async (_name: string, _payload: object, { jobId }: { jobId: string }) => {
        if (refuse(jobId)) throw new Error('refused');
        published.push(jobId);
      },
      close: async () => undefined
    };
    createOutboxDispatchWorker({} as never, {
      prisma,
      Worker: function FakeWorker(_name: string, handler: Processor) {
        processor = handler;
      } as unknown as NonNullable<Deps['Worker']>,
      createQueueRegistry: (() => ({ analytics: queue })) as unknown as NonNullable<Deps['createQueueRegistry']>
    });
    return () => processor!({ name: 'publish-pending', data: {} });
  }

  async function seed(count: number): Promise<string[]> {
    published = [];
    refuse = () => false;
    await prisma.outboxMessage.deleteMany();
    const start = Date.now() - 60_000;
    const jobIds = Array.from({ length: count }, (_, index) => `row-${index}`);
    await prisma.outboxMessage.createMany({
      data: jobIds.map((jobId, index) => ({
        queueName: 'analytics',
        jobName: 'record-event',
        payload: {},
        jobId,
        createdAt: new Date(start + index)
      }))
    });
    return jobIds;
  }

  it('one sweep publishes everything that waits, oldest first', async () => {
    const jobIds = await seed(500);
    await sweeper()();
    expect(published).toEqual(jobIds);
    expect(await prisma.outboxMessage.count({ where: { status: 'PUBLISHED', attemptCount: 1, lockedUntil: null } })).toBe(500);
  });

  it('two sweeps at once publish every row once', async () => {
    const jobIds = await seed(170);
    await Promise.all([sweeper()(), sweeper()()]);
    expect([...published].sort()).toEqual([...jobIds].sort());
  });

  it('a row that cannot be published is tried once per sweep and does not hold up the rest', async () => {
    const jobIds = await seed(120);
    refuse = (jobId) => jobId === 'row-3';
    await sweeper()();
    expect(published).toEqual(jobIds.filter((jobId) => jobId !== 'row-3'));
    expect(await prisma.outboxMessage.findMany({ where: { status: { not: 'PUBLISHED' } } })).toMatchObject([
      { jobId: 'row-3', status: 'PENDING', attemptCount: 1, lockedUntil: null, lastError: 'refused' }
    ]);
  });
});
