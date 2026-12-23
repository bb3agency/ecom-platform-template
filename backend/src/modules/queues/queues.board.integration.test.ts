import crypto from 'node:crypto';
import { Queue } from 'bullmq';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OpsService } from '@modules/ops/ops.service';

vi.mock('@common/guards/ops-auth.guard', () => ({
  opsAuthGuard: vi.fn(async (request: { opsUser?: unknown }) => {
    request.opsUser = { id: 'ops-1', email: 'ops@example.com', permissions: ['OPS_READ', 'OPS_WRITE'] };
  })
}));

import { registerQueuesRoutes } from './queues.routes';

const redisUrl = process.env.REDIS_URL;

/** Uses one queue of its own and removes it again. */
describe.skipIf(!redisUrl)('queue screen with a real queue', () => {
  const name = `board-test-${crypto.randomUUID()}`;
  const board = '/api/v1/ops/queues/api/queues';
  const link = 'https://shop.example/ops/setup?token=link-secret';
  const data = { to: 'op@example.com', template: 'OpsActionOtp', data: { code: '482913', links: [{ setupUrl: link }] } };
  let queue: Queue;
  let app: FastifyInstance;

  beforeAll(async () => {
    vi.spyOn(OpsService.prototype, 'recordQueueMutationAudit').mockResolvedValue(undefined as never);
    const { hostname, port, pathname, password } = new URL(redisUrl!);
    queue = new Queue(name, {
      connection: {
        host: hostname,
        port: Number(port || 6379),
        db: Number(pathname.slice(1) || 0),
        ...(password ? { password } : {})
      }
    });
    await queue.add('send-email', data, { jobId: 'job-1' });
    await queue.addJobLog('job-1', 'sending code 482913');
    app = Fastify();
    app.decorate('queues', { notifications: queue } as never);
    await registerQueuesRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await queue?.obliterate({ force: true });
    await queue?.close();
  });

  it.each([
    ['the list', `${board}?activeQueue=${name}&status=latest&page=1&jobsPerPage=10`, 'op@example.com'],
    ['one job', `${board}/${name}/job-1`, 'op@example.com'],
    ['its log', `${board}/${name}/job-1/logs`, 'sending code']
  ])('shows no code or one-time link in %s, but the rest', async (_label, url, visible) => {
    const { statusCode, body } = await app.inject({ url });
    expect(statusCode).toBe(200);
    expect(body).toContain(visible);
    expect(body).not.toContain('482913');
    expect(body).not.toContain('link-secret');
  });

  it('leaves the stored job as it is', async () => {
    expect((await queue.getJob('job-1'))?.data).toEqual(data);
  });

  it('refuses to save the shown data over the real data', async () => {
    const shown = (await app.inject({ url: `${board}/${name}/job-1` })).json() as { job: { data: unknown } };
    const update = await app.inject({
      method: 'PATCH',
      url: `${board}/${name}/job-1/update-data`,
      payload: { jobData: shown.job.data }
    });
    expect(update.statusCode).toBe(400);
    const add = await app.inject({
      method: 'POST',
      url: `${board}/${name}/add`,
      payload: { name: 'send-email', data: shown.job.data, options: {} }
    });
    expect(add.statusCode).toBe(400);
    expect((await queue.getJob('job-1'))?.data).toEqual(data);
    expect(await queue.getWaitingCount()).toBe(1);
  });
});
