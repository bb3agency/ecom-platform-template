import crypto from 'node:crypto';
import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { FastifyAdapter } from '@bull-board/fastify';
import { Queue } from 'bullmq';
import { FastifyInstance, FastifyRequest } from 'fastify';
import { opsAuthGuard } from '@common/guards/ops-auth.guard';
import { opsPermissionGuard } from '@common/guards/ops-permissions.guard';
import { routeRateLimitProfiles } from '@common/rate-limit/rate-limit-policies';
import { OpsService } from '@modules/ops/ops.service';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { summarizeDeadLetters, type DeadLetterQueueLike } from '@common/queues/dead-letter';
import { DeadLetterReplayService } from './dead-letter-replay.service';
import { HIDDEN, hideOneTimeSecrets } from './hide-one-time-secrets';
import {
  opsQueuesDlqEntriesSchema,
  opsQueuesDlqReplaySchema,
  opsQueuesDlqSummarySchema,
  opsQueuesUiSchema
} from './queues.schemas';

const DLQ_REPLAY_ROUTE = '/api/v1/ops/queues/dlq/entries/:id/replay';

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
      // Audited by its own handler, with the job it replays. `routeOptions.url` is the
      // matched route pattern, not the raw URL, so it cannot be spoofed.
      if (request.routeOptions.url === DLQ_REPLAY_ROUTE) {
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
          requestId: `ops-queue-mutation:${crypto.randomUUID()}`,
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

    // Covers everything these routes answer with, the board's own included: job data, return
    // values, logs and errors. The stored jobs are not changed.
    secured.addHook('preSerialization', async (_request, _reply, payload) => hideOneTimeSecrets(payload));

    // The board can send a job's data back to be saved or copied. What it shows is not the real data.
    secured.addHook('preHandler', async (request) => {
      if (isQueueMutationRequest(request) && JSON.stringify(request.body ?? null).includes(HIDDEN)) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          `This job contains a code or link that is hidden here. Replace ${HIDDEN} before saving.`,
          400
        );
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

        return summarizeDeadLetters(dlq as unknown as DeadLetterQueueLike);
      }
    });

    const deadLetterReplay = new DeadLetterReplayService(
      fastify.queues as unknown as Readonly<Record<string, Queue | undefined>>,
      async (orderIds) => {
        const orders = await fastify.prisma.order.findMany({
          where: { id: { in: orderIds } },
          select: { id: true, orderNumber: true }
        });
        return new Map(orders.map((order) => [order.id, order.orderNumber]));
      }
    );

    secured.get<{ Querystring: { page?: number; limit?: number } }>('/api/v1/ops/queues/dlq/entries', {
      preHandler: [opsAuthGuard, opsPermissionGuard('ops:read')],
      schema: opsQueuesDlqEntriesSchema,
      config: {
        rateLimit: routeRateLimitProfiles.opsRead
      },
      handler: async (request) => {
        const page = request.query.page ?? 1;
        const limit = request.query.limit ?? 20;
        const { items, total } = await deadLetterReplay.list({ page, limit });
        return { items, page, limit, total };
      }
    });

    secured.post<{ Params: { id: string } }>('/api/v1/ops/queues/dlq/entries/:id/replay', {
      preHandler: [opsAuthGuard, opsPermissionGuard('ops:write')],
      schema: opsQueuesDlqReplaySchema,
      config: {
        rateLimit: routeRateLimitProfiles.opsRead
      },
      handler: async (request) => {
        const opsUserId = request.opsUser?.id;
        if (!opsUserId) {
          throw new AppError(ERROR_CODES.UNAUTHORISED, 'Ops session required', 401);
        }
        const replayed = await deadLetterReplay.replay(request.params.id, async (entry) => {
          await new OpsService(request.server).recordQueueMutationAudit({
            opsUserId,
            actionStatus: 'EXECUTED',
            requestId: `ops-dlq-replay:${crypto.randomUUID()}`,
            requestIp: request.ip,
            requestPath: request.url,
            method: request.method,
            summary: {
              surface: 'dead-letter-replay',
              entryId: request.params.id,
              sourceQueue: entry.sourceQueue,
              jobName: entry.jobName,
              jobId: entry.jobId,
              failedAt: entry.failedAt
            }
          });
        });
        return {
          replayed: true,
          sourceQueue: replayed.sourceQueue,
          jobName: replayed.jobName,
          jobId: replayed.jobId
        };
      }
    });

    await secured.register(serverAdapter.registerPlugin(), {
      prefix: '/api/v1/ops/queues'
    } as never);
  });
}
