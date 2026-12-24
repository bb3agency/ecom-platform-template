import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpsService } from './ops.service';

/** The code is taken by a Redis script, which only Redis itself can run. Uses its own keys. */
const redisUrl = process.env.REDIS_URL;

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

describe.skipIf(!redisUrl)('ops sign-in codes against Redis', () => {
  const email = `ops-login-${crypto.randomUUID()}@example.com`;
  const keys = ['login-otp', 'login-otp-attempts', 'login-otp-fails'].map((name) => `ops:${name}:${sha256(email)}`);
  let redis: Redis;
  let service: OpsService;

  beforeAll(() => {
    redis = new Redis(redisUrl!);
    service = new OpsService({
      redis,
      prisma: {},
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    } as unknown as FastifyInstance);
    const internals = service as unknown as Record<string, unknown>;
    internals.resolveAuditActorOpsUserId = async () => 'ops-1';
    internals.appendAuditLog = async () => undefined;
    internals.createBrowserSession = async () => ({ sessionToken: 'session' });
  });

  beforeEach(async () => {
    await redis.del(...keys);
    await redis.set(keys[0]!, `ops-1||${sha256('123456')}`, 'EX', 60);
  });

  afterAll(async () => {
    await redis.del(...keys);
    redis.disconnect();
  });

  const verify = (otp: string) =>
    service.verifyLoginOtp({ email, otp, requestIp: '127.0.0.1', requestPath: '/x', method: 'POST' });

  it('counts simultaneous attempts', async () => {
    const wrong = Array.from({ length: 5 }, () => verify('000000').catch(() => undefined));
    await expect(verify('123456')).rejects.toMatchObject({ statusCode: 401 });
    await Promise.all(wrong);
  });

  it('accepts the right code after four wrong ones, once', async () => {
    for (let i = 0; i < 4; i += 1) await expect(verify('000000')).rejects.toMatchObject({ statusCode: 401 });
    await expect(verify('123456')).resolves.toEqual({ sessionToken: 'session' });
    await expect(verify('123456')).rejects.toMatchObject({ statusCode: 401 });
    expect(await redis.exists(...keys)).toBe(0);
  });
});
