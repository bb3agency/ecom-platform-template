import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';

/** The pause between two messages is one Redis command, and the reset links are rows in Postgres. */
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;

/** Creates its own customer and keys and removes them again. Nothing is really sent: the outbox is a stand-in. */
describe.skipIf(!databaseUrl || !redisUrl)('sign-in codes and reset links, sent once a minute', () => {
  const email = `send-pause-${crypto.randomUUID()}@example.com`;
  const phone = `9${crypto.randomInt(100_000_000, 999_999_999)}`;
  const sent: Array<{ template: string; expiresAt?: string; data: { otp?: string; resetUrl?: string } }> = [];
  let failNextSend = false;
  let failNextTokenWrite = false;
  let prisma: PrismaClient;
  let redis: Redis;
  let auth: AuthService;
  let userId: string;

  beforeAll(async () => {
    vi.stubEnv('JWT_REFRESH_SECRET', 'send-pause-test-refresh-secret');
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    vi.stubEnv('STOREFRONT_URL', 'https://store.example.com');
    vi.stubEnv('NOTIFY_EMAIL_ENABLED', 'true');
    vi.stubEnv('AUTH_DEV_BYPASS', 'false');
    // The code goes by email, which needs a key to count as set up.
    vi.stubEnv('RESEND_API_KEY', 'test-key');
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    redis = new Redis(redisUrl!);
    userId = (await prisma.user.create({ data: { email, phone, passwordHash: 'x', isVerified: true } })).id;
    const client = {
      // Nobody to tell about the failure cases below.
      user: new Proxy(prisma.user, {
        get: (target, key) => (key === 'findMany' ? async () => [] : (Reflect.get(target, key) as unknown))
      }),
      passwordResetToken: {
        findUnique: (args: never) => prisma.passwordResetToken.findUnique(args),
        deleteMany: (args: never) => prisma.passwordResetToken.deleteMany(args),
        create: async (args: never) => {
          if (failNextTokenWrite) {
            failNextTokenWrite = false;
            throw new Error('database is away');
          }
          return prisma.passwordResetToken.create(args);
        }
      },
      $transaction: prisma.$transaction.bind(prisma),
      opsUser: { findMany: async () => [] },
      opsConfigSecret: { findMany: async () => [] },
      storeSettings: {
        findUnique: async () => ({
          storeName: 'Test Store',
          notifyEmailEnabled: true,
          notifySmsEnabled: false,
          notifyWhatsappEnabled: false,
          primaryNotificationChannels: { CustomerOtpVerification: 'EMAIL' }
        })
      },
      outboxMessage: {
        create: async ({ data }: { data: { payload: (typeof sent)[number] } }) => {
          if (failNextSend) {
            failNextSend = false;
            throw new Error('outbox is away');
          }
          sent.push(data.payload);
        }
      }
    };
    auth = new AuthService({
      prisma: client,
      redis,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    } as unknown as FastifyInstance);
  });

  const resetPause = `auth:reset-pause:${crypto.createHash('sha256').update(email).digest('hex')}`;
  const clearKeys = async () => {
    const own = [...(await redis.keys(`otp:*${phone}*`)), resetPause];
    await redis.del(...own);
  };

  beforeEach(async () => {
    sent.length = 0;
    failNextSend = false;
    failNextTokenWrite = false;
    await clearKeys();
    await prisma.passwordResetToken.deleteMany({ where: { user: { email } } });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await clearKeys();
    await prisma.user.deleteMany({ where: { email } });
    await prisma.$disconnect();
    redis.disconnect();
  });

  const askForCode = () => auth.sendOtp({ phone });
  const askForLink = () => auth.requestPasswordReset({ email });
  const linkToken = (index: number) => new URL(sent[index]!.data.resetUrl!).searchParams.get('token')!;
  const useLink = (token: string) =>
    auth.resetPassword({ token, password: 'New-passw0rd', confirmPassword: 'New-passw0rd' });

  it('one message per minute, and its code works', async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, askForCode));

    expect(sent).toHaveLength(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ statusCode: 429 });
    }
    const codeHash = crypto.createHash('sha256').update(sent[0]!.data.otp!).digest('hex');
    expect(await redis.get(`otp:${phone}`)).toBe(`${userId}||${codeHash}`);
  });

  it('says with each message until when its code or link works, so that it is not sent later (H8-2)', async () => {
    await askForCode();
    await askForLink();

    const link = await prisma.passwordResetToken.findFirstOrThrow({ where: { userId } });
    expect(sent[1]!.expiresAt).toBe(link.expiresAt.toISOString());
    const secondsLeft = (Date.parse(sent[0]!.expiresAt!) - Date.now()) / 1000;
    expect(Math.abs(secondsLeft - (await redis.ttl(`otp:${phone}`)))).toBeLessThan(2);
  });

  it('lets the customer ask for a code again at once when it could not be sent', async () => {
    failNextSend = true;
    await expect(askForCode()).rejects.toMatchObject({ statusCode: 502 });
    await expect(askForCode()).resolves.toMatchObject({ message: 'OTP sent successfully' });
    expect(sent).toHaveLength(1);
  });

  it('sends one reset link a minute and gives every request the same answer', async () => {
    const answers = await Promise.all(Array.from({ length: 10 }, askForLink));

    expect(sent).toHaveLength(1);
    expect(new Set(answers.map((answer) => answer.message)).size).toBe(1);
    expect(await auth.requestPasswordReset({ email: `nobody-${email}` })).toEqual(answers[0]);
    await expect(useLink(linkToken(0))).resolves.toBeTruthy();
  });

  it('keeps an earlier link valid when a later one is sent, and ends both when one is used', async () => {
    await askForLink();
    await redis.del(resetPause);
    await askForLink();

    expect(sent).toHaveLength(2);
    await expect(useLink(linkToken(0))).resolves.toBeTruthy();
    await expect(useLink(linkToken(1))).rejects.toMatchObject({ statusCode: 401 });
  });

  it('sends a new link at once after the last one was used', async () => {
    await askForLink();
    await useLink(linkToken(0));
    await askForLink();

    expect(sent).toHaveLength(2);
    await expect(useLink(linkToken(1))).resolves.toBeTruthy();
  });

  it('removes links that have expired when a new one is made', async () => {
    await prisma.passwordResetToken.create({
      data: { userId, tokenHash: crypto.randomUUID(), expiresAt: new Date(Date.now() - 1_000) }
    });
    await askForLink();
    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(1);
  });

  it.each([
    ['the link could not be stored', () => (failNextTokenWrite = true)],
    ['the mail could not be queued', () => (failNextSend = true)]
  ])('lets the customer ask for a link again at once when %s', async (_label, fail) => {
    fail();
    await askForLink();
    expect(sent).toHaveLength(0);
    await askForLink();
    expect(sent).toHaveLength(1);
  });
});
