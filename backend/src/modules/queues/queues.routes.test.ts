import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { Queue } from 'bullmq';

vi.mock('@common/guards/ops-auth.guard', () => ({
  opsAuthGuard: vi.fn(async (request: { opsUser?: unknown }) => {
    request.opsUser = { id: 'ops-1', email: 'ops@example.com', permissions: ['OPS_READ'] };
  })
}));
vi.mock('@common/guards/ops-permissions.guard', () => ({
  opsPermissionGuard: () => vi.fn(async () => undefined)
}));

import { registerQueuesRoutes } from './queues.routes';

describe('registerQueuesRoutes', () => {
  it('registers secured ops queue routes', async () => {
    const app = Fastify();

    app.decorate('redis', { get: vi.fn().mockResolvedValue(null) } as never);

    const dummyQueue = {
      name: 'q',
      add: vi.fn(),
      close: vi.fn(),
      getJobCounts: vi.fn().mockResolvedValue({}),
      isPaused: vi.fn().mockResolvedValue(false),
      getActiveCount: vi.fn().mockResolvedValue(0),
      getWaitingCount: vi.fn().mockResolvedValue(0),
      getCompletedCount: vi.fn().mockResolvedValue(0),
      getFailedCount: vi.fn().mockResolvedValue(0),
      getDelayedCount: vi.fn().mockResolvedValue(0)
    };
    Object.setPrototypeOf(dummyQueue, Queue.prototype);
    const deadLetterQueue = {
      ...dummyQueue,
      getJobs: vi.fn().mockResolvedValue([])
    };
    Object.setPrototypeOf(deadLetterQueue, Queue.prototype);

    app.decorate('queues', {
      orderProcessing: dummyQueue,
      notifications: dummyQueue,
      shipping: dummyQueue,
      inventoryAlerts: dummyQueue,
      refunds: dummyQueue,
      analytics: dummyQueue,
      cartCleanup: dummyQueue,
      outboxDispatch: dummyQueue,
      reconciliation: dummyQueue,
      deadLetter: deadLetterQueue
    } as never);

    await registerQueuesRoutes(app);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/ops/queues/dlq/summary'
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ total: 0, bySourceQueue: {} });

    await app.close();
  });

  it('lists a job that gave up with the number of its order', async () => {
    const app = Fastify();
    app.decorate('redis', { get: vi.fn().mockResolvedValue(null) } as never);
    const findMany = vi.fn().mockResolvedValue([{ id: 'order-1', orderNumber: 'ORD-1001' }]);
    app.decorate('prisma', { order: { findMany } } as never);
    const entry = (jobId: string, originalData: object) => ({
      id: jobId,
      data: { sourceQueue: 'gone', jobName: 'create-shipment', jobId, errorMessage: 'No courier', failedAt: '2026-12-22T10:00:00.000Z', originalData }
    });
    const deadLetter = {
      name: 'dead-letter',
      getJobCounts: vi.fn().mockResolvedValue({ completed: 3 }),
      getJobs: vi.fn().mockResolvedValue([
        entry('a', { orderId: 'order-1' }),
        entry('b', { orderId: 'order-1' }),
        entry('c', {})
      ])
    };
    Object.setPrototypeOf(deadLetter, Queue.prototype);
    app.decorate('queues', { deadLetter } as never);
    await registerQueuesRoutes(app);

    const response = await app.inject({ method: 'GET', url: '/api/v1/ops/queues/dlq/entries' });

    expect(response.statusCode).toBe(200);
    const { items } = response.json() as { items: { orderNumber: string | null }[] };
    expect(items.map((item) => item.orderNumber)).toEqual(['ORD-1001', 'ORD-1001', null]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({ where: { id: { in: ['order-1'] } } });
    await app.close();
  });
});

