import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { UsersService } from './users.service';
import { hashIdentifierOtp, identifierChangeKey } from './identifier-change';
import { fakeCounterMulti } from '@common/redis/window-counter.fake';

/**
 * Regression suite for pentest F-1 (2026-08-15, High): mass assignment on
 * PATCH /users/me let anyone holding a stolen access token rebind the account's
 * email and phone to attacker-controlled values, redirecting password reset and
 * OTP recovery — full account takeover.
 *
 * The security property these tests defend: an identifier can only change when
 * the caller proves control of the identifier ALREADY on the account.
 */

beforeEach(() => {
  vi.stubEnv('NOTIFY_SMS_ENABLED', 'true');
  vi.stubEnv('SMS_PROVIDER', 'msg91');
  vi.stubEnv('MSG91_AUTH_KEY', 'msg91-key');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

type RedisStub = {
  store: Map<string, string>;
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  del: ReturnType<typeof vi.fn>;
  multi: () => unknown;
  incr: ReturnType<typeof vi.fn>;
  expire: ReturnType<typeof vi.fn>;
};

function makeRedis(seed: Record<string, string> = {}): RedisStub {
  const store = new Map<string, string>(Object.entries(seed));
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, ...options: unknown[]) => {
      if (options.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (...keys: string[]) => {
      keys.forEach((key) => store.delete(key));
      return keys.length;
    }),
    multi() {
      return fakeCounterMulti(this);
    },
    incr: vi.fn(async (key: string) => {
      const next = Number(store.get(key) ?? '0') + 1;
      store.set(key, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1)
  };
}

function makeFastify(options: {
  me?: Record<string, unknown> | null;
  conflictingUser?: Record<string, unknown> | null;
  redis?: RedisStub;
} = {}) {
  const me = options.me === undefined
    ? { isBanned: false, email: 'me@example.com', phone: '9999999999' }
    : options.me;
  const updated = {
    id: 'user_1',
    email: 'me@example.com',
    phone: '9999999999',
    firstName: 'Me',
    lastName: null,
    role: 'CUSTOMER',
    isVerified: true
  };
  const update = vi.fn().mockResolvedValue(updated);
  const revokeMany = vi.fn().mockResolvedValue({ count: 2 });
  const outboxCreate = vi.fn().mockResolvedValue({});
  const redis = options.redis ?? makeRedis();
  const fastify = {
    prisma: {
      $queryRaw: async () => [],
      async $transaction(run: (tx: unknown) => Promise<unknown>) {
        return run(this);
      },
      user: {
        findUnique: vi.fn().mockResolvedValue(me),
        findFirst: vi.fn().mockResolvedValue(options.conflictingUser ?? null),
        update
      },
      storeSettings: { findUnique: vi.fn().mockResolvedValue({ storeName: 'Test Store' }) },
      opsConfigSecret: { findMany: vi.fn().mockResolvedValue([]) },
      refreshToken: { updateMany: revokeMany },
      passwordResetToken: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      outboxMessage: { create: outboxCreate }
    },
    redis,
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance;
  return { fastify, update, revokeMany, outboxCreate, redis };
}

describe('patchMe — identifiers are not writable (F-1)', () => {
  it('rejects banned customers', async () => {
    const { fastify, update } = makeFastify({ me: { isBanned: true } });
    const service = new UsersService(fastify);
    await expect(service.patchMe('user_1', { firstName: 'New' })).rejects.toMatchObject({
      statusCode: 401,
      message: expect.stringContaining('suspended')
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('updates names', async () => {
    const { fastify, update } = makeFastify();
    const service = new UsersService(fastify);
    await service.patchMe('user_1', { firstName: 'Ada', lastName: 'Lovelace' });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { firstName: 'Ada', lastName: 'Lovelace' } })
    );
  });

  it('NEVER writes email or phone, even when they are smuggled into the payload', async () => {
    // The route schema (additionalProperties: false) rejects these first; this
    // asserts the service itself refuses to rebind, so a future schema slip
    // cannot silently reopen the takeover path.
    const { fastify, update } = makeFastify();
    const service = new UsersService(fastify);

    await service.patchMe('user_1', {
      firstName: 'Ada',
      email: 'attacker-controlled@example.com',
      phone: '8999999999'
    } as never);

    const written = update.mock.calls[0]?.[0]?.data ?? {};
    expect(written).not.toHaveProperty('email');
    expect(written).not.toHaveProperty('phone');
    expect(written).toEqual({ firstName: 'Ada' });
  });
});

describe('requestIdentifierChange — proves control of the CURRENT identifier', () => {
  it('sends a code to the existing email and to the new address', async () => {
    const { fastify, outboxCreate, redis } = makeFastify();
    const service = new UsersService(fastify);

    const result = await service.requestIdentifierChange('user_1', {
      type: 'email',
      newValue: 'New.Address@Example.com'
    });

    // Two codes: one to the account's current email, one to the new address.
    expect(outboxCreate).toHaveBeenCalledTimes(2);
    const recipients = outboxCreate.mock.calls.map((call): unknown => call[0].data.payload.to);
    expect(recipients).toEqual(['me@example.com', 'new.address@example.com']);
    // Nothing is written yet, and the response only exposes masked targets.
    expect(fastify.prisma.user.update).not.toHaveBeenCalled();
    expect(result.currentTargetMasked).not.toContain('me@example.com');
    expect(result.currentTargetMasked).toContain('@example.com');
    expect(redis.store.has(identifierChangeKey('user_1', 'email'))).toBe(true);
  });

  it('emails both codes as codes for a change that work for 10 minutes (N6-3)', async () => {
    const { fastify, outboxCreate } = makeFastify();
    await new UsersService(fastify).requestIdentifierChange('user_1', { type: 'email', newValue: 'new@example.com' });

    for (const [call] of outboxCreate.mock.calls) {
      expect(call.data.payload).toMatchObject({
        template: 'CustomerOtpVerification',
        data: { purpose: 'identifier-change', expiresInMinutes: 10 }
      });
    }
  });

  it('confirms via SMS when a phone-only account adds an email', async () => {
    const { fastify, outboxCreate } = makeFastify({
      me: { isBanned: false, email: null, phone: '9999999999' }
    });
    const service = new UsersService(fastify);

    await service.requestIdentifierChange('user_1', { type: 'email', newValue: 'first@example.com' });

    expect(outboxCreate.mock.calls[0]?.[0].data.jobName).toBe('send-sms');
    expect(outboxCreate.mock.calls[0]?.[0].data.payload.phone).toBe('9999999999');
  });

  it('rejects a value already bound to another account (409)', async () => {
    const { fastify } = makeFastify({ conflictingUser: { id: 'other_user' } });
    const service = new UsersService(fastify);
    await expect(
      service.requestIdentifierChange('user_1', { type: 'phone', newValue: '8888888888' })
    ).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' });
  });

  it('rejects removing the phone when it is the only way back in', async () => {
    const { fastify } = makeFastify({ me: { isBanned: false, email: null, phone: '9999999999' } });
    const service = new UsersService(fastify);
    await expect(
      service.requestIdentifierChange('user_1', { type: 'phone', newValue: null })
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('email') });
  });

  it('rejects a no-op change and email removal', async () => {
    const { fastify } = makeFastify();
    const service = new UsersService(fastify);
    await expect(
      service.requestIdentifierChange('user_1', { type: 'email', newValue: 'me@example.com' })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      service.requestIdentifierChange('user_1', { type: 'email', newValue: null })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('rate-limits repeat requests (429)', async () => {
    const { fastify } = makeFastify();
    const service = new UsersService(fastify);
    await service.requestIdentifierChange('user_1', { type: 'email', newValue: 'a@example.com' });
    await expect(
      service.requestIdentifierChange('user_1', { type: 'email', newValue: 'b@example.com' })
    ).rejects.toMatchObject({ statusCode: 429 });
  });
});

describe('requestIdentifierChange — one request at a time', () => {
  it('sends the codes of one of two simultaneous requests, and lets the customer ask again after a failed send', async () => {
    const { fastify, outboxCreate } = makeFastify();
    const service = new UsersService(fastify);
    const ask = () => service.requestIdentifierChange('user_1', { type: 'email', newValue: 'a@example.com' });

    outboxCreate.mockRejectedValueOnce(new Error('database away'));
    await expect(ask()).rejects.toThrow();
    outboxCreate.mockClear();

    const results = await Promise.allSettled([ask(), ask()]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(outboxCreate).toHaveBeenCalledTimes(2); // the old and the new address, once each
  });
});

describe('requestIdentifierChange — codes to a mobile number', () => {
  function whatsappOnly() {
    vi.stubEnv('NOTIFY_SMS_ENABLED', 'false');
    vi.stubEnv('NOTIFY_WHATSAPP_ENABLED', 'true');
    vi.stubEnv('OTP_WHATSAPP_ENABLED', 'true');
    vi.stubEnv('META_WHATSAPP_ACCESS_TOKEN', 'wa-token');
    vi.stubEnv('META_WHATSAPP_PHONE_NUMBER_ID', 'wa-id');
  }

  it('uses WhatsApp when the store sends no SMS', async () => {
    whatsappOnly();
    const { fastify, outboxCreate } = makeFastify();

    await new UsersService(fastify).requestIdentifierChange('user_1', { type: 'phone', newValue: '8888888888' });

    expect(outboxCreate.mock.calls.map((call): unknown => call[0].data.jobName)).toEqual(['send-whatsapp', 'send-whatsapp']);
    expect(outboxCreate.mock.calls.map((call): unknown => call[0].data.payload.phone)).toEqual(['9999999999', '8888888888']);
  });

  it.each([
    ['WhatsApp codes are switched off', 'OTP_WHATSAPP_ENABLED'],
    ['WhatsApp has no credentials', 'META_WHATSAPP_ACCESS_TOKEN']
  ])('says so and queues nothing when %s too', async (_label, key) => {
    whatsappOnly();
    vi.stubEnv(key, '');
    const { fastify, outboxCreate, redis } = makeFastify({
      me: { isBanned: false, email: 'me@example.com', phone: null }
    });

    await expect(
      new UsersService(fastify).requestIdentifierChange('user_1', { type: 'phone', newValue: '8888888888' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
    expect(outboxCreate).not.toHaveBeenCalled();
    expect(redis.store.size).toBe(0);
  });

  it('refuses a number another account has saved in a different spelling', async () => {
    const { fastify } = makeFastify();
    vi.mocked(fastify.prisma.user.findFirst).mockImplementation((async ({ where }: { where: { phone: { in: string[] } } }) =>
      where.phone.in.includes('+91 88888 88888') ? { id: 'other_user' } : null) as never);

    await expect(
      new UsersService(fastify).requestIdentifierChange('user_1', { type: 'phone', newValue: '8888888888' })
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('requestIdentifierChange — one spelling per mobile number', () => {
  it.each([
    ['09876543210', '9876543210'],
    ['+91 09876543210', '9876543210'],
    ['+1 415 555 0123', '14155550123']
  ])('sends the code to and keeps %s as %s', async (typed, normalised) => {
    const { fastify, outboxCreate, redis } = makeFastify();
    await new UsersService(fastify).requestIdentifierChange('user_1', { type: 'phone', newValue: typed });

    const recipients = (
      outboxCreate.mock.calls as unknown as Array<[{ data: { payload: { phone?: string } } }]>
    ).map(([call]) => call.data.payload.phone);
    expect(recipients).toEqual(['9999999999', normalised]);
    expect(JSON.parse(redis.store.get(identifierChangeKey('user_1', 'phone'))!)).toMatchObject({ newValue: normalised });
  });

  it('knows the number the account already has in another spelling', async () => {
    const { fastify, outboxCreate } = makeFastify();
    await expect(
      new UsersService(fastify).requestIdentifierChange('user_1', { type: 'phone', newValue: '+91 99999 99999' })
    ).rejects.toMatchObject({ statusCode: 400, message: 'This is already your mobile number.' });
    expect(outboxCreate).not.toHaveBeenCalled();
  });
});

describe('adminListUsers search', () => {
  it('finds a customer by full name: every word matches one of the fields', async () => {
    const findMany = vi.fn(async (_args: unknown) => []);
    const fastify = {
      prisma: {
        user: { findMany, count: vi.fn(async () => 0) },
        $transaction: vi.fn(async (queries: Array<Promise<unknown>>) => Promise.all(queries))
      }
    } as unknown as FastifyInstance;

    await new UsersService(fastify).adminListUsers({ search: '  Asha   Rao ' });

    const fields = (word: string) => ({
      OR: [
        { firstName: { contains: word, mode: 'insensitive' } },
        { lastName: { contains: word, mode: 'insensitive' } },
        { email: { contains: word, mode: 'insensitive' } },
        { phone: { contains: word } }
      ]
    });
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({ where: { AND: [fields('Asha'), fields('Rao')] } });
  });
});

describe('verifyIdentifierChange — commits only with BOTH codes', () => {
  function seedChallenge(currentOtp: string, newOtp: string | null, newValue: string | null) {
    return makeRedis({
      [identifierChangeKey('user_1', 'email')]: JSON.stringify({
        type: 'email',
        newValue,
        currentOtpHash: hashIdentifierOtp(currentOtp),
        ...(newOtp ? { newOtpHash: hashIdentifierOtp(newOtp) } : {}),
        currentTargetMasked: 'me••@example.com',
        newTargetMasked: 'ne••@example.com',
        createdAtIso: new Date().toISOString()
      })
    });
  }

  it('rebinds the identifier and revokes every session', async () => {
    const redis = seedChallenge('111111', '222222', 'new@example.com');
    const { fastify, update, revokeMany } = makeFastify({ redis });
    const service = new UsersService(fastify);

    await service.verifyIdentifierChange('user_1', {
      type: 'email',
      currentOtp: '111111',
      newOtp: '222222'
    });

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { email: 'new@example.com' } })
    );
    // Remediation #7: an attacker riding a stolen token loses it too.
    expect(revokeMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user_1', revokedAt: null } })
    );
    expect(redis.store.has(identifierChangeKey('user_1', 'email'))).toBe(false);
  });

  it('refuses the right codes when five wrong ones arrive at the same moment', async () => {
    const redis = seedChallenge('111111', '222222', 'new@example.com');
    const { fastify, update } = makeFastify({ redis });
    const service = new UsersService(fastify);

    const wrong = Array.from({ length: 5 }, () =>
      service
        .verifyIdentifierChange('user_1', { type: 'email', currentOtp: '000000', newOtp: '000000' })
        .catch(() => undefined)
    );
    await expect(
      service.verifyIdentifierChange('user_1', { type: 'email', currentOtp: '111111', newOtp: '222222' })
    ).rejects.toMatchObject({ statusCode: 429 });
    await Promise.all(wrong);
    expect(update).not.toHaveBeenCalled();
  });

  it('THE ATTACK: knowing only the new-address code is not enough', async () => {
    // The attacker controls the new mailbox, so they can read that code — but not
    // the one sent to the victim's existing address. This must fail.
    const redis = seedChallenge('111111', '222222', 'attacker@example.com');
    const { fastify, update } = makeFastify({ redis });
    const service = new UsersService(fastify);

    await expect(
      service.verifyIdentifierChange('user_1', {
        type: 'email',
        currentOtp: '000000',
        newOtp: '222222'
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(update).not.toHaveBeenCalled();
  });

  it('locks out after repeated wrong codes', async () => {
    const redis = seedChallenge('111111', '222222', 'new@example.com');
    const { fastify, update } = makeFastify({ redis });
    const service = new UsersService(fastify);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(
        service.verifyIdentifierChange('user_1', { type: 'email', currentOtp: '999999', newOtp: '222222' })
      ).rejects.toMatchObject({ statusCode: 400 });
    }
    await expect(
      service.verifyIdentifierChange('user_1', { type: 'email', currentOtp: '111111', newOtp: '222222' })
    ).rejects.toMatchObject({ statusCode: 429 });
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects a missing or expired challenge', async () => {
    const { fastify } = makeFastify({ redis: makeRedis() });
    const service = new UsersService(fastify);
    await expect(
      service.verifyIdentifierChange('user_1', { type: 'email', currentOtp: '111111', newOtp: '222222' })
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('expired') });
  });

  it('re-checks the conflict at commit time (409)', async () => {
    const redis = seedChallenge('111111', '222222', 'new@example.com');
    const { fastify, update } = makeFastify({ redis, conflictingUser: { id: 'other_user' } });
    const service = new UsersService(fastify);

    await expect(
      service.verifyIdentifierChange('user_1', { type: 'email', currentOtp: '111111', newOtp: '222222' })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(update).not.toHaveBeenCalled();
  });
});
