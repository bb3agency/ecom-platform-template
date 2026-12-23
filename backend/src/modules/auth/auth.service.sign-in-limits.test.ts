import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { fakeCounterMulti } from '@common/redis/window-counter.fake';

const REFRESH_SECRET = 'sign-in-limits-refresh-secret';
const ADMIN = {
  id: 'admin-1',
  email: 'admin@example.com',
  phone: null,
  firstName: 'A',
  lastName: 'B',
  role: 'ADMIN',
  isVerified: true,
  isBanned: false,
  passwordHash: bcrypt.hashSync('correct-password', 4)
};

type UserRow = Record<string, unknown> & { id: string; phone: string | null; email: string | null };
type PhoneWhere = { phone?: string | { in: string[] } };

function customer(id: string, phone: string, email: string | null = null): UserRow {
  return { ...ADMIN, id, phone, email, role: 'CUSTOMER' };
}

/** AuthService on an in-memory Redis and user table. */
function createHarness(users: UserRow[], primaryChannel = 'SMS') {
  const store = new Map<string, string>();
  const redis = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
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
    ttl: vi.fn(async (key: string) => (store.has(key) ? 60 : -2))
  };
  const matches = (user: UserRow, where: PhoneWhere) =>
    where.phone !== undefined &&
    user.phone !== null &&
    (typeof where.phone === 'string' ? where.phone === user.phone : where.phone.in.includes(user.phone));
  const userCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
    const row = { ...customer('new-customer', '', null), ...data } as UserRow;
    users.push(row);
    return row;
  });
  const sent: Array<{ job: string; payload: { data: { otp: string }; to?: string; phone?: string } }> = [];
  const refreshUpdateMany = vi.fn(async (_args: unknown) => ({ count: 1 }));
  const fastify = {
    redis,
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    queues: {
      notifications: {
        add: vi.fn(async (job: string, payload: (typeof sent)[number]['payload']) => {
          sent.push({ job, payload });
        })
      }
    },
    prisma: {
      $queryRaw: async () => [],
      async $transaction(run: (tx: unknown) => Promise<unknown>) {
        return run(this);
      },
      opsConfigSecret: { findMany: vi.fn(async () => []) },
      opsUser: { findUnique: vi.fn(async () => null) },
      user: {
        findFirst: vi.fn(async ({ where }: { where: PhoneWhere & { OR?: Array<PhoneWhere & { email?: string }> } }) =>
          users.find((user) =>
            where.OR
              ? where.OR.some((part) => (part.email !== undefined && part.email === user.email) || matches(user, part))
              : matches(user, where)
          ) ?? null
        ),
        findUnique: vi.fn(async ({ where }: { where: { id?: string; email?: string } }) =>
          users.find((user) => (where.id ? user.id === where.id : user.email === where.email)) ?? null
        ),
        create: userCreate,
        updateMany: vi.fn(async () => ({ count: 0 }))
      },
      storeSettings: {
        findUnique: vi.fn(async () => ({
          storeName: 'Shop',
          mobileOtpSignupEnabled: true,
          notifyEmailEnabled: true,
          notifySmsEnabled: true,
          notifyWhatsappEnabled: false,
          primaryNotificationChannels: { CustomerOtpVerification: primaryChannel, OtpVerification: 'EMAIL' }
        }))
      },
      refreshToken: { create: vi.fn(async () => undefined), updateMany: refreshUpdateMany },
      adminPermissionGrant: { findMany: vi.fn(async () => []) }
    },
    jwt: { sign: vi.fn((payload: { sub: string }) => `access-${payload.sub}`) }
  } as unknown as FastifyInstance;
  /** The one-minute wait between codes is over. */
  const passCooldown = () => {
    for (const key of [...store.keys()]) if (key.startsWith('otp:cooldown:')) store.delete(key);
  };
  return {
    service: new AuthService(fastify),
    store,
    sent,
    lastOtp: () => sent[sent.length - 1]?.payload.data.otp ?? '',
    userCreate,
    refreshUpdateMany,
    passCooldown
  };
}

const wrongCode = (right: string) => (right === '111111' ? '222222' : '111111');

