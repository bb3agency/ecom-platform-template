import Fastify, { FastifyInstance } from 'fastify';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { Queue } from 'bullmq';
import { OpsPermissionValue } from '@common/auth/ops-permissions';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { OpsService } from '@modules/ops/ops.service';

/**
 * Only the *authentication* step is stubbed (it needs Redis + Prisma); the real
 * `opsPermissionGuard` runs, so these tests exercise the actual authorisation
 * decision for Bull Board's mutating routes.
 */
const sessionPermissions: { current: OpsPermissionValue[] } = { current: ['OPS_READ'] };

vi.mock('@common/guards/ops-auth.guard', () => ({
  opsAuthGuard: vi.fn(async (request: { opsUser?: unknown }) => {
    request.opsUser = {
      id: 'ops-1',
      email: 'ops@example.com',
      name: 'Ops One',
      permissions: sessionPermissions.current
    };
  })
}));

import { DeadLetterReplayService } from './dead-letter-replay.service';
import { registerQueuesRoutes } from './queues.routes';

function buildQueue() {
  const queue = {
    name: 'orderProcessing',
    add: vi.fn(),
    close: vi.fn(),
    pause: vi.fn().mockResolvedValue(undefined),
    resume: vi.fn().mockResolvedValue(undefined),
    getJobCounts: vi.fn().mockResolvedValue({}),
    isPaused: vi.fn().mockResolvedValue(false),
    getActiveCount: vi.fn().mockResolvedValue(0),
    getWaitingCount: vi.fn().mockResolvedValue(0),
    getCompletedCount: vi.fn().mockResolvedValue(0),
    getFailedCount: vi.fn().mockResolvedValue(0),
    getDelayedCount: vi.fn().mockResolvedValue(0),
    getJobs: vi.fn().mockResolvedValue([])
  };
  Object.setPrototypeOf(queue, Queue.prototype);
  return queue;
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate('redis', { get: vi.fn().mockResolvedValue(null) } as never);
  // Routes with a response schema only serialise the API's own error envelope.
  await registerGlobalErrorHandler(app);
  const queue = buildQueue();
  app.decorate('queues', { orderProcessing: queue, deadLetter: queue } as never);
  await registerQueuesRoutes(app);
  await app.ready();
  return app;
}

type AuditInput = Parameters<OpsService['recordQueueMutationAudit']>[0];

describe('ops queues surface — Bull Board authorisation', () => {
  let auditSpy: ReturnType<typeof vi.fn<(input: AuditInput) => Promise<void>>>;

  beforeEach(() => {
    sessionPermissions.current = ['OPS_READ'];
    auditSpy = vi.fn<(input: AuditInput) => Promise<void>>(async () => undefined);
    vi.spyOn(OpsService.prototype, 'recordQueueMutationAudit').mockImplementation(auditSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses a queue pause for an ops:read-only session', async () => {
    const app = await buildApp();

    const response = await app.inject({
      method: 'PUT',
      url: '/api/v1/ops/queues/api/queues/pause'
    });

    expect(response.statusCode).toBe(403);
    expect(auditSpy).not.toHaveBeenCalled();

    await app.close();
  });

  it.each([
    ['PUT', '/api/v1/ops/queues/api/queues/resume'],
    ['PUT', '/api/v1/ops/queues/api/queues/orderProcessing/pause'],
    ['PUT', '/api/v1/ops/queues/api/queues/orderProcessing/clean/completed'],
    ['PUT', '/api/v1/ops/queues/api/queues/orderProcessing/obliterate'],
    ['POST', '/api/v1/ops/queues/api/queues/orderProcessing/add'],
    ['PATCH', '/api/v1/ops/queues/api/queues/orderProcessing/job-1/update-data']
  ])('refuses %s %s for an ops:read-only session', async (method, url) => {
    const app = await buildApp();

    const response = await app.inject({ method: method as 'PUT', url });

    expect(response.statusCode).toBe(403);
    expect(auditSpy).not.toHaveBeenCalled();

    await app.close();
  });

  it('replays a dead-lettered job for ops:write only, with one audit row that names the job', async () => {
    const replaySpy = vi
      .spyOn(DeadLetterReplayService.prototype, 'replay')
      .mockImplementation(async (_id, audit) => {
        const entry = { sourceQueue: 'shipping', jobName: 'create-shipment', jobId: 'ship-1', errorMessage: 'x', failedAt: 'y' };
        await audit(entry);
        return entry;
      });
    const app = await buildApp();
    const request = { method: 'POST' as const, url: '/api/v1/ops/queues/dlq/entries/7/replay' };

    expect((await app.inject(request)).statusCode).toBe(403);
    expect(replaySpy).not.toHaveBeenCalled();

    sessionPermissions.current = ['OPS_READ', 'OPS_WRITE'];
    const response = await app.inject(request);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ replayed: true, sourceQueue: 'shipping', jobName: 'create-shipment', jobId: 'ship-1' });
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]?.[0]).toMatchObject({
      opsUserId: 'ops-1',
      summary: { entryId: '7', jobId: 'ship-1', sourceQueue: 'shipping' }
    });

    await app.close();
  });

  it('still allows read-only board views for an ops:read-only session', async () => {
    const app = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/ops/queues/dlq/summary'
    });

    expect(response.statusCode).toBe(200);
    expect(auditSpy).not.toHaveBeenCalled();

    await app.close();
  });

  it('allows a queue pause for ops:write and writes an attributable audit row', async () => {
    sessionPermissions.current = ['OPS_READ', 'OPS_WRITE'];
    const app = await buildApp();

    const response = await app.inject({
      method: 'PUT',
      url: '/api/v1/ops/queues/api/queues/pause'
    });

    expect(response.statusCode).toBeLessThan(400);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const auditedCall = auditSpy.mock.calls[0]?.[0];
    expect(auditedCall).toBeDefined();
    if (!auditedCall) return;
    expect(auditedCall.opsUserId).toBe('ops-1');
    expect(auditedCall.method).toBe('PUT');
    expect(auditedCall.requestPath).toBe('/api/v1/ops/queues/api/queues/pause');
    expect(auditedCall.actionStatus).toBe('EXECUTED');

    await app.close();
  });

  it('gives every mutation its own audit id, also after a restart starts counting requests again', async () => {
    sessionPermissions.current = ['OPS_READ', 'OPS_WRITE'];
    for (let start = 0; start < 2; start += 1) {
      const app = await buildApp();
      await app.inject({ method: 'PUT', url: '/api/v1/ops/queues/api/queues/orderProcessing/pause' });
      await app.close();
    }
    const ids = auditSpy.mock.calls.map(([input]) => input.requestId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('fails the mutation closed when the audit append throws', async () => {
    sessionPermissions.current = ['OPS_READ', 'OPS_WRITE'];
    auditSpy.mockRejectedValue(new Error('audit chain locked'));
    const app = await buildApp();

    const response = await app.inject({
      method: 'PUT',
      url: '/api/v1/ops/queues/api/queues/pause'
    });

    expect(response.statusCode).toBeGreaterThanOrEqual(500);

    await app.close();
  });
});
