import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@common/errors/app-error';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import * as alerts from '@modules/notifications/notification-failure-alert';
import { idempotencyOnSend, idempotencyPreHandler } from './idempotency';

const databaseUrl = process.env.DATABASE_URL;

/** Two requests with one key: only Postgres decides which of them may run. */
describe.skipIf(!databaseUrl)('one Idempotency-Key used at the same moment, against Postgres', () => {
  const unique = `idem-test-${crypto.randomUUID()}`;
  let prisma: PrismaClient;
  let server: FastifyInstance;
  let key = '';
  /** What a request waits for after it looked for the record, one entry per look. */
  let afterLookup: Array<() => Promise<unknown>> = [];
  /** One entry per run of the handler: what it does before it answers. */
  let work: Array<() => Promise<unknown>> = [];
  let runs = 0;

  const signal = () => {
    let fire = (): void => undefined;
    const fired = new Promise<void>((resolve) => {
      fire = resolve;
    });
    return { fire, fired };
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    server = Fastify();
    await registerGlobalErrorHandler(server);
    server.decorate(
      'prisma',
      prisma.$extends({
        query: {
          idempotencyRecord: {
            findUnique: async ({ args, query }) => {
              const record = await query(args);
              await afterLookup.shift()?.();
              return record;
            }
          }
        }
      }) as unknown as PrismaClient
    );
    server.post(`/${unique}`, { preHandler: [idempotencyPreHandler], onSend: [idempotencyOnSend] }, async () => {
      runs += 1;
      const run = runs;
      await work.shift()?.();
      return { run };
    });
    await server.ready();
  });

  beforeEach(() => {
    key = `${unique}-${crypto.randomUUID()}`;
    afterLookup = [];
    work = [];
    runs = 0;
  });

  afterAll(async () => {
    await server.close();
    await prisma.idempotencyRecord.deleteMany({ where: { idempotencyKey: { startsWith: unique } } });
    await prisma.$disconnect();
  });

  const send = async (payload: Record<string, unknown> = { amount: 1 }) =>
    server.inject({ method: 'POST', url: `/${unique}`, headers: { 'idempotency-key': key }, payload });

  /** The next `count` looks: `looked` fires with the last one, and all of them wait for `until`. */
  const holdLooks = (count: number, until?: Promise<void>) => {
    const looked = signal();
    let looking = 0;
    afterLookup = Array.from({ length: count }, () => async () => {
      looking += 1;
      if (looking === count) looked.fire();
      await (until ?? looked.fired);
    });
    return looked.fired;
  };

  /** The handler stays busy until the other request has its answer (or runs as well). */
  async function together(first: Record<string, unknown>, second: Record<string, unknown>) {
    const done = signal();
    work = [() => done.fired, async () => done.fire()];
    void holdLooks(2);
    const requests = [send(first), send(second)];
    const refused = await Promise.race(requests);
    done.fire();
    const answers = await Promise.all(requests);
    return { refused, codes: answers.map(({ statusCode }) => statusCode).sort() };
  }

  it('runs the request once and refuses the other one', async () => {
    const { refused, codes } = await together({ amount: 1 }, { amount: 1 });

    expect(runs).toBe(1);
    expect(codes).toEqual([200, 409]);
    expect(refused.json()).toMatchObject({ error: { code: 'CONFLICT', details: { hintKey: 'request_in_progress' } } });
    const again = await send();
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual({ run: 1 });
    expect(runs).toBe(1);
  });

  it('refuses the other one for good when it asks for something else', async () => {
    const { refused, codes } = await together({ amount: 1 }, { amount: 2 });

    expect(runs).toBe(1);
    expect(codes).toEqual([200, 409]);
    expect(refused.json()).toMatchObject({ error: { code: 'CONFLICT', message: 'Idempotency-Key payload mismatch' } });
  });

  it('runs a failed request once more when it is repeated twice', async () => {
    work = [async () => Promise.reject(new Error('went wrong'))];
    expect((await send()).statusCode).toBe(500);

    const { refused, codes } = await together({ amount: 1 }, { amount: 1 });

    expect(runs).toBe(2);
    expect(codes).toEqual([200, 409]);
    expect(refused.json()).toMatchObject({ error: { code: 'CONFLICT', details: { hintKey: 'request_in_progress' } } });
  });

  it('saves an answer that repeats characters the database cannot hold, and replays it', async () => {
    work = [async () => Promise.reject(new AppError('VALIDATION_ERROR', 'Unknown id: a\u0000b\ud800', 400))];
    const answer = await send();
    expect(answer.statusCode).toBe(400);
    expect(answer.json().error.message).toContain('Unknown id: a\u0000b');

    const again = await send();
    expect(again.statusCode).toBe(400);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json().error.message).toBe('Unknown id: a\ufffdb\ufffd');
    expect(runs).toBe(1);
  });

  it.each([
    ['an answer', async () => undefined, 200],
    ['a refusal', async () => Promise.reject(new AppError('VALIDATION_ERROR', 'Not allowed', 400)), 400]
  ])('sends %s as it is when its record cannot be saved, and reports that', async (_label, run, statusCode) => {
    const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    // The record is gone, so the update is refused by the database.
    work = [
      async () => {
        await prisma.idempotencyRecord.deleteMany({ where: { idempotencyKey: key } });
        return run();
      }
    ];
    const answer = await send();
    expect(answer.statusCode).toBe(statusCode);
    expect(answer.body).not.toMatch(/prisma|record/i);
    expect(alert).toHaveBeenCalledTimes(1);
    alert.mockRestore();
  });

  describe('when the first request ended between the look and the claim of the others', () => {
    /** `count` requests look and wait; a further one runs from start to end; then they go on. */
    async function overtaken(count: number, first: () => Promise<unknown>) {
      const ended = signal();
      const looked = holdLooks(count, ended.fired);
      const others = Array.from({ length: count }, () => send());
      await looked;
      work = [first];
      const { statusCode } = await send();
      return { statusCode, goOn: ended.fire, others };
    }

    it('answers from its record when it succeeded', async () => {
      const { statusCode, goOn, others } = await overtaken(1, async () => undefined);
      expect(statusCode).toBe(200);
      goOn();

      const answer = await others[0]!;
      expect(answer.headers['idempotent-replayed']).toBe('true');
      expect(answer.json()).toEqual({ run: 1 });
      expect(runs).toBe(1);
    });

    it('runs one of them when it failed', async () => {
      const { statusCode, goOn, others } = await overtaken(2, async () => Promise.reject(new Error('went wrong')));
      expect(statusCode).toBe(500);
      const done = signal();
      work = [() => done.fired, async () => done.fire()];
      goOn();
      await Promise.race(others);
      done.fire();

      expect((await Promise.all(others)).map((answer) => answer.statusCode).sort()).toEqual([200, 409]);
      expect(runs).toBe(2);
    });
  });
});
