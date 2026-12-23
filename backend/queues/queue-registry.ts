import { Queue, type ConnectionOptions, type JobsOptions } from 'bullmq';

export const defaultJobOptions: JobsOptions = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 2000
  },
  removeOnComplete: {
    age: 86400
  },
  removeOnFail: {
    age: 604800
  }
};

/**
 * A message is worth sending late, but not lost because the mail service was away for a minute:
 * 8 attempts, the last about 10 minutes after the first. What a late message would be useless for
 * (a code, a link) says until when it may go out, see common/notifications/message-expiry.ts.
 */
export const notificationJobOptions: JobsOptions = {
  ...defaultJobOptions,
  attempts: 8,
  backoff: { type: 'exponential', delay: 5000 }
};

/**
 * Webhooks of payments and refunds, and what follows a sale. They need the database, and the sender
 * does not repeat a webhook that was accepted. 8 attempts, the last about 4 minutes after the
 * first, outlast a restart of it.
 */
export const orderProcessingJobOptions: JobsOptions = { ...defaultJobOptions, attempts: 8 };

/**
 * How often a job may lose its worker (crash, kill, server restart) before BullMQ gives it up. The
 * count is over the whole life of the job and a refund lives for days, so BullMQ's own limit of 1
 * lost jobs that had attempts left. Every job is written to be run again after a crash; one that
 * ends its worker by itself still stops here.
 */
export const MAX_STALLED_COUNT = 20;

/**
 * Lower for messages: SMS and WhatsApp cannot tell a repeat from a new message, so each crash while
 * one is being sent can reach the customer as one more copy.
 */
export const MAX_STALLED_COUNT_MESSAGES = 3;

/**
 * Entries hold customer data and are only ever read by operators, so they are kept for
 * 90 days and at most 2000 at a time. Every arrival is also alerted and logged. BullMQ
 * applies the limit to the whole completed set each time an entry completes, so entries
 * from before the limit existed are trimmed as well.
 */
export const dlqJobOptions: JobsOptions = {
  attempts: 1,
  removeOnComplete: { age: 90 * 24 * 60 * 60, count: 2000 },
  removeOnFail: false
};

/**
 * The database row is the record; a finished job is only kept for a look at what ran. The limit
 * covers the whole completed set, jobs from before it existed included.
 */
const analyticsJobOptions: JobsOptions = {
  ...defaultJobOptions,
  removeOnComplete: { age: 86400, count: 5000 }
};

export type QueueRegistry = {
  orderProcessing: Queue;
  notifications: Queue;
  shipping: Queue;
  inventoryAlerts: Queue;
  refunds: Queue;
  analytics: Queue;
  cartCleanup: Queue;
  outboxDispatch: Queue;
  reconciliation: Queue;
  deadLetter: Queue;
};

export function createQueueRegistry(connection: ConnectionOptions): QueueRegistry {
  return {
    orderProcessing: new Queue('order-processing', { connection, defaultJobOptions: orderProcessingJobOptions }),
    notifications: new Queue('notifications', { connection, defaultJobOptions: notificationJobOptions }),
    shipping: new Queue('shipping', { connection, defaultJobOptions }),
    inventoryAlerts: new Queue('inventory-alerts', { connection, defaultJobOptions }),
    refunds: new Queue('refunds', { connection, defaultJobOptions }),
    analytics: new Queue('analytics', { connection, defaultJobOptions: analyticsJobOptions }),
    cartCleanup: new Queue('cart-cleanup', { connection, defaultJobOptions }),
    outboxDispatch: new Queue('outbox-dispatch', { connection, defaultJobOptions }),
    reconciliation: new Queue('reconciliation', { connection, defaultJobOptions }),
    deadLetter: new Queue('dead-letter', { connection, defaultJobOptions: dlqJobOptions })
  };
}

