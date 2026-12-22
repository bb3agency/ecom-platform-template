import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { FastifyAdapter } from '@bull-board/fastify';
import { Queue } from 'bullmq';
import { FastifyInstance, FastifyRequest } from 'fastify';
import { opsAuthGuard } from '@common/guards/ops-auth.guard';
import { opsPermissionGuard } from '@common/guards/ops-permissions.guard';
import { routeRateLimitProfiles } from '@common/rate-limit/rate-limit-policies';
import { OpsService } from '@modules/ops/ops.service';
import { opsQueuesUiSchema, opsQueuesDlqSummarySchema } from './queues.schemas';

/**
 * HTTP methods Bull Board uses purely to read state (board data, UI assets).
 * Everything else its router exposes mutates a queue or a job:
 * `PUT /api/queues/pause`, `PUT /api/queues/resume`, per-job
 * `PUT .../retry|promote`, `PUT .../clean/:status`, `POST .../add` and
 * `DELETE .../:jobId`.
 */
const QUEUE_READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Returns true when the request can change queue or job state.
 *
 * **Why method-based and not path-based:** Bull Board registers its own routes
 * inside `serverAdapter.registerPlugin()`, so individual mutating routes cannot
 * be annotated with a stronger guard. Matching on the *path* would have to
 * survive trailing slashes, `%2F`/`%2E` and other percent-encoding, duplicate
 * slashes, dot segments and case differences — every one of those is a
 * potential bypass. The HTTP method is parsed by Fastify/Node from the request
 * line itself, is always upper-cased, and cannot be smuggled through the URL,
 * so it is not normalisation-sensitive. We therefore treat the *verb* as the
 * authority and fail closed: anything that is not an explicitly read-only verb
 * is treated as a mutation and needs `ops:write`.
 */
function isQueueMutationRequest(request: FastifyRequest): boolean {
  return !QUEUE_READ_ONLY_METHODS.has(request.method.toUpperCase());
}

export async function registerQueuesRoutes(fastify: FastifyInstance): Promise<void> {
  const serverAdapter = new FastifyAdapter();
  serverAdapter.setBasePath('/api/v1/ops/queues');

  const registryQueues = Object.values(fastify.queues).map((queue) => new BullMQAdapter(queue));

  createBullBoard({
    queues: registryQueues as never,
    serverAdapter
  });

  await fastify.register(async (secured) => {
    secured.addHook('onRoute', (routeOptions) => {
      if (
        routeOptions.method === 'GET' &&
        typeof routeOptions.url === 'string' &&
        routeOptions.url === '/api/v1/ops/queues'
      ) {
        routeOptions.schema = opsQueuesUiSchema;
      }
    });

    secured.addHook('onRequest', async (request, reply) => {
      await opsAuthGuard(request, reply);
      // Read access is the floor for the whole queues surface...
      await opsPermissionGuard('ops:read')(request, reply);
      // ...and anything that can pause/resume/retry/promote/clean/delete needs
      // the stronger grant on top. Pausing the registered queues is a silent
      // platform-wide background outage, so it is a write action.
      if (isQueueMutationRequest(request)) {
        await opsPermissionGuard('ops:write')(request, reply);
      }
    });

    // Audit trail for queue mutations. Runs after the guards above (Fastify
    // executes onRequest hooks in registration order), so only an authorised
    // `ops:write` operator ever reaches it, and the row is attributable.
    secured.addHook('onRequest', async (request) => {
      if (!isQueueMutationRequest(request)) {
        return;
      }
      const opsUserId = request.opsUser?.id;
      if (!opsUserId) {
        return;
      }
      try {
        await new OpsService(request.server).recordQueueMutationAudit({
          opsUserId,
          actionStatus: 'EXECUTED',
          requestId: `ops-queue-mutation:${request.id}`,
          requestIp: request.ip,
          requestPath: request.url,
          method: request.method,
          summary: {
            surface: 'bull-board',
            method: request.method,
            path: request.url
          }
        });
      } catch (error) {
        // An audit failure must not silently let an unlogged mutation through.
        request.log.error({ err: error }, 'ops queue mutation audit append failed');
        throw error;
      }
    });

    secured.get('/api/v1/ops/queues/dlq/summary', {
      schema: opsQueuesDlqSummarySchema,
      config: {
        rateLimit: routeRateLimitProfiles.opsRead
      },
      handler: async () => {
        const dlq: Queue | undefined = fastify.queues.deadLetter;
        if (!dlq) {
          return { total: 0, bySourceQueue: {} };
        }

        const waiting = await dlq.getWaiting(0, 500);
        const completed = await dlq.getCompleted(0, 500);
        const allJobs = [...waiting, ...completed];

        const bySourceQueue: Record<string, number> = {};
        for (const job of allJobs) {
          const source = (job.data as { sourceQueue?: string })?.sourceQueue ?? 'unknown';
          bySourceQueue[source] = (bySourceQueue[source] ?? 0) + 1;
        }

        return { total: allJobs.length, bySourceQueue };
      }
    });

    await secured.register(serverAdapter.registerPlugin(), {
      prefix: '/api/v1/ops/queues'
    } as never);
  });
}
