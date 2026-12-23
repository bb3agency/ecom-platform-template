import type { JobsOptions } from 'bullmq';
import { FastifyInstance } from 'fastify';
import { recordQueueHealthSnapshot } from '@common/observability/metrics';
import { guardRedisDuplicate } from '@common/redis/redis-connection';
import { createOutboxWatch } from '@common/reliability/outbox-watch';
import { createQueueRegistry } from '@queues/queue-registry';
import { sendTechnicalFailureAlert } from '@modules/notifications/notification-failure-alert';
import {
  RAZORPAY_CAPTURE_RECONCILE_INTERVAL_MS,
  RAZORPAY_CAPTURE_RECONCILE_JOB,
  RAZORPAY_CAPTURE_RECONCILE_SCHEDULER_ID,
  isRazorpayCaptureReconcileEnabled
} from '@common/payments/razorpay-capture-reconcile-config';

/** Codes, order messages and bookings wait in the outbox for the next sweep, so it comes often. */
export const OUTBOX_SWEEP_EVERY_MS = 2 * 1000;

/**
 * A finished sweep is only kept for a look at what ran. There are 43,200 a day, so 500 are enough.
 * Applies to the whole set, older ones included.
 */
export const outboxSweepJobOptions: JobsOptions = {
  removeOnComplete: { age: 86400, count: 500 },
  removeOnFail: { age: 604800, count: 500 }
};

