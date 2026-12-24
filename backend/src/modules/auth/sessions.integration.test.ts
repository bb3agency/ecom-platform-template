import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashIdentifierOtp, identifierChangeKey } from '@modules/users/identifier-change';
import { UsersService } from '@modules/users/users.service';
import { AuthService } from './auth.service';
import { fakeCounterMulti } from '@common/redis/window-counter.fake';

/** Only Postgres itself shows what two transactions see of each other. */
const databaseUrl = process.env.DATABASE_URL;

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Creates its own customers and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('sessions and account changes against Postgres', () => {
  const unique = `session-test-${crypto.randomUUID()}`;
  const store = new Map<string, string>();
  let redisDown = false;
  const redis = {
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    },
    del: async (...keys: string[]) => {
      if (redisDown) throw new Error('Redis is not reachable');
      return keys.filter((key) => store.delete(key)).length;
    },
    multi() {
      return fakeCounterMulti(this);
    },
    incr: async (key: string) => {
      const next = Number(store.get(key) ?? '0') + 1;
      store.set(key, String(next));
      return next;
    },
    expire: async () => 1,
    ttl: async () => -2
  };
  /** Set by a test to act at one exact moment of a refresh. */
  let afterFirstRead: (() => Promise<unknown>) | null = null;
  let beforeNewToken: (() => Promise<unknown>) | null = null;
  /** Set by a test to act right after a sign-in or a reset has read what it checks. */
  let afterUserRead: (() => Promise<unknown>) | null = null;
  let afterResetLinkRead: (() => Promise<unknown>) | null = null;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let prisma: PrismaClient;
  let auth: AuthService;
  let users: UsersService;
  let userId: string;
  let email: string;
  let count = 0;

  beforeAll(() => {
    vi.stubEnv('JWT_REFRESH_SECRET', 'session-test-refresh-secret');
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    const observed = prisma.$extends({
      query: {
        user: {
          async findUnique({ args, query }) {
            const row = await query(args);
            const act = afterUserRead;
            afterUserRead = null;
            await act?.();
            return row;
          }
        },
        passwordResetToken: {
          async findUnique({ args, query }) {
            const row = await query(args);
            await afterResetLinkRead?.();
            return row;
          }
        },
        refreshToken: {
          async findUnique({ args, query }) {
            const row = await query(args);
            const act = afterFirstRead;
            afterFirstRead = null;
            await act?.();
            return row;
          },
          async create({ args, query }) {
            const act = beforeNewToken;
            beforeNewToken = null;
            await act?.();
            return query(args);
          }
        }
      }
    });
    const fastify = {
      prisma: observed,
      redis,
      log,
      jwt: { sign: () => 'access-token' }
    } as unknown as FastifyInstance;
    auth = new AuthService(fastify);
    users = new UsersService(fastify);
  });

  beforeEach(async () => {
    afterFirstRead = null;
    beforeNewToken = null;
    afterUserRead = null;
    afterResetLinkRead = null;
    redisDown = false;
    log.error.mockClear();
    count += 1;
    email = `${unique}-${count}@example.com`;
    userId = (await prisma.user.create({ data: { email, passwordHash: 'x', isVerified: true } })).id;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    // Everything of these users is found by the unique start of their email address.
    const ids = (await prisma.user.findMany({ where: { email: { startsWith: unique } }, select: { id: true } })).map(
      (user) => user.id
    );
    await prisma.outboxMessage.deleteMany({ where: { payload: { path: ['to'], string_starts_with: unique } } });
    await prisma.address.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  /** The refresh token of a new sign-in. */
  async function signIn(): Promise<string> {
    const service = auth as unknown as {
      issueTokensForUser(user: unknown, context: unknown): Promise<{ refreshToken: string }>;
      deriveTokenIssueContext(): unknown;
    };
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    return (await service.issueTokensForUser(user, service.deriveTokenIssueContext())).refreshToken;
  }

  async function createResetLink(): Promise<string> {
    const token = crypto.randomBytes(24).toString('hex');
    await prisma.passwordResetToken.create({
      data: { userId, tokenHash: sha256(token), expiresAt: new Date(Date.now() + 60_000) }
    });
    return token;
  }

  async function changeEmail(): Promise<unknown> {
    store.set(
      identifierChangeKey(userId, 'email'),
      JSON.stringify({
        type: 'email',
        newValue: `${unique}-${count}-new@example.com`,
        currentOtpHash: hashIdentifierOtp('111111'),
        newOtpHash: hashIdentifierOtp('222222')
      })
    );
    return users.verifyIdentifierChange(userId, { type: 'email', currentOtp: '111111', newOtp: '222222' });
  }

  const resetPassword = async () =>
    auth.resetPassword({ token: await createResetLink(), password: 'New-passw0rd', confirmPassword: 'New-passw0rd' });

  const endings: Array<[string, (token: string) => Promise<unknown>]> = [
    ['signing out', (token) => auth.logout(userId, token)],
    ['signing out everywhere', () => auth.logout(userId)],
    ['resetting the password', () => resetPassword()],
    ['changing the email address', () => changeEmail()]
  ];

  it.each(endings)('%s also ends a session that is about to store its next token', async (_label, end) => {
    const token = await signIn();
    let ended: Promise<unknown> = Promise.resolve();
    beforeNewToken = async () => {
      ended = end(token);
      await wait(400);
    };

    const refreshed = await auth.refresh(token);
    await ended;

    await expect(auth.refresh(refreshed.refreshToken)).rejects.toMatchObject({ statusCode: 401 });
    expect(await prisma.refreshToken.count({ where: { userId, revokedAt: null } })).toBe(0);
  });

  it.each(endings)('%s also stops a refresh that had already read its token', async (_label, end) => {
    const token = await signIn();
    afterFirstRead = () => end(token);

    await expect(auth.refresh(token)).rejects.toMatchObject({ statusCode: 401 });
    expect(await prisma.refreshToken.count({ where: { userId, revokedAt: null } })).toBe(0);
  });

  it('keeps every tab signed in when several refresh at the same moment, and once more within 10 seconds', async () => {
    const token = await signIn();

    const tabs = await Promise.all(Array.from({ length: 6 }, () => auth.refresh(token)));
    const late = await auth.refresh(token);

    for (const { refreshToken } of [...tabs, late]) {
      await expect(auth.refresh(refreshToken)).resolves.toMatchObject({ accessToken: 'access-token' });
    }
    expect(await prisma.refreshToken.count({ where: { userId, revokedAt: { not: null } } })).toBe(0);
  });

  it('ends the session when a token is used again after 10 seconds', async () => {
    const token = await signIn();
    const next = await auth.refresh(token);
    await prisma.refreshToken.updateMany({
      where: { userId, consumedAt: { not: null } },
      data: { consumedAt: new Date(Date.now() - 11_000) }
    });

    await expect(auth.refresh(token)).rejects.toMatchObject({ statusCode: 401 });
    await expect(auth.refresh(next.refreshToken)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('links end with an address change', async () => {
    const token = await createResetLink();
    await changeEmail();

    await expect(
      auth.resetPassword({ token, password: 'New-passw0rd', confirmPassword: 'New-passw0rd' })
    ).rejects.toMatchObject({ statusCode: 401 });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash).toBe('x');
  });

  describe('a change that commits while a sign-in or a reset is being checked', () => {
    const oldPassword = 'Old-passw0rd';

    beforeEach(async () => {
      await prisma.user.update({ where: { id: userId }, data: { passwordHash: await bcrypt.hash(oldPassword, 4) } });
    });

    const login = () => auth.login({ identifier: email, password: oldPassword });

    it('a password sign-in works when nothing changes', async () => {
      await expect(login()).resolves.toMatchObject({ user: { id: userId } });
    });

    it.each([
      ['a password reset', () => resetPassword()],
      ['an email change', () => changeEmail()]
    ])('%s ends a password sign-in that is still being checked', async (_label, change) => {
      afterUserRead = change;

      await expect(login()).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
      expect(await prisma.refreshToken.count({ where: { userId, revokedAt: null } })).toBe(0);
    });

    it('a suspended account does not finish a sign-in that is still being checked', async () => {
      afterUserRead = () => prisma.user.update({ where: { id: userId }, data: { isBanned: true } });

      await expect(login()).rejects.toMatchObject({ statusCode: 401 });
      expect(await prisma.refreshToken.count({ where: { userId } })).toBe(0);
    });

    it('links end while an address change is being saved', async () => {
      const token = await createResetLink();
      afterResetLinkRead = async () => {
        afterResetLinkRead = null;
        await changeEmail();
      };

      await expect(
        auth.resetPassword({ token, password: 'New-passw0rd', confirmPassword: 'New-passw0rd' })
      ).rejects.toMatchObject({ statusCode: 401 });
      const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
      expect(await bcrypt.compare(oldPassword, user.passwordHash)).toBe(true);
    });

    it('a reset link used twice at the same moment sets one password', async () => {
      const token = await createResetLink();
      afterResetLinkRead = () => wait(200);

      const results = await Promise.allSettled(
        ['First-passw0rd', 'Second-passw0rd'].map((password) =>
          auth.resetPassword({ token, password, confirmPassword: password })
        )
      );

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 401 } });
    });
  });

  describe('codes sent before an account change', () => {
    const code = '123456';
    let phone: string;

    beforeEach(async () => {
      phone = `9${crypto.randomInt(100_000_000, 999_999_999)}`;
      await prisma.user.update({ where: { id: userId }, data: { phone } });
      store.set(`otp:${phone}`, `${userId}||${sha256(code)}`);
    });

    const verify = () => auth.verifyOtp({ phone, otp: code });
    const changes: Array<[string, () => Promise<unknown>]> = [
      ['changing the email address', () => changeEmail()],
      ['resetting the password', () => resetPassword()]
    ];

    it('a sign-in code works when nothing changes', async () => {
      await expect(verify()).resolves.toMatchObject({ user: { id: userId } });
    });

    it.each(changes)('%s ends a sign-in code', async (_label, change) => {
      await change();
      await expect(verify()).rejects.toMatchObject({ statusCode: 401 });
    });

    it.each(changes)('%s ends an admin sign-in code', async (_label, change) => {
      await prisma.user.update({ where: { id: userId }, data: { role: 'ADMIN' } });
      const issue = () => store.set(`auth:admin:login-otp:${sha256(email)}`, `${userId}||${sha256(code)}`);
      const signInAsAdmin = () => auth.verifyAdminLoginOtp({ email, otp: code, clientIp: '127.0.0.1' });
      issue();
      await expect(signInAsAdmin()).resolves.toMatchObject({ user: { id: userId } });

      issue();
      await change();
      await expect(signInAsAdmin()).rejects.toMatchObject({ statusCode: 401 });
    });

    it.each(changes)('%s ends a mobile number change that is waiting for its codes', async (_label, change) => {
      store.set(
        identifierChangeKey(userId, 'phone'),
        JSON.stringify({ type: 'phone', newValue: null, currentOtpHash: hashIdentifierOtp('111111') })
      );
      await change();
      await expect(users.verifyIdentifierChange(userId, { type: 'phone', currentOtp: '111111' })).rejects.toMatchObject({
        statusCode: 400
      });
    });

    it('a change that is saved stays saved, and is reported, when Redis cannot remove the codes', async () => {
      redisDown = true;
      await expect(resetPassword()).resolves.toMatchObject({ message: expect.any(String) });
      await expect(changeEmail()).resolves.toMatchObject({ email: `${unique}-${count}-new@example.com` });
      expect(log.error).toHaveBeenCalledTimes(2);
      expect(log.error).toHaveBeenCalledWith(
        expect.objectContaining({ userId, err: expect.any(Error) }),
        expect.stringContaining('codes')
      );
    });
  });

  it('keeps one default address when several are saved at the same moment', async () => {
    const address = { fullName: 'A', phone: '9876543210', line1: '1', city: 'C', state: 'S', pincode: '560001' };
    await Promise.all(Array.from({ length: 5 }, () => users.createAddress(userId, { ...address, isDefault: true })));
    expect(await prisma.address.count({ where: { userId, isDefault: true } })).toBe(1);

    const others = await prisma.address.findMany({ where: { userId, isDefault: false } });
    await Promise.all(others.map((row) => users.updateAddress(userId, row.id, { isDefault: true })));
    expect(await prisma.address.count({ where: { userId, isDefault: true } })).toBe(1);
  });

  it('answers a registration sent twice with one account and one clear refusal', async () => {
    const input = { firstName: 'A', lastName: 'B', email: `${unique}-twice@example.com`, password: 'Passw0rd!' };
    const results = await Promise.allSettled([auth.register(input), auth.register(input)]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { statusCode: 409, message: 'User already exists' }
    });
  });
});
