import { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createOutboxWatch, currentOutboxBacklog } from './outbox-watch';

describe.skipIf(!process.env.DATABASE_URL)('outbox watch (Postgres)', () => {
  const prisma = new PrismaClient();
  afterAll(() => prisma.$disconnect());

  it('finds the row the workers left, not the one they hold or have published', async () => {
    const longAgo = Date.parse('2001-01-01T00:00:00Z');
    const alert = vi.fn(async () => 'sent' as const);
    const done = new Error('roll back');
    // Never committed, so no worker can take the rows.
    await expect(
      prisma.$transaction(async (tx) => {
        const base = { queueName: 'notifications', jobName: 'outbox-watch-test', payload: {} };
        const add = (minutes: number, extra: object) =>
          tx.outboxMessage.create({
            data: { ...base, updatedAt: new Date(longAgo + minutes * 60_000), ...extra }
          });
        await add(0, { lockedUntil: new Date('2100-01-01T00:00:00Z') });
        await add(1, { status: 'PUBLISHED' });
        await add(2, { status: 'FAILED' });
        await add(3, {});

        let clock = longAgo;
        const check = createOutboxWatch({
          prisma: tx,
          redis: { get: async () => null, set: async () => 'OK', del: async () => 1 },
          outboxQueue: { isPaused: async () => false },
          alert,
          now: () => clock
        });
        clock = longAgo + 8 * 60_000;
        await check();
        expect(currentOutboxBacklog()?.since).toBe(longAgo + 3 * 60_000);
        expect(alert).not.toHaveBeenCalled();
        clock += 1000;
        await check();
        expect(alert).toHaveBeenCalledTimes(1);
        throw done;
      })
    ).rejects.toBe(done);
  });
});
