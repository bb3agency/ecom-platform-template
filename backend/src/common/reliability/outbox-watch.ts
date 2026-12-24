import type { PrismaClient } from '@prisma/client';
import type { Queue } from 'bullmq';
import type { AlertDeliveryResult } from '@modules/notifications/notification-failure-alert';
import {
  parseRestartShed,
  readMaintenanceState,
  type MaintenanceStatePrismaLike,
  type MaintenanceStateRedisLike
} from './maintenance-state';

/**
 * Tells whether the workers still empty the outbox. They do so every 2 seconds, so a row that
 * stays there means that orders, messages, bookings and refunds are not being processed.
 */
export const OUTBOX_STUCK_AFTER_MS = 5 * 60 * 1000;
/** A pause nobody announced (a drain, an operator) is taken as meant for this long. */
const PAUSE_TOLERATED_MS = 30 * 60 * 1000;
/** A check that takes longer had to wait for the database or Redis, and so had the workers. */
const SLOW_CHECK_MS = 5 * 1000;
const ALERT_KEY = 'notifications:alert-sent:outbox-waiting';
const ALERT_EVERY_SECONDS = 60 * 60;

type OutboxBacklog = { waiting: number; since: number };

let backlog: OutboxBacklog | null = null;

/** Rows the workers should have taken by now, as of the last check, and since when they wait. */
export function currentOutboxBacklog(): OutboxBacklog | null {
  return backlog;
}

/** Test hook: forget the last check. */
export function resetOutboxWatchForTests(): void {
  backlog = null;
}

type OutboxWatchDeps = {
  prisma: Pick<PrismaClient, 'outboxMessage'> & MaintenanceStatePrismaLike;
  redis: MaintenanceStateRedisLike & { del: (key: string) => Promise<unknown> };
  outboxQueue: Pick<Queue, 'isPaused'>;
  /** Called by one API process at a time, and not again for an hour unless the mail could not be sent. */
  alert: (message: string) => Promise<AlertDeliveryResult>;
  now?: () => number;
};

/**
 * @returns The check to run on a timer. It never throws.
 */
export function createOutboxWatch(deps: OutboxWatchDeps): () => Promise<void> {
  const now = deps.now ?? (() => Date.now());
  // Waiting counts from here at the earliest: from the start of this process, or from the last
  // moment there was a good reason for rows to wait.
  let countFrom = now();
  let pausedSince: number | null = null;
  let running = false;

  const isHeldOnPurpose = async (): Promise<boolean> => {
    const state = await readMaintenanceState({ prisma: deps.prisma, redis: deps.redis });
    if (await deps.outboxQueue.isPaused()) {
      pausedSince ??= now();
    } else {
      pausedSince = null;
    }
    return (
      state.mode === 'maintenance' ||
      parseRestartShed(state) !== null ||
      (pausedSince !== null && now() - pausedSince < PAUSE_TOLERATED_MS)
    );
  };

  const startOver = (): void => {
    countFrom = now();
    backlog = null;
  };

  return async () => {
    if (running) return;
    running = true;
    const startedAt = now();
    try {
      const held = await isHeldOnPurpose();
      const where = {
        status: 'PENDING' as const,
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: new Date(startedAt) } }]
      };
      // Every attempt and every replay updates the row, so `updatedAt` is when it was last touched.
      const oldest = await deps.prisma.outboxMessage.findFirst({
        where,
        orderBy: { updatedAt: 'asc' },
        select: { updatedAt: true, lockedUntil: true }
      });
      if (held || now() - startedAt > SLOW_CHECK_MS) {
        startOver();
        return;
      }
      if (!oldest) {
        backlog = null;
        return;
      }
      const since = Math.max(countFrom, oldest.updatedAt.getTime(), oldest.lockedUntil?.getTime() ?? 0);
      const waiting = await deps.prisma.outboxMessage.count({ where });
      backlog = waiting > 0 ? { waiting, since } : null;
      if (!backlog || now() - since <= OUTBOX_STUCK_AFTER_MS) return;

      if ((await deps.redis.set(ALERT_KEY, '1', 'EX', ALERT_EVERY_SECONDS, 'NX')) !== 'OK') return;
      const result = await deps.alert(
        `The background workers have not picked up any of ${waiting} waiting message(s) for more than 5 minutes. ` +
          'Orders are not processed, and customer messages, courier bookings and refunds are not sent. ' +
          (pausedSince === null
            ? 'Check that the workers container is running and read its log.'
            : 'The outbox-dispatch queue is paused: run scripts/resume-paused-queues.js or resume it in Bull Board.')
      );
      if (result === 'failed') await deps.redis.del(ALERT_KEY);
    } catch {
      // The database or Redis does not answer. That is reported elsewhere, and says nothing about the workers.
      startOver();
    } finally {
      running = false;
    }
  };
}