export async function registerBullmqPlugin(fastify: FastifyInstance): Promise<void> {
  const connection = guardRedisDuplicate(fastify.redis, fastify.log, 'bullmq-queues', {
    onPersistentError: (err) => {
      void sendTechnicalFailureAlert({
        prisma: fastify.prisma,
        template: 'BullmqRedisConnectionError',
        channel: 'UNKNOWN',
        recipient: 'bullmq-runtime',
        errorMessage: err.message,
        failureStage: 'CORE_LOGIC',
        domain: 'queues',
        component: 'bullmq-plugin'
      });
    }
  });
  const queues = createQueueRegistry(connection);

  /** Safe to repeat: a schedule that is already there is replaced by itself. */
  let allRegistered = false;
  const registerSchedules = async (): Promise<void> => {
    allRegistered = false;
    try {
      await queues.inventoryAlerts.upsertJobScheduler(
        'inventory-alerts:check-low-stock',
        { every: 60 * 60 * 1000 },
        { name: 'check-low-stock', data: {} }
      );

      await queues.cartCleanup.upsertJobScheduler(
        'cart-cleanup:delete-expired-guest-carts',
        { pattern: '0 2 * * *' },
        { name: 'delete-expired-guest-carts', data: {} }
      );

      await queues.cartCleanup.upsertJobScheduler(
        'cart-cleanup:release-expired-reservations',
        { every: 60 * 1000 },
        { name: 'release-expired-reservations', data: {} }
      );

      await queues.cartCleanup.upsertJobScheduler(
        'cart-cleanup:purge-expired-idempotency-records',
        { pattern: '0 3 * * *' },
        { name: 'purge-expired-idempotency-records', data: {} }
      );

      await queues.cartCleanup.upsertJobScheduler(
        'cart-cleanup:purge-published-outbox-messages',
        { pattern: '0 4 * * 0' },
        { name: 'purge-published-outbox-messages', data: {} }
      );

      await queues.cartCleanup.upsertJobScheduler(
        'cart-cleanup:purge-expired-refresh-tokens',
        { pattern: '0 3 * * *' },
        { name: 'purge-expired-refresh-tokens', data: {} }
      );

      await queues.cartCleanup.upsertJobScheduler(
        'cart-cleanup:purge-expired-ops-invites',
        { every: 15 * 60 * 1000 },
        { name: 'purge-expired-ops-invites', data: {} }
      );

      await queues.cartCleanup.upsertJobScheduler(
        'cart-cleanup:purge-expired-ops-otp-challenges',
        { every: 15 * 60 * 1000 },
        { name: 'purge-expired-ops-otp-challenges', data: {} }
      );

      await queues.cartCleanup.upsertJobScheduler(
        'cart-cleanup:verify-audit-chains',
        { pattern: '30 3 * * *' },
        { name: 'verify-audit-chains', data: {} }
      );

      await queues.cartCleanup.upsertJobScheduler(
        'cart-cleanup:purge-old-notification-acceptances',
        { pattern: '45 3 * * *' },
        { name: 'purge-old-notification-acceptances', data: {} }
      );

      if (queues.outboxDispatch) {
        await queues.outboxDispatch.upsertJobScheduler(
          'outbox-dispatch:publish-pending',
          { every: OUTBOX_SWEEP_EVERY_MS },
          { name: 'publish-pending', data: {}, opts: outboxSweepJobOptions }
        );
      }

      if (queues.reconciliation) {
        await queues.reconciliation.upsertJobScheduler(
          'reconciliation:run-order-lifecycle-check',
          { every: 60 * 60 * 1000 },
          { name: 'run-order-lifecycle-check', data: {} }
        );

        // Catches captures whose payment.captured webhook never arrived. Removed (not
        // just skipped) when disabled so switching the flag off stops the schedule.
        if (isRazorpayCaptureReconcileEnabled()) {
          await queues.reconciliation.upsertJobScheduler(
            RAZORPAY_CAPTURE_RECONCILE_SCHEDULER_ID,
            { every: RAZORPAY_CAPTURE_RECONCILE_INTERVAL_MS },
            { name: RAZORPAY_CAPTURE_RECONCILE_JOB, data: {} }
          );
        } else {
          await queues.reconciliation.removeJobScheduler(RAZORPAY_CAPTURE_RECONCILE_SCHEDULER_ID);
        }
        // be-rel-05 follow-up: re-drive webhook inbox rows stuck in PROCESSING
        // (crash between the inbox claim and the outbox write).
        await queues.reconciliation.upsertJobScheduler(
          'reconciliation:reclaim-stuck-webhook-inbox',
          { every: 5 * 60 * 1000 },
          { name: 'reclaim-stuck-webhook-inbox', data: {} }
        );
      }

      allRegistered = true;
      fastify.log.info('BullMQ job schedulers registered');
    } catch (err) {
      fastify.log.error({ err }, 'BullMQ job scheduler registration failed (non-fatal)');
      void sendTechnicalFailureAlert({
        prisma: fastify.prisma,
        template: 'BullmqSchedulerRegistration',
        channel: 'UNKNOWN',
        recipient: 'bullmq-scheduler',
        errorMessage: err instanceof Error ? err.message : 'BullMQ scheduler registration failed',
        failureStage: 'CORE_LOGIC',
        domain: 'queues',
        component: 'bullmq-plugin'
      });
    }
  };

  // Schedule recurring jobs after startup — fire-and-forget so they never block boot.
  // Uses setImmediate to yield the event loop first, ensuring Redis connection is stable.
  setImmediate(() => {
    void registerSchedules();
  });

  /**
   * Redis can lose its data while this process keeps running (every deployment has the outbox
   * schedule), or go away while the schedules are being registered.
   */
  const restoreLostSchedules = async (): Promise<void> => {
    try {
      if ((await queues.outboxDispatch.getJobSchedulersCount()) > 0 && allRegistered) {
        return;
      }
    } catch {
      // Redis does not answer: the next tick asks again.
      return;
    }
    fastify.log.warn('Job schedulers are missing — registering them again');
    await registerSchedules();
  };

  // Runs in the API, because workers that are down cannot report it themselves.
  const checkOutbox = createOutboxWatch({
    prisma: fastify.prisma,
    redis: fastify.redis,
    outboxQueue: queues.outboxDispatch,
    alert: (errorMessage) =>
      sendTechnicalFailureAlert({
        prisma: fastify.prisma,
        template: 'WorkersNotRunning',
        channel: 'UNKNOWN',
        recipient: 'workers',
        errorMessage,
        failureStage: 'CORE_LOGIC',
        domain: 'workers',
        component: 'outbox-watch'
      })
  });

  const queueHealthInterval = setInterval(() => {
    void restoreLostSchedules();
    void checkOutbox();
    void (async () => {
      const queueEntries = Object.entries(queues);
      await Promise.all(queueEntries.map(async ([, queue]) => {
        try {
          const counts = await queue.getJobCounts('waiting', 'active');
          const oldestWaiting = await queue.getWaiting(0, 0);
          const oldestWaitingAgeSeconds = oldestWaiting[0]
            ? Math.max(0, Math.floor((Date.now() - oldestWaiting[0].timestamp) / 1000))
            : 0;

          recordQueueHealthSnapshot({
            queue: queue.name,
            waiting: counts.waiting ?? 0,
            active: counts.active ?? 0,
            oldestWaitingAgeSeconds
          });
        } catch {
          // Queue health polling must never crash plugin lifecycle.
        }
      }));
    })();
  }, 30_000);
  // .unref() prevents this timer from keeping the event loop alive during shutdown
  queueHealthInterval.unref();

  fastify.decorate('queues', queues);

  fastify.addHook('onClose', async (instance) => {
    clearInterval(queueHealthInterval);
    const closeResults = await Promise.allSettled(
      Object.values(instance.queues).map((queue) => queue.close())
    );
    for (const result of closeResults) {
      if (result.status === 'rejected') {
        instance.log.error({ err: result.reason }, 'Queue close error during plugin shutdown');
        void sendTechnicalFailureAlert({
          prisma: instance.prisma,
          template: 'BullmqQueueClose',
          channel: 'UNKNOWN',
          recipient: 'bullmq-shutdown',
          errorMessage: result.reason instanceof Error ? result.reason.message : String(result.reason),
          failureStage: 'CORE_LOGIC',
          domain: 'queues',
          component: 'bullmq-plugin-shutdown'
        });
      }
    }
    await connection.quit();
  });
}