beforeEach(() => {
  vi.stubEnv('AUTH_DEV_BYPASS', 'false');
  vi.stubEnv('TURNSTILE_SECRET_KEY', '');
  vi.stubEnv('JWT_REFRESH_SECRET', REFRESH_SECRET);
  vi.stubEnv('NOTIFY_EMAIL_ENABLED', 'true');
  vi.stubEnv('RESEND_API_KEY', 'resend-key');
  vi.stubEnv('RESEND_FROM', 'shop@example.com');
  vi.stubEnv('NOTIFY_SMS_ENABLED', 'true');
  vi.stubEnv('SMS_PROVIDER', 'msg91');
  vi.stubEnv('MSG91_AUTH_KEY', 'msg91-key');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('admin sign-in codes', () => {
  const request = (h: ReturnType<typeof createHarness>, password = 'correct-password', clientIp = '10.0.0.1') =>
    h.service.requestAdminLoginOtp({ email: ADMIN.email, password, clientIp });
  const verify = (h: ReturnType<typeof createHarness>, otp: string) =>
    h.service.verifyAdminLoginOtp({ email: ADMIN.email, otp, clientIp: '10.0.0.1' });

  it('keeps the hourly limit', async () => {
    const h = createHarness([{ ...ADMIN }]);
    for (let round = 0; round < 3; round += 1) {
      await request(h);
      for (let guess = 0; guess < 5; guess += 1) {
        await expect(verify(h, wrongCode(h.lastOtp()))).rejects.toMatchObject({ statusCode: 401 });
      }
    }

    await expect(request(h)).rejects.toMatchObject({ code: 'RATE_LIMIT_EXCEEDED', statusCode: 429 });
    expect(h.sent).toHaveLength(3);
  });

  it('starts counting again after a successful sign-in', async () => {
    const h = createHarness([{ ...ADMIN }]);
    for (let round = 0; round < 5; round += 1) {
      await request(h);
      for (let guess = 0; guess < 4; guess += 1) await expect(verify(h, wrongCode(h.lastOtp()))).rejects.toThrow();
      await expect(verify(h, h.lastOtp())).resolves.toMatchObject({ accessToken: 'access-admin-1' });
    }
  });

  it('keeps the code that was sent when someone enters a wrong password', async () => {
    const h = createHarness([{ ...ADMIN }]);
    await request(h);

    await expect(request(h, 'wrong-password', '10.9.9.9')).rejects.toMatchObject({ statusCode: 401 });

    await expect(verify(h, h.lastOtp())).resolves.toMatchObject({ accessToken: 'access-admin-1' });
  });
});

describe('simultaneous attempts', () => {
  const ip = { clientIp: '10.0.0.1' };
  /** Eleven attempts at once. */
  const together = async (guess: (otp: string) => Promise<unknown>, right: string) => {
    const wrong = Array.from({ length: 10 }, () => guess(wrongCode(right)).catch(() => undefined));
    const last = guess(right);
    await Promise.all(wrong);
    return last;
  };

  it('use up a customer sign-in code', async () => {
    const h = createHarness([customer('customer-1', '9876543210')]);
    await h.service.sendOtp({ phone: '9876543210' }, ip);
    await expect(
      together((otp) => h.service.verifyOtp({ phone: '9876543210', otp }, ip), h.lastOtp())
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it('use up a customer sign-up code', async () => {
    const h = createHarness([]);
    await h.service.sendOtp({ phone: '9876543210' }, ip);
    await expect(
      together((otp) => h.service.verifyOtpAndSignup({ phone: '9876543210', otp }, ip), h.lastOtp())
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(h.userCreate).not.toHaveBeenCalled();
  });

  it('use up an admin sign-in code', async () => {
    const h = createHarness([{ ...ADMIN }]);
    await h.service.requestAdminLoginOtp({ email: ADMIN.email, password: 'correct-password', ...ip });
    await expect(
      together((otp) => h.service.verifyAdminLoginOtp({ email: ADMIN.email, otp, ...ip }), h.lastOtp())
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it('leave the right code usable after two of them, as before', async () => {
    const h = createHarness([customer('customer-1', '9876543210')]);
    await h.service.sendOtp({ phone: '9876543210' }, ip);
    const guess = (otp: string) => h.service.verifyOtp({ phone: '9876543210', otp }, ip);
    for (let i = 0; i < 2; i += 1) await expect(guess(wrongCode(h.lastOtp()))).rejects.toMatchObject({ statusCode: 401 });
    await expect(guess(h.lastOtp())).resolves.toMatchObject({ accessToken: 'access-customer-1' });
  });
});

describe('phone number formats', () => {
  const ip = { clientIp: '10.0.0.1' };
  const spellings = ['9876543210', '09876543210', '+91 9876543210', '+91-98765-43210', '919876543210'];

  it('shares one wait between codes', async () => {
    const h = createHarness([customer('customer-1', '9876543210')]);
    await h.service.sendOtp({ phone: '9876543210' }, ip);
    for (const phone of spellings) {
      await expect(h.service.sendOtp({ phone }, { clientIp: '10.0.0.2' })).rejects.toMatchObject({ statusCode: 429 });
    }
    expect(h.sent).toHaveLength(1);
  });

  it('code limit', async () => {
    const h = createHarness([customer('customer-1', '9876543210')]);
    await h.service.sendOtp({ phone: '9876543210' }, ip);
    for (const phone of spellings.slice(0, 3)) {
      await expect(h.service.verifyOtp({ phone, otp: wrongCode(h.lastOtp()) }, ip)).rejects.toMatchObject({ statusCode: 401 });
    }
    h.passCooldown();
    await expect(h.service.sendOtp({ phone: '919876543210' }, { clientIp: '10.0.0.2' })).rejects.toMatchObject({
      statusCode: 429
    });
    await expect(h.service.verifyOtp({ phone: '9876543210', otp: h.lastOtp() }, ip)).rejects.toMatchObject({
      statusCode: 401
    });
  });

  it.each(spellings)('refuses a sign-up as %s when the number already has an account', async (phone) => {
    for (const saved of ['9876543210', '+919876543210', '+91 98765 43210']) {
      const h = createHarness([customer('customer-1', saved)]);
      await h.service.sendOtp({ phone }, ip);
      await expect(h.service.verifyOtpAndSignup({ phone, otp: h.lastOtp() }, ip)).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        h.service.register({ firstName: 'N', lastName: 'M', email: 'new@example.com', password: 'long-password', phone }, ip)
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(h.userCreate).not.toHaveBeenCalled();
    }
  });

  it('saves a new number as ten digits, and any spelling then signs in', async () => {
    const h = createHarness([]);
    await h.service.sendOtp({ phone: '+91 98765 43210' }, ip);
    await h.service.verifyOtpAndSignup({ phone: '+91 98765 43210', otp: h.lastOtp() }, ip);
    expect(h.userCreate.mock.calls[0]?.[0].data.phone).toBe('9876543210');

    for (const phone of spellings) {
      h.passCooldown();
      await expect(h.service.checkIdentifier({ identifier: phone }, '10.0.0.1')).resolves.toMatchObject({ exists: true });
      await h.service.sendOtp({ phone }, ip);
      await expect(h.service.verifyOtp({ phone, otp: h.lastOtp() }, ip)).resolves.toMatchObject({
        accessToken: 'access-new-customer'
      });
    }
  });

  it('signs an existing customer in with their saved spelling, by code and by password', async () => {
    const saved = '+91 98765 43210';
    const h = createHarness([customer('customer-old', '9876543210'), customer('customer-1', saved)]);
    await h.service.sendOtp({ phone: saved }, ip);
    await expect(h.service.verifyOtp({ phone: saved, otp: h.lastOtp() }, ip)).resolves.toMatchObject({
      accessToken: 'access-customer-1'
    });
    await expect(h.service.login({ identifier: saved, password: 'correct-password' }, ip)).resolves.toMatchObject({
      accessToken: 'access-customer-1'
    });
  });

  it('a code belongs to its account', async () => {
    const h = createHarness(
      [customer('customer-1', '9876543210', 'one@example.com'), customer('customer-2', '+919876543210', 'two@example.com')],
      'EMAIL'
    );
    await h.service.sendOtp({ phone: '+919876543210' }, ip);
    expect(h.sent[0]?.payload.to).toBe('two@example.com');
    await expect(h.service.verifyOtp({ phone: '9876543210', otp: h.lastOtp() }, ip)).resolves.toMatchObject({
      accessToken: 'access-customer-2'
    });
  });

  it('a code from before the account was created', async () => {
    const users: UserRow[] = [];
    const h = createHarness(users);
    await h.service.sendOtp({ phone: '9876543210' }, ip);
    users.push(customer('customer-1', '9876543210'));
    await expect(h.service.verifyOtp({ phone: '9876543210', otp: h.lastOtp() }, ip)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('password limit', async () => {
    const h = createHarness([customer('customer-1', '9876543210')]);
    for (const phone of spellings) {
      await h.service.login({ identifier: phone, password: 'wrong-password' }, ip).catch(() => undefined);
    }
    await expect(h.service.login({ identifier: '9876543210', password: 'correct-password' }, ip)).rejects.toMatchObject({
      statusCode: 429
    });
  });
});

describe('sign-out without a valid access token', () => {
  const token = (claims: object, secret = REFRESH_SECRET) => jwt.sign(claims, secret);

  it('ends the session named in the signed cookie, and only that one', async () => {
    const h = createHarness([]);
    await h.service.logout(null, token({ sub: 'customer-1', sid: 'session-1', jti: crypto.randomUUID() }));
    expect(h.refreshUpdateMany).toHaveBeenCalledTimes(1);
    expect(h.refreshUpdateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { userId: 'customer-1', sessionId: 'session-1', revokedAt: null }
    });
  });

  it.each([
    ['no cookie', undefined],
    ['a cookie we did not sign', token({ sub: 'customer-1', sid: 'session-1' }, 'other-secret')],
    ['a cookie without a session', token({ sub: 'customer-1' })]
  ])('ends no session with %s', async (_label, cookie) => {
    const h = createHarness([]);
    await expect(h.service.logout(null, cookie)).resolves.toEqual({ message: 'Logged out successfully' });
    expect(h.refreshUpdateMany).not.toHaveBeenCalled();
  });
});
