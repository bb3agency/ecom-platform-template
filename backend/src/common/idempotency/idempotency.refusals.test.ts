import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { standardErrorResponseSchema } from '@common/errors/error-response.schema';
import { idempotencyOnSend, idempotencyPreHandler } from './idempotency';

type Row = { id: string; idempotencyKey: string; status: string; [field: string]: unknown };

/** A working idempotency table in memory, with the unique key and the compare-and-set of the real one. */
function idempotencyTable() {
  const rows: Row[] = [];
  return {
    rows,
    findUnique: async ({ where }: { where: { scopeKey_route_method_idempotencyKey: { idempotencyKey: string } } }) =>
      rows.find((row) => row.idempotencyKey === where.scopeKey_route_method_idempotencyKey.idempotencyKey) ?? null,
    create: async ({ data }: { data: Omit<Row, 'id'> & { idempotencyKey: string; status: string } }) => {
      const row: Row = { ...data, id: `idem_${rows.length + 1}`, updatedAt: new Date() };
      rows.push(row);
      return { id: row.id };
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
      Object.assign(rows.find((row) => row.id === where.id) ?? {}, data, { updatedAt: new Date() });
    },
    updateMany: async ({
      where,
      data
    }: {
      where: { id: string; status: string; updatedAt?: { lte: Date } };
      data: Partial<Row>;
    }) => {
      const row = rows.find(
        (candidate) =>
          candidate.id === where.id &&
          candidate.status === where.status &&
          (!where.updatedAt || (candidate.updatedAt as Date) <= where.updatedAt.lte)
      );
      if (!row) return { count: 0 };
      Object.assign(row, data, { updatedAt: new Date() });
      return { count: 1 };
    }
  };
}

describe('what a repeated Idempotency-Key gets back', () => {
  let server: FastifyInstance;
  afterEach(() => server.close());

  async function start(handler: (call: number) => Promise<unknown>, url = '/action') {
    let calls = 0;
    const table = idempotencyTable();
    server = Fastify();
    await registerGlobalErrorHandler(server);
    server.decorate('prisma', { idempotencyRecord: table } as never);
    server.addHook('onSend', async (request, reply, payload) => {
      await idempotencyOnSend(request, reply, payload);
      return payload;
    });
    server.post(
      url,
      { preHandler: idempotencyPreHandler, schema: { response: { 409: standardErrorResponseSchema } } },
      () => handler((calls += 1))
    );
    await server.ready();
    const send = (key = 'k1', payload: object = { a: 1 }) =>
      server.inject({ method: 'POST', url, headers: { 'idempotency-key': key }, payload });
    return { send, table, calls: () => calls };
  }

  it('runs the action again after a "try again" refusal instead of replaying the refusal', async () => {
    const { send } = await start(async (call) => {
      if (call === 1) throw new AppError(ERROR_CODES.CONFLICT, 'Another refund is not finished yet, try again', 409);
      return { ok: true };
    });

    const refused = await send();
    expect(refused.statusCode).toBe(409);
    const retried = await send();
    expect(retried.statusCode).toBe(200);
    expect(retried.headers['idempotent-replayed']).toBeUndefined();
    // The success is final: a third try replays it and does not act twice.
    const third = await send();
    expect(third.json()).toEqual({ ok: true });
    expect(third.headers['idempotent-replayed']).toBe('true');
  });

  it('runs the action again after a 429 raised by the action', async () => {
    const { send } = await start(async (call) => {
      if (call === 1) throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Try again shortly', 429);
      return { ok: true };
    });
    expect((await send()).statusCode).toBe(429);
    expect((await send()).statusCode).toBe(200);
  });

  it('still replays every other refusal', async () => {
    const { send, calls } = await start(async () => {
      throw new AppError(ERROR_CODES.PRICE_CHANGED, 'Prices changed', 409, { items: [] });
    });
    const first = await send();
    const second = await send();
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(calls()).toBe(1);
  });

  it('marks "still processing" apart from a refusal, through the response schema', async () => {
    let finish: (value: unknown) => void = () => undefined;
    const running = new Promise((resolve) => (finish = resolve));
    const { send, calls, table } = await start(async () => running);

    const first = send();
    await expect.poll(() => table.rows[0]?.status).toBe('PROCESSING');
    const second = await send();
    expect(second.statusCode).toBe(409);
    // Code and status stay: a storefront released before the marker keeps its key on any CONFLICT.
    expect(second.json().error).toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
      details: { hintKey: 'request_in_progress', retryable: true, retryAfterSeconds: 2 }
    });

    finish({ ok: true });
    await first;
    expect((await send()).json()).toEqual({ ok: true });
    expect(calls()).toBe(1);
  });

  it('marks a refusal and a reused key with another payload as final', async () => {
    const { send } = await start(async () => {
      throw new AppError(ERROR_CODES.CONFLICT, 'Order changed, reload it', 409);
    });
    expect((await send()).json().error.details.hintKey).toBe('state_conflict');
    expect((await send('k1', { a: 2 })).json().error.details.hintKey).toBe('state_conflict');
  });

  describe('a record left at "processing" by a request that never finished', () => {
    /** The first try dies with the process: its row stays PROCESSING and nothing answers. */
    const abandon = async (url: string, ageMinutes: number) => {
      const ctx = await start(async () => ({ ok: true }), url);
      await ctx.send();
      Object.assign(ctx.table.rows[0]!, {
        status: 'PROCESSING',
        responsePayload: null,
        updatedAt: new Date(Date.now() - ageMinutes * 60_000)
      });
      return ctx;
    };

    it.each(['/api/v1/payments/confirm-prepaid', '/api/v1/payments/prepare-checkout'])(
      '%s runs again with the same key once the record is old, for one caller only',
      async (url) => {
        const { send, calls, table } = await abandon(url, 6);
        const taken = await Promise.all([send(), send()]);
        expect(taken.map((response) => response.statusCode)).toContain(200);
        expect(calls()).toBe(2);
        expect(table.rows[0]?.status).toBe('COMPLETED');
      }
    );

    it('a recent record still means "in progress"', async () => {
      const { send, calls } = await abandon('/api/v1/payments/confirm-prepaid', 2);
      expect((await send()).statusCode).toBe(409);
      expect(calls()).toBe(1);
    });

    it.each(['/api/v1/orders', '/api/v1/admin/orders/:id/refund/retry'])(
      '%s is never run again on its own, however old the record is',
      async (url) => {
        const { send, calls } = await abandon(url, 600);
        expect((await send()).statusCode).toBe(409);
        expect(calls()).toBe(1);
      }
    );
  });
});
