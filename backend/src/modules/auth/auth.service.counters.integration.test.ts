import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';

const redisUrl = process.env.REDIS_URL;

/** Real Redis, a phone number of its own, no database: only the counters matter here. */
describe.skipIf(!redisUrl)('counters of wrong sign-in codes', () => {
  const phone = `9${crypto.randomInt(100_000_000, 999_999_999)}`;
  const failKey = `otp:verify-fails:${phone}`;
  let redis: Redis;
  let auth: AuthService;
  let interrupted: AuthService;

  beforeAll(() => {
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    redis = new Redis(redisUrl!);
    // The process ends after the first command of a counter: a second one, sent by itself, is never run.
    const endsAfterOneCommand = new Proxy(redis, {
      get: (target, key) => {
        if (key === 'expire') return () => Promise.reject(new Error('the process is gone'));
        const value = Reflect.get(target, key) as unknown;
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      }
    });
    const serviceWith = (client: Redis) =>
      new AuthService({ redis: client, prisma: {}, log: { warn: vi.fn(), error: vi.fn() } } as unknown as FastifyInstance);
    auth = serviceWith(redis);
    interrupted = serviceWith(endsAfterOneCommand);
  });

  const clear = async () => {
    await redis.del(...(await redis.keys(`*${phone}*`)), failKey);
  };
  afterEach(clear);
  afterAll(() => {
    vi.unstubAllEnvs();
    redis.disconnect();
  });

  it('end by themselves also when the process dies while a wrong code is counted', async () => {
    await redis.set(`otp:${phone}`, 'another-code', 'EX', 300);
    await interrupted.verifyOtp({ phone, otp: '123456' }).catch(() => undefined);

    expect(await redis.get(failKey)).toBe('1');
    expect(await redis.ttl(failKey)).toBeGreaterThan(0);
  });

  it('keep the end that was set by the first wrong code', async () => {
    await redis.set(failKey, '1', 'EX', 60);
    await redis.set(`otp:${phone}`, 'another-code', 'EX', 300);
    await auth.verifyOtp({ phone, otp: '123456' }).catch(() => undefined);

    expect(await redis.get(failKey)).toBe('2');
    expect(await redis.ttl(failKey)).toBeLessThanOrEqual(60);
  });

  it('that were left full and without an end lock the number for 15 more minutes, not for ever', async () => {
    await redis.set(failKey, '3');
    await expect(auth.sendOtp({ phone })).rejects.toMatchObject({ statusCode: 429 });

    const ttl = await redis.ttl(failKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(15 * 60);
  });
});
