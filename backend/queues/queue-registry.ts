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
    orderProcessing: new Queue('order-processing', { connection, defaultJobOptions }),
    notifications: new Queue('notifications', { connection, defaultJobOptions }),
    shipping: new Queue('shipping', { connection, defaultJobOptions }),
    inventoryAlerts: new Queue('inventory-alerts', { connection, defaultJobOptions }),
    refunds: new Queue('refunds', { connection, defaultJobOptions }),
    analytics: new Queue('analytics', { connection, defaultJobOptions }),
    cartCleanup: new Queue('cart-cleanup', { connection, defaultJobOptions }),
    outboxDispatch: new Queue('outbox-dispatch', { connection, defaultJobOptions }),
    reconciliation: new Queue('reconciliation', { connection, defaultJobOptions }),
    deadLetter: new Queue('dead-letter', { connection, defaultJobOptions: dlqJobOptions })
  };
}

