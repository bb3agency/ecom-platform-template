import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpsService } from './ops.service';
import { fakeCounterMulti } from '@common/redis/window-counter.fake';

const EMAIL = 'ops@example.com';
const caller = { requestIp: '10.0.0.1', requestPath: '/api/v1/ops/auth/login/verify-otp', method: 'POST' };

/** OpsService on an in-memory Redis, with one active operator. */
function createHarness() {
  const store = new Map<string, string>();
  const codes: string[] = [];
  const fastify = {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    prisma: {
      opsUser: {
        findUnique: vi.fn(async ({ where }: { where: { email?: string } }) =>
          where.email === EMAIL ? { id: 'ops_1', email: EMAIL, name: 'Ops', isActive: true, ipAllowlist: [] } : null
        )
      }
    },
    redis: {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, ...options: unknown[]) => {
        if (options.includes('NX') && store.has(key)) return null;
        store.set(key, value);
        return 'OK';
      }),
      del: vi.fn(async (...keys: string[]) => keys.filter((key) => store.delete(key)).length),
      multi() {
        return fakeCounterMulti(this);
      },
      incr: vi.fn(async (key: string) => {
        const next = Number(store.get(key) ?? '0') + 1;
        store.set(key, String(next));
        return next;
      }),
      expire: vi.fn(async () => 1),
      ttl: vi.fn(async () => 1800),
      eval: vi.fn(async (_script: string, _count: number, key: string) => (store.delete(key) ? 100_000 : 0))
    },
    queues: {
      notifications: {
        add: vi.fn(async (_job: string, payload: { data: { code: string } }) => {
          codes.push(payload.data.code);
        })
      }
    }
  } as unknown as FastifyInstance;
  const service = new OpsService(fastify);
  const internals = service as unknown as Record<string, unknown>;
  internals.appendAuditLog = vi.fn(async () => undefined);
  internals.resolveAuditActorOpsUserId = vi.fn(async () => 'ops_1');
  internals.createBrowserSession = vi.fn(async () => ({ opsUserId: 'ops_1' }));
  return {
    codes,
    failNextSend: () => vi.mocked(fastify.queues.notifications!.add).mockRejectedValueOnce(new Error('queue down')),
    request: (email = EMAIL) => service.requestLoginOtp({ email, requestIp: '10.0.0.1' }),
    verify: (otp: string) => service.verifyLoginOtp({ email: EMAIL, otp, ...caller }),
    wrong: () => (codes[codes.length - 1] === '111111' ? '222222' : '111111'),
    lastCode: () => codes[codes.length - 1] ?? ''
  };
}

describe('ops sign-in codes', () => {
  beforeEach(() => {
    vi.stubEnv('AUTH_DEV_BYPASS', 'false');
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sends one code when several are asked for at the same moment, and another one after a failed send', async () => {
    const h = createHarness();
    await Promise.all([h.request(), h.request(), h.request()]);
    expect(h.codes).toHaveLength(1);
    await expect(h.verify(h.lastCode())).resolves.toMatchObject({ opsUserId: 'ops_1' });

    h.failNextSend();
    await expect(h.request()).rejects.toThrow('queue down');
    await h.request();
    expect(h.codes).toHaveLength(2);
  });

  it('counts wrong codes across new codes and stops sending after 15 in an hour', async () => {
    const h = createHarness();
    for (let round = 0; round < 3; round += 1) {
      await h.request();
      for (let guess = 0; guess < 5; guess += 1) {
        await expect(h.verify(h.wrong())).rejects.toMatchObject({ statusCode: 401 });
      }
    }

    await expect(h.request()).rejects.toMatchObject({
      code: 'RATE_LIMIT_EXCEEDED',
      statusCode: 429,
      details: expect.objectContaining({ retryAfterSeconds: 1800 })
    });
    expect(h.codes).toHaveLength(3);
  });

  it('starts counting again after a successful sign-in', async () => {
    const h = createHarness();
    for (let round = 0; round < 5; round += 1) {
      await h.request();
      for (let guess = 0; guess < 4; guess += 1) await expect(h.verify(h.wrong())).rejects.toThrow();
      await expect(h.verify(h.lastCode())).resolves.toMatchObject({ opsUserId: 'ops_1' });
    }
    expect(h.codes).toHaveLength(5);
  });

  it('keeps a code sent in the last minute, and answers a repeat request like any other', async () => {
    const h = createHarness();
    await h.request();
    const repeat = await h.request();
    const unknown = await h.request('nobody@example.com');

    expect(h.codes).toHaveLength(1);
    expect(repeat.message).toBe(unknown.message);
    await expect(h.verify(h.codes[0] ?? '')).resolves.toMatchObject({ opsUserId: 'ops_1' });
  });
});
