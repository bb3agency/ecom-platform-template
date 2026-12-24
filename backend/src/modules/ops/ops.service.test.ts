import { invalidateMaintenanceProcessCache } from '@common/reliability/maintenance-state';
import crypto from 'crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import * as alertModule from '@modules/notifications/notification-failure-alert';
import { encryptOpsConfigValue, maskSecretValue } from '@common/security/ops-config-crypto';
import { hashOpsAuditEntryV2, type OpsAuditHashInput } from './ops-audit-chain';
import { OPS_CONFIG_OVERVIEW_GROUPS } from './ops-config-contract';
import { OpsService } from './ops.service';
import { fakeCounterMulti } from '@common/redis/window-counter.fake';

// Helper to compute OTP hash the same way the service does
function hashOtp(code: string): string {
  return crypto.createHash('sha256').update(code.trim()).digest('hex');
}

function createOpsServiceHarness() {
  const redisGet = vi.fn();
  const redisIncr = vi.fn(async () => 1);
  const redisExpire = vi.fn(async () => 1);
  const redisDel = vi.fn(async () => 1);
  const redisSet = vi.fn(async () => 'OK');
  const redisEval = vi.fn(async () => 1);

  const opsUserInviteFindUnique = vi.fn();
  const opsUserInviteFindFirst = vi.fn(async (): Promise<unknown> => null);
  const opsUserInviteCreate = vi.fn();
  const opsUserInviteUpdate = vi.fn();
  const opsUserInviteUpdateMany = vi.fn(async () => ({ count: 1 }));
  const opsUserInviteFindMany = vi.fn();

  const userFindUnique = vi.fn();
  type MerchantAdminUserRow = {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    phone: string | null;
    isBanned: boolean;
    isVerified: boolean;
    bannedAt: Date | null;
    bannedReason: string | null;
    createdAt: Date;
    adminPermissionGrants: Array<{ permission: string }>;
  };
  const userFindMany = vi.fn(async (): Promise<MerchantAdminUserRow[]> => []);
  const userCount = vi.fn(async () => 0);
  const userUpdateMany = vi.fn(async () => ({ count: 1 }));

  const refreshTokenUpdateMany = vi.fn(async () => ({ count: 0 }));

  const opsUserFindUnique = vi.fn();
  const opsUserFindFirst = vi.fn(async () => null);
  const opsUserCreate = vi.fn();
  const opsUserUpdateMany = vi.fn(async () => ({ count: 1 }));

  const opsOtpChallengeFindUnique = vi.fn();
  const opsOtpChallengeCreate = vi.fn();
  const opsOtpChallengeUpdate = vi.fn();
  const opsOtpChallengeUpdateMany = vi.fn(async () => ({ count: 1 }));
  const opsOtpChallengeUpdateManyAndReturn = vi.fn(async (): Promise<unknown[]> => []);

  const opsConfigSecretFindMany = vi.fn(async () => []);
  const opsConfigSecretUpsert = vi.fn();

  const opsAuditLogFindFirst = vi.fn(async () => null);
  const opsAuditLogCreate = vi.fn(async () => ({}));

  const adminPermissionGrantDeleteMany = vi.fn(async () => ({ count: 1 }));
  const adminPermissionGrantCreateMany = vi.fn(async () => ({ count: 1 }));

  const prisma = {
      adminPermissionGrant: {
        findMany: vi.fn(async () => [{ permission: 'orders:read' }, { permission: 'orders:refund' }]),
        deleteMany: adminPermissionGrantDeleteMany,
        createMany: adminPermissionGrantCreateMany
      },
      adminUserInvite: { findUnique: vi.fn(async () => null) },
      user: {
        findUnique: userFindUnique,
        findMany: userFindMany,
        count: userCount,
        updateMany: userUpdateMany
      },
      refreshToken: {
        updateMany: refreshTokenUpdateMany
      },
      opsUserInvite: {
        findUnique: opsUserInviteFindUnique,
        findFirst: opsUserInviteFindFirst,
        create: opsUserInviteCreate,
        update: opsUserInviteUpdate,
        updateMany: opsUserInviteUpdateMany,
        findMany: opsUserInviteFindMany,
        count: vi.fn(async () => 0)
      },
      opsUser: {
        findUnique: opsUserFindUnique,
        findFirst: opsUserFindFirst,
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => 0),
        create: opsUserCreate,
        update: vi.fn(async () => ({})),
        updateMany: opsUserUpdateMany
      },
      opsOtpChallenge: {
        findUnique: opsOtpChallengeFindUnique,
        create: opsOtpChallengeCreate,
        update: opsOtpChallengeUpdate,
        updateMany: opsOtpChallengeUpdateMany,
        updateManyAndReturn: opsOtpChallengeUpdateManyAndReturn
      },
      opsConfigSecret: {
        findMany: opsConfigSecretFindMany,
        upsert: opsConfigSecretUpsert
      },
      opsAuditLog: {
        findFirst: opsAuditLogFindFirst,
        create: opsAuditLogCreate,
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => 0)
      },
      // Durable maintenance/load-shed state singleton — accessed by
      // setLoadShedModeDirect (writeMaintenanceState) and getLoadShedStatus
      // (readMaintenanceState). Default to "no row exists" so the service
      // initialises from the legacy 'normal' default.
      maintenanceState: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 }))
      }
  };
  // No rollback here; ops.service.transactions.integration covers that against Postgres.
  const transaction = vi.fn(async (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma));

  const fastify = {
    prisma: { ...prisma, $transaction: transaction },
    redis: {
      get: redisGet,
      set: redisSet,
      del: redisDel,
      multi() {
        return fakeCounterMulti(this);
      },
      incr: redisIncr,
      expire: redisExpire,
      eval: redisEval
    },
    queues: {
      notifications: {
        add: vi.fn(async () => undefined)
      },
      cartCleanup: {
        add: vi.fn(async () => undefined),
        getJob: vi.fn(async () => undefined),
        remove: vi.fn(async () => 1)
      }
    },
    log: {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
      fatal: vi.fn(),
      child: vi.fn(() => ({
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        trace: vi.fn(),
        fatal: vi.fn()
      }))
    }
  } as unknown as FastifyInstance;

  return {
    service: new OpsService(fastify),
    fastify,
    mocks: {
      redisSet,
      redisGet,
      redisDel,
      redisIncr,
      redisExpire,
      redisEval,
      opsUserInviteFindUnique,
      opsUserInviteFindFirst,
      opsUserInviteCreate,
      opsUserInviteUpdate,
      opsUserInviteUpdateMany,
      opsUserInviteFindMany,
      opsUserFindUnique,
      opsUserUpdateMany,
      userFindUnique,
      userFindMany,
      userCount,
      userUpdateMany,
      refreshTokenUpdateMany,
      opsUserFindFirst,
      opsUserCreate,
      opsOtpChallengeFindUnique,
      opsOtpChallengeCreate,
      opsOtpChallengeUpdate,
      opsOtpChallengeUpdateMany,
      opsOtpChallengeUpdateManyAndReturn,
      opsConfigSecretFindMany,
      opsConfigSecretUpsert,
      opsAuditLogFindFirst,
      opsAuditLogCreate,
      adminPermissionGrantDeleteMany,
      adminPermissionGrantCreateMany,
      transaction,
      notificationsAdd: (fastify as unknown as { queues: { notifications: { add: ReturnType<typeof vi.fn> } } }).queues.notifications.add
    }
  };
}

describe('OpsService cross-table email collision guards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OPS_DB_ENCRYPTION_KEY = 'test-ops-db-encryption-key';
    process.env.OPS_DB_ENCRYPTION_KEY_VERSION = '1';
  });

  it('createOpsInvite rejects when email is already a customer/admin User', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.userFindUnique.mockResolvedValueOnce({ id: 'customer_1', email: 'shared@example.com' });

    await expect(
      service.createOpsInvite({
        inviteEmail: 'shared@example.com',
        inviteName: 'Ops Person',
        permissions: ['OPS_READ'],
        ipAllowlist: [],
        setupBaseUrl: 'https://example.com',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/invites',
        method: 'POST'
      })
    ).rejects.toMatchObject({ statusCode: 409, code: ERROR_CODES.CONFLICT });

    expect(mocks.opsUserInviteCreate).not.toHaveBeenCalled();
  });

  it('createOpsInvite rejects deactivated merchant admin email with merchant-invite guidance', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.userFindUnique.mockResolvedValueOnce({
      role: 'ADMIN',
      isBanned: true
    });

    await expect(
      service.createOpsInvite({
        inviteEmail: 'merchant@example.com',
        inviteName: 'Ops Person',
        permissions: ['OPS_READ'],
        ipAllowlist: [],
        setupBaseUrl: 'https://example.com',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/invites',
        method: 'POST'
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: ERROR_CODES.CONFLICT,
      message: expect.stringContaining('merchant admin invite')
    });

    expect(mocks.opsUserInviteCreate).not.toHaveBeenCalled();
  });

  it('createOpsInvite rejects when email already exists as an OpsUser', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.userFindUnique.mockResolvedValueOnce(null);
    mocks.opsUserFindUnique.mockResolvedValueOnce({ id: 'ops_1', email: 'shared@example.com', isActive: true });

    await expect(
      service.createOpsInvite({
        inviteEmail: 'shared@example.com',
        inviteName: 'Ops Person',
        permissions: ['OPS_READ'],
        ipAllowlist: [],
        setupBaseUrl: 'https://example.com',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/invites',
        method: 'POST'
      })
    ).rejects.toMatchObject({ statusCode: 409, code: ERROR_CODES.CONFLICT });

    expect(mocks.opsUserInviteCreate).not.toHaveBeenCalled();
  });
});

describe('OpsService failcase coverage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubEnv('AUTH_DEV_BYPASS', 'false');
    process.env.OPS_DB_ENCRYPTION_KEY = 'test-ops-db-encryption-key';
    process.env.OPS_DB_ENCRYPTION_KEY_VERSION = '1';
  });

  it('consumeOpsInvite rejects expired invites and marks them EXPIRED_CLEANED', async () => {
    const { service, mocks } = createOpsServiceHarness();

    mocks.opsUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'ops@example.com',
      inviteName: 'Ops User',
      status: 'CREATED',
      expiresAt: new Date(Date.now() - 1_000),
      ipAllowlist: ['203.0.113.10/32'],
      permissions: ['OPS_READ']
    });

    await expect(
      service.consumeOpsInvite({
        inviteToken: 'expired-token',
        otp: '123456',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/invites/consume',
        method: 'POST'
      })
    ).rejects.toMatchObject({
      code: ERROR_CODES.TOKEN_EXPIRED,
      statusCode: 401
    });

    expect(mocks.opsUserInviteUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: 'EXPIRED_CLEANED' }
      })
    );
  });

  it('verifyEmailOtp marks challenge failed after max attempts', async () => {
    const { service, mocks } = createOpsServiceHarness();

    const expectedCodeHash = crypto.createHash('sha256').update('654321').digest('hex');
    mocks.opsOtpChallengeFindUnique.mockResolvedValue({
      id: 'challenge_1',
      opsUserId: 'ops_1',
      status: 'PENDING',
      codeHash: expectedCodeHash,
      expiresAt: new Date(Date.now() + 60_000),
      failedAttempts: 2
    });

    await expect(
      service.verifyEmailOtp({
        opsUserId: 'ops_1',
        challengeId: 'challenge_1',
        code: '123456',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/otp/verify',
        method: 'POST'
      })
    ).rejects.toMatchObject({
      code: ERROR_CODES.INVALID_CREDENTIALS,
      statusCode: 401
    });

    expect(mocks.opsOtpChallengeUpdateManyAndReturn).toHaveBeenCalledWith({
      where: { id: 'challenge_1', failedAttempts: { lt: 3 } },
      data: { failedAttempts: { increment: 1 } }
    });
    expect(mocks.opsOtpChallengeUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'FAILED' } }));
  });

  it('verifyEmailOtp accepts OTP input with non-digit separators', async () => {
    const { service, mocks } = createOpsServiceHarness();

    const expectedCodeHash = crypto.createHash('sha256').update('654321').digest('hex');
    mocks.opsOtpChallengeFindUnique.mockResolvedValue({
      id: 'challenge_spaced',
      opsUserId: 'ops_1',
      action: 'config-save',
      status: 'PENDING',
      codeHash: expectedCodeHash,
      expiresAt: new Date(Date.now() + 60_000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValue({ count: 1 });

    await expect(
      service.verifyEmailOtp({
        opsUserId: 'ops_1',
        challengeId: 'challenge_spaced',
        code: '654 321',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/config/save',
        method: 'POST'
      })
    ).resolves.toEqual({ verified: true });
  });

  it('verifyEmailOtp uses a code confirmed earlier once, and refuses it after that', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const challenge = {
      id: 'challenge_verified',
      opsUserId: 'ops_1',
      action: 'system-restart',
      targetId: null,
      status: 'VERIFIED',
      codeHash: hashOtp('654321'),
      consumedAt: null as Date | null,
      requestHash: null,
      expiresAt: new Date(Date.now() + 60_000),
      failedAttempts: 0
    };
    mocks.opsOtpChallengeFindUnique.mockImplementation(async () => ({ ...challenge }));
    const use = () =>
      service.verifyEmailOtp({
        opsUserId: 'ops_1',
        challengeId: 'challenge_verified',
        code: '654321',
        expectedAction: 'system-restart',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/system/restart',
        method: 'POST'
      });

    await expect(use()).resolves.toEqual({ verified: true });
    expect(mocks.opsOtpChallengeUpdateMany).toHaveBeenCalledWith({
      where: { id: 'challenge_verified', status: 'VERIFIED', consumedAt: null, failedAttempts: { lt: 3 }, opsUser: { isActive: true } },
      data: { status: 'VERIFIED', consumedAt: expect.any(Date) }
    });

    challenge.consumedAt = new Date();
    await expect(use()).rejects.toMatchObject({
      statusCode: 409,
      details: expect.objectContaining({ hintKey: 'ops_otp_challenge_not_pending', currentStatus: 'USED' })
    });
  });

  it('saveConfigDraft upserts only runtime overlay keys from contract', async () => {
    const { service, mocks } = createOpsServiceHarness();

    mocks.opsOtpChallengeFindUnique.mockResolvedValue({
      id: 'challenge_1',
      opsUserId: 'ops_1',
      action: 'config-save',
      codeHash: hashOtp('123456'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60_000),
      failedAttempts: 0
    });
    vi.spyOn(service, 'validateConfigDraft').mockResolvedValue({
      valid: true,
      domain: 'payments',
      checkedKeys: ['RAZORPAY_KEY_ID', 'DATABASE_URL'],
      errors: [],
      warnings: [],
      requiresRestart: true
    });

    mocks.opsConfigSecretUpsert.mockResolvedValue({});

    const result = await service.saveConfigDraft({
      opsUserId: 'ops_1',
      domain: 'payments',
      values: {
        RAZORPAY_KEY_ID: 'rzp_live_abc',
        DATABASE_URL: 'postgres://should-not-be-managed'
      },
      challengeId: 'challenge_1',
      otpCode: '123456',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/config/save',
      method: 'POST'
    });

    expect(mocks.opsConfigSecretUpsert).toHaveBeenCalledTimes(1);
    expect(result.savedKeys).toEqual(['RAZORPAY_KEY_ID']);
  });

  it('validateConfigDraft rejects bootstrap-only keys', async () => {
    const { service } = createOpsServiceHarness();

    const result = await service.validateConfigDraft({
      opsUserId: 'ops_1',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/config/validate',
      method: 'POST',
      domain: 'core',
      values: {
        DATABASE_URL: 'postgres://should-not-be-managed'
      }
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: 'DATABASE_URL',
        code: 'BOOTSTRAP_KEY_NOT_DB_APPLICABLE'
      })
    ]));
  });

  it('validateConfigDraft allows partial batch without unrelated required keys', async () => {
    const { service } = createOpsServiceHarness();

    const result = await service.validateConfigDraft({
      opsUserId: 'ops_1',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/config/validate',
      method: 'POST',
      domain: 'notifications',
      values: {
        NOTIFY_EMAIL_ENABLED: 'true'
      },
      skipAuditLog: true
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('validateConfigDraft allows saving a provider selector without full dependency set', async () => {
    const { service } = createOpsServiceHarness();

    const result = await service.validateConfigDraft({
      opsUserId: 'ops_1',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/config/validate',
      method: 'POST',
      domain: 'payments',
      values: {
        PAYMENT_PROVIDER: 'razorpay'
      },
      skipAuditLog: true
    });

    expect(result.valid).toBe(true);
    expect(result.errors).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'MISSING_REQUIRED_KEY' })])
    );
  });

  describe('validateConfigDraft checks number settings (N6-7)', () => {
    const errorsFor = async (key: string, value: string | number | null) => {
      const result = await createOpsServiceHarness().service.validateConfigDraft({
        opsUserId: 'ops_1',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/config/validate',
        method: 'POST',
        values: { [key]: value },
        skipAuditLog: true
      });
      return result.errors.map((error) => error.code);
    };
    // 0 has a meaning of its own for these: no cooldown, no clock difference allowed, no charge.
    const zeroAllowed = [
      'PAYMENT_CB_COOLDOWN_MS',
      'RAZORPAY_WEBHOOK_MAX_SKEW_SECONDS',
      'SHIPPING_NOTIFICATION_SURCHARGE_PAISE',
      'WHATSAPP_OTP_COST_PAISE'
    ];
    const numberKeys = OPS_CONFIG_OVERVIEW_GROUPS.flatMap((group) => group.items)
      .filter((item) => item.mutableViaOps && /_(MS|SECONDS|DAYS|THRESHOLD|PAISE)$/.test(item.key))
      .map((item) => item.key);

    it.each(numberKeys)('%s', async (key) => {
      for (const value of ['30s', '-1', '1.5', '1,000', 'forever']) {
        expect(await errorsFor(key, value), value).toEqual(['INVALID_NUMBER']);
      }
      for (const value of ['90', 90, ' 90 ', '', null]) {
        expect(await errorsFor(key, value), String(value)).toEqual([]);
      }
      expect(await errorsFor(key, '0')).toEqual(zeroAllowed.includes(key) ? [] : ['INVALID_NUMBER']);
    });
  });

  describe('validateConfigDraft refuses what startup refuses', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const validate = (values: Record<string, string | null>) =>
      createOpsServiceHarness().service.validateConfigDraft({
        opsUserId: 'ops_1',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/config/validate',
        method: 'POST',
        values,
        skipAuditLog: true
      });

    const allowlistKeys = [
      'TRUSTED_PROXY_ALLOWLIST_CIDR',
      'RAZORPAY_WEBHOOK_ALLOWLIST_CIDR',
      'SHIPPING_WEBHOOK_ALLOWLIST_CIDR'
    ];

    it.each(allowlistKeys)('an unreadable %s, in every profile', async (key) => {
      for (const nodeEnv of ['production', 'development']) {
        vi.stubEnv('NODE_ENV', nodeEnv);
        for (const value of ['10.0.0.0/99', '173.245.48.0/20;103.21.244.0/22', 'not-an-address']) {
          const result = await validate({ [key]: value });
          expect(result.valid, `${nodeEnv} ${value}`).toBe(false);
          expect(result.errors).toEqual([expect.objectContaining({ key, code: 'INVALID_IP_ALLOWLIST' })]);
        }
      }
    });

    it.each(allowlistKeys)('but accepts every %s that startup reads, an empty one included', async (key) => {
      vi.stubEnv('NODE_ENV', 'production');
      const readable = [
        '',
        null,
        ' ',
        ',',
        '10.0.0.1',
        '173.245.48.0/20, 103.21.244.0/22',
        '10.0.0.0/8 2400:cb00::/32\n127.0.0.1'
      ];
      for (const value of readable) {
        expect(await validate({ [key]: value }), String(value)).toMatchObject({ valid: true, errors: [] });
      }
    });

    it('is not stopped by values left over from settings that no longer exist', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('DELHIVERY_WEBHOOK_ALLOWLIST_CIDR', 'unused');
      vi.stubEnv('SHIPROCKET_WEBHOOK_MAX_SKEW_SECONDS', 'soon');
      expect(await validate({ SHIPPING_CB_FAILURE_THRESHOLD: '5' })).toMatchObject({ valid: true, errors: [] });
    });

    it.each([
      ['RESEND_API_KEY', 'not-a-key', 'INVALID_RESEND_API_KEY'],
      ['RESEND_FROM', 'wrong', 'INVALID_RESEND_FROM'],
      ['RESEND_FROM', 'Shop <orders@example>', 'INVALID_RESEND_FROM'],
      ['RESEND_FROM', 'Shop orders@example.com', 'INVALID_RESEND_FROM']
    ])('%s=%s, in every profile', async (key, value, code) => {
      for (const nodeEnv of ['production', 'development']) {
        vi.stubEnv('NODE_ENV', nodeEnv);
        const result = await validate({ [key]: value });
        expect(result.valid).toBe(false);
        expect(result.errors).toEqual([expect.objectContaining({ key, code })]);
      }
    });

    it.each(['R2_PUBLIC_BASE_URL', 'MEDIA_CDN_BASE_URL'])('a %s that is not an https:// address, in every profile', async (key) => {
      for (const nodeEnv of ['production', 'development']) {
        vi.stubEnv('NODE_ENV', nodeEnv);
        for (const value of ['cdn.store.in', 'http://cdn.store.in', '//cdn.store.in', 'https://', 'https://cdn store.in']) {
          const result = await validate({ [key]: value });
          expect(result.valid, `${nodeEnv} ${value}`).toBe(false);
          expect(result.errors).toEqual([expect.objectContaining({ key, code: 'INVALID_MEDIA_BASE_URL' })]);
        }
        for (const value of ['', null, 'https://cdn.store.in', ' https://cdn.store.in/images/ ']) {
          expect(await validate({ [key]: value }), String(value)).toMatchObject({ valid: true, errors: [] });
        }
      }
    });

    it.each([
      ['RESEND_API_KEY', 're_live_1234567890'],
      ['RESEND_FROM', 'orders@example.com'],
      ['RESEND_FROM', 'Example Shop <orders@mail.example.co.in>']
    ])('but accepts %s=%s, and says that sign-in codes depend on it', async (key, value) => {
      vi.stubEnv('NODE_ENV', 'production');
      const result = await validate({ [key]: value });
      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([expect.objectContaining({ key, code: 'SIGN_IN_EMAIL_DEPENDS_ON_THIS' })]);
    });

    it.each(['RESEND_API_KEY', 'RESEND_FROM'])('a cleared %s, unless the .env file has a value to go back to', async (key) => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv(key, '');
      expect((await validate({ [key]: '' })).errors).toEqual([expect.objectContaining({ key, code: 'NEEDED_FOR_SIGN_IN' })]);
      vi.stubEnv(key, key === 'RESEND_FROM' ? 'orders@example.com' : 're_from_env');
      expect((await validate({ [key]: null })).valid).toBe(true);
    });

    it.each([
      ['MEDIA_STORAGE_PROVIDER', 'local', 'LOCAL_MEDIA_IN_STRICT_PROFILE'],
      ['SMS_PROVIDER', 'noop', 'NOOP_BLOCKED_IN_STRICT_PROFILE']
    ])('%s=%s in production, but not in development', async (key, value, code) => {
      vi.stubEnv('NODE_ENV', 'production');
      const strict = await validate({ [key]: value });
      expect(strict.valid).toBe(false);
      expect(strict.errors).toEqual([expect.objectContaining({ key, code })]);
      expect((await validate({ [key]: '' })).valid).toBe(true);

      vi.stubEnv('NODE_ENV', 'development');
      expect((await validate({ [key]: value })).valid).toBe(true);
    });
  });

  it('getConfigOverview reports a required key that still holds a placeholder', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const { service } = createOpsServiceHarness();
      const strictHealth = async () =>
        (
          await service.getConfigOverview({
            opsUserId: 'ops_1',
            requestIp: '127.0.0.1',
            requestPath: '/api/v1/ops/config/overview',
            method: 'GET'
          })
        ).strictProfileHealth;

      vi.stubEnv('OPS_METRICS_TOKEN', 'replace_with_metrics_token');
      const withPlaceholder = await strictHealth();
      expect(withPlaceholder.noPlaceholdersInStrict).toBe(false);
      // Same list as /health/ready, which counts a placeholder as filled in.
      expect(withPlaceholder.missingRequiredKeysInStrict).not.toContain('OPS_METRICS_TOKEN');

      vi.stubEnv('OPS_METRICS_TOKEN', 'a-real-token');
      expect((await strictHealth()).noPlaceholdersInStrict).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('createOpsInvite fails fast when notification queue send fails', async () => {
    const { service, mocks } = createOpsServiceHarness();

    mocks.opsUserInviteCreate.mockResolvedValue({ id: 'invite_1' });
    mocks.notificationsAdd.mockRejectedValue(new Error('queue-down'));

    await expect(
      service.createOpsInvite({
        createdByOpsUserId: 'ops_1',
        inviteEmail: 'ops@example.com',
        inviteName: 'Ops User',
        permissions: ['OPS_READ'],
        ipAllowlist: ['203.0.113.10/32'],
        setupBaseUrl: 'https://client.com',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/invites',
        method: 'POST'
      })
    ).rejects.toThrow('queue-down');

    expect(mocks.opsUserInviteUpdate).not.toHaveBeenCalled();
    // Otherwise the unsent invite would refuse the operator's next attempt for that address.
    expect(mocks.opsUserInviteUpdateMany).toHaveBeenCalledWith({
      where: { id: 'invite_1', status: 'CREATED' },
      data: { status: 'CANCELLED' }
    });
  });

  it('cleanupExpiredInvites bootstraps system audit actor when invite creator missing', async () => {
    const { service, mocks } = createOpsServiceHarness();

    mocks.opsUserInviteFindMany.mockResolvedValue([
      {
        id: 'invite_1',
        inviteEmail: 'ops@example.com',
        createdByOpsUserId: null
      }
    ]);

    mocks.opsUserFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'ops_system_1', email: 'ops-system@local.internal' });

    mocks.opsUserCreate.mockResolvedValue({ id: 'ops_system_1' });

    await service.cleanupExpiredInvites({
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/invites/cleanup-expired',
      method: 'POST'
    });

    // The row only stands in the audit log; it is not an operator.
    expect(mocks.opsUserCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ email: 'ops-system@local.internal', isActive: false })
    });
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          opsUserId: 'ops_system_1',
          actionType: 'INVITE_EXPIRED_CLEANED'
        })
      })
    );
  });

  it('createOpsInvite resolves concurrent ops-system actor creation race safely', async () => {
    const { service, mocks } = createOpsServiceHarness();

    mocks.opsUserFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'ops_system_existing' });
    mocks.opsUserCreate.mockRejectedValueOnce(new Error('unique constraint violation'));
    mocks.opsUserInviteCreate.mockResolvedValueOnce({
      id: 'invite_1',
      inviteEmail: 'ops@example.com',
      inviteName: 'Ops User',
      inviteTokenHash: 'hash',
      setupBaseUrl: 'https://example.com',
      status: 'CREATED',
      permissions: ['OPS_READ'],
      ipAllowlist: ['127.0.0.1/32'],
      expiresAt: new Date(Date.now() + 60_000),
      createdByOpsUserId: null
    });
    mocks.opsUserInviteUpdate.mockResolvedValueOnce({
      id: 'invite_1',
      inviteEmail: 'ops@example.com',
      inviteName: 'Ops User',
      inviteTokenHash: 'hash',
      setupBaseUrl: 'https://example.com',
      status: 'EMAIL_SENT',
      permissions: ['OPS_READ'],
      ipAllowlist: ['127.0.0.1/32'],
      expiresAt: new Date(Date.now() + 60_000),
      createdByOpsUserId: null
    });

    await service.createOpsInvite({
      inviteEmail: 'ops@example.com',
      inviteName: 'Ops User',
      setupBaseUrl: 'https://example.com',
      permissions: ['OPS_READ'],
      ipAllowlist: ['127.0.0.1/32'],
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/invites',
      method: 'POST'
    });

    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          opsUserId: 'ops_system_existing',
          actionType: 'INVITE_CREATED'
        })
      })
    );
  });

  it('withOpsAuditChainLock releases lock after successful execution', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const maybeWithOpsAuditChainLock = Reflect.get(service as object, 'withOpsAuditChainLock');
    if (typeof maybeWithOpsAuditChainLock !== 'function') {
      throw new Error('withOpsAuditChainLock is not available');
    }
    const withOpsAuditChainLock = (
      maybeWithOpsAuditChainLock as (this: OpsService, fn: () => Promise<unknown>) => Promise<unknown>
    ).bind(service) as <T>(fn: () => Promise<T>) => Promise<T>;

    const result = await withOpsAuditChainLock(async () => 'ok');

    expect(result).toBe('ok');
    expect(mocks.redisSet).toHaveBeenCalled();
    expect(mocks.redisEval).toHaveBeenCalled();
  });

  it('listOpsUsers returns paginated ops users', async () => {
    const { service, fastify } = createOpsServiceHarness();
    const opsUsersFindMany = (fastify as unknown as { prisma: { opsUser: { findMany: ReturnType<typeof vi.fn> } } }).prisma.opsUser.findMany;
    const opsUsersCount = (fastify as unknown as { prisma: { opsUser: { count: ReturnType<typeof vi.fn> } } }).prisma.opsUser.count;
    opsUsersFindMany.mockResolvedValueOnce([{
      id: 'ops_1',
      email: 'ops@example.com',
      name: 'Ops User',
      permissions: ['OPS_READ'],
      isActive: true,
      ipAllowlist: ['127.0.0.1/32'],
      lastLoginAt: null,
      createdAt: new Date('2024-01-01')
    }]);
    opsUsersCount.mockResolvedValueOnce(1);

    const result = await service.listOpsUsers({ page: 1, limit: 10 });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.email).toBe('ops@example.com');
    expect(result.total).toBe(1);
    expect(result.page).toBe(1);
    expect(result.limit).toBe(10);
  });

  it('listOpsUsers leaves the audit placeholder out, with and without the active filter', async () => {
    const { service, fastify } = createOpsServiceHarness();
    const { findMany, count } = (
      fastify as unknown as { prisma: { opsUser: Record<'findMany' | 'count', ReturnType<typeof vi.fn>> } }
    ).prisma.opsUser;

    await service.listOpsUsers({});
    await service.listOpsUsers({ isActive: true });

    const email = { not: 'ops-system@local.internal' };
    for (const read of [findMany, count]) {
      expect(read).toHaveBeenNthCalledWith(1, expect.objectContaining({ where: { email } }));
      expect(read).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: { email, isActive: true } }));
    }
  });

  it('deactivateOpsUser rejects self-deactivation', async () => {
    const { service, mocks } = createOpsServiceHarness();
    // Mock verifyEmailOtp to succeed before self-deactivation check
    mocks.opsOtpChallengeFindUnique.mockResolvedValueOnce({
      id: 'challenge_1',
      opsUserId: 'ops_1',
      action: 'user-deactivate',
      codeHash: hashOtp('123456'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValueOnce({ count: 1 });

    await expect(
      service.deactivateOpsUser({
        targetOpsUserId: 'ops_1',
        requestorOpsUserId: 'ops_1',
        reason: 'test',
        challengeId: 'challenge_1',
        otpCode: '123456',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/users/ops_1/deactivate',
        method: 'POST'
      })
    ).rejects.toMatchObject({ statusCode: 403, code: ERROR_CODES.FORBIDDEN });
  });

  it('deactivateOpsUser deactivates target and writes audit log', async () => {
    const { service, mocks } = createOpsServiceHarness();
    // Mock verifyEmailOtp
    mocks.opsOtpChallengeFindUnique.mockResolvedValueOnce({
      id: 'challenge_1',
      opsUserId: 'ops_requestor',
      action: 'user-deactivate',
      codeHash: hashOtp('123456'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.opsUserFindUnique.mockResolvedValueOnce({
      id: 'ops_target',
      email: 'target@example.com',
      name: 'Target',
      isActive: true,
      permissions: ['OPS_READ']
    });

    const result = await service.deactivateOpsUser({
      targetOpsUserId: 'ops_target',
      requestorOpsUserId: 'ops_requestor',
      reason: 'Security incident',
      challengeId: 'challenge_1',
      otpCode: '123456',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/users/ops_target/deactivate',
      method: 'POST'
    });

    expect(result).toEqual({ opsUserId: 'ops_target', deactivated: true });
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ actionType: 'USER_DEACTIVATED' })
      })
    );
  });

  it('listMerchantAdminUsers returns paginated merchant admins', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.userFindMany.mockResolvedValueOnce([{
      id: 'admin_1',
      email: 'merchant@example.com',
      firstName: 'Merchant',
      lastName: 'Admin',
      phone: null,
      isBanned: false,
      isVerified: true,
      bannedAt: null,
      bannedReason: null,
      createdAt: new Date('2024-01-01'),
      adminPermissionGrants: [{ permission: 'orders:read' }]
    }]);
    mocks.userCount.mockResolvedValueOnce(1);

    const result = await service.listMerchantAdminUsers({ page: 1, limit: 10 });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.email).toBe('merchant@example.com');
    expect(result.items[0]!.isActive).toBe(true);
    expect(result.items[0]!.permissions).toEqual(['orders:read']);
  });

  it('deactivateMerchantAdminUser deactivates admin and revokes refresh tokens', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.opsOtpChallengeFindUnique.mockResolvedValueOnce({
      id: 'challenge_1',
      opsUserId: 'ops_requestor',
      action: 'admin-user-deactivate',
      codeHash: hashOtp('123456'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.userFindUnique.mockResolvedValueOnce({
      id: 'admin_target',
      email: 'merchant@example.com',
      role: 'ADMIN',
      isBanned: false,
      firstName: 'Merchant',
      lastName: 'Admin'
    });

    const result = await service.deactivateMerchantAdminUser({
      targetAdminUserId: 'admin_target',
      requestorOpsUserId: 'ops_requestor',
      reason: 'Offboarding contractor',
      challengeId: 'challenge_1',
      otpCode: '123456',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/admin-users/admin_target/deactivate',
      method: 'POST'
    });

    expect(result).toEqual({ adminUserId: 'admin_target', deactivated: true });
    expect(mocks.userUpdateMany).toHaveBeenCalled();
    expect(mocks.refreshTokenUpdateMany).toHaveBeenCalled();
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actionType: 'USER_DEACTIVATED',
          summary: expect.objectContaining({ targetType: 'merchant_admin' })
        })
      })
    );
  });

  it('requestLoginOtp returns generic message for unknown email (anti-enumeration)', async () => {
    const { service, mocks } = createOpsServiceHarness();
    // First call: email lookup → not found. Second call: system user lookup → not found.
    mocks.opsUserFindUnique.mockResolvedValue(null);
    // resolveAuditActorOpsUserId will try to create the system actor on first bootstrap.
    mocks.opsUserCreate.mockResolvedValueOnce({ id: 'sys_actor' });

    const result = await service.requestLoginOtp({ email: 'unknown@example.com', requestIp: '127.0.0.1' });

    expect(result.message).toMatch(/OTP has been sent/);
    expect(mocks.notificationsAdd).not.toHaveBeenCalled();
  });

  it('requestLoginOtp sends OTP email for valid active ops user', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.opsUserFindUnique.mockResolvedValueOnce({
      id: 'ops_1',
      email: 'ops@example.com',
      name: 'Ops User',
      isActive: true
    });
    mocks.redisSet.mockResolvedValue('OK');

    const result = await service.requestLoginOtp({ email: 'ops@example.com', requestIp: '127.0.0.1' });

    expect(result.message).toMatch(/OTP has been sent/);
    expect(mocks.notificationsAdd).toHaveBeenCalledWith(
      'send-email',
      expect.objectContaining({ to: 'ops@example.com', template: 'OpsActionOtp' }),
      expect.any(Object)
    );
  });

  it('verifyLoginOtp throws on unknown or expired OTP', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.redisGet.mockResolvedValueOnce(null);

    await expect(
      service.verifyLoginOtp({
        email: 'ops@example.com',
        otp: '123456',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/auth/login/verify-otp',
        method: 'POST'
      })
    ).rejects.toMatchObject({ statusCode: 401, code: ERROR_CODES.INVALID_CREDENTIALS });
  });

  it('verifyLoginOtp issues session token on correct OTP', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const otp = '654321';
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
    mocks.redisGet.mockResolvedValueOnce(`ops_1||${otpHash}`);
    mocks.opsUserFindUnique.mockResolvedValueOnce({
      id: 'ops_1',
      email: 'ops@example.com',
      name: 'Ops User',
      permissions: ['OPS_READ'],
      isActive: true,
      ipAllowlist: []
    });
    mocks.redisSet.mockResolvedValue('OK');

    const result = await service.verifyLoginOtp({
      email: 'ops@example.com',
      otp,
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/auth/login/verify-otp',
      method: 'POST'
    });

    expect(result.sessionToken).toMatch(/^opssess_/);
    expect(result.opsUserId).toBe('ops_1');
    expect(result.email).toBe('ops@example.com');
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ actionType: 'OPS_USER_LOGGED_IN' })
      })
    );
  });

  it('verifyLoginOtp does not widen a stored read-only permission set', async () => {
    const { service, fastify, mocks } = createOpsServiceHarness();
    const opsUserUpdate = (fastify as unknown as {
      prisma: { opsUser: { update: ReturnType<typeof vi.fn> } };
    }).prisma.opsUser.update;
    const otp = '654321';
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
    mocks.redisGet.mockResolvedValueOnce(`ops_1||${otpHash}`);
    mocks.opsUserFindUnique.mockResolvedValueOnce({
      id: 'ops_1',
      email: 'ops@example.com',
      name: 'Ops User',
      permissions: ['OPS_READ'],
      isActive: true,
      ipAllowlist: []
    });
    mocks.redisSet.mockResolvedValue('OK');

    const result = await service.verifyLoginOtp({
      email: 'ops@example.com',
      otp,
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/auth/login/verify-otp',
      method: 'POST'
    });

    // The session must carry exactly the stored grant...
    expect(result.permissions).toEqual(['OPS_READ']);
    // ...and login must never write a widened set back to the row.
    expect(opsUserUpdate).not.toHaveBeenCalled();
  });

  it('verifyLoginOtp degrades an empty stored permission set to read-only without writing back', async () => {
    const { service, fastify, mocks } = createOpsServiceHarness();
    const opsUserUpdate = (fastify as unknown as {
      prisma: { opsUser: { update: ReturnType<typeof vi.fn> } };
    }).prisma.opsUser.update;
    const otp = '654321';
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
    mocks.redisGet.mockResolvedValueOnce(`ops_1||${otpHash}`);
    mocks.opsUserFindUnique.mockResolvedValueOnce({
      id: 'ops_1',
      email: 'ops@example.com',
      name: 'Ops User',
      permissions: [],
      isActive: true,
      ipAllowlist: []
    });
    mocks.redisSet.mockResolvedValue('OK');

    const result = await service.verifyLoginOtp({
      email: 'ops@example.com',
      otp,
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/auth/login/verify-otp',
      method: 'POST'
    });

    expect(result.permissions).toEqual(['OPS_READ']);
    expect(opsUserUpdate).not.toHaveBeenCalled();
  });

  it('scheduleRestart queues job in cartCleanup and writes audit log', async () => {
    const { service, fastify, mocks } = createOpsServiceHarness();
    const cartCleanupAdd = (fastify as unknown as { queues: { cartCleanup: { add: ReturnType<typeof vi.fn> } } }).queues.cartCleanup.add;
    // Mock verifyEmailOtp
    mocks.opsOtpChallengeFindUnique.mockResolvedValueOnce({
      id: 'challenge_1',
      opsUserId: 'ops_1',
      action: 'system-restart',
      codeHash: hashOtp('123456'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValueOnce({ count: 1 });

    const result = await service.scheduleRestart({
      opsUserId: 'ops_1',
      delayMinutes: 5,
      challengeId: 'challenge_1',
      otpCode: '123456',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/system/restart',
      method: 'POST'
    });

    expect(result.jobId).toMatch(/^ops-restart-/);
    expect(result.scheduledFor).toBeTruthy();
    expect(cartCleanupAdd).toHaveBeenCalledWith(
      'scheduled-process-restart',
      expect.objectContaining({ requestedBy: 'ops_1' }),
      // One attempt: BullMQ retrying this job would restart the platform again.
      expect.objectContaining({ delay: 5 * 60_000, attempts: 1 })
    );
    // Nothing is shed while the restart is only scheduled; it can be a day away.
    expect(mocks.redisSet).not.toHaveBeenCalledWith('ops:load_shed:mode', expect.anything());
    const { maintenanceState } = (fastify as unknown as {
      prisma: { maintenanceState: { upsert: ReturnType<typeof vi.fn>; updateMany: ReturnType<typeof vi.fn> } };
    }).prisma;
    expect(maintenanceState.upsert).not.toHaveBeenCalled();
    expect(maintenanceState.updateMany).not.toHaveBeenCalled();
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ actionType: 'CONTAINER_RESTART' })
      })
    );
  });

  it('scheduleRestart wraps enqueue failure in structured AppError', async () => {
    const { service, fastify, mocks } = createOpsServiceHarness();
    const cartCleanupAdd = (fastify as unknown as { queues: { cartCleanup: { add: ReturnType<typeof vi.fn> } } }).queues.cartCleanup.add;
    cartCleanupAdd.mockRejectedValueOnce(new Error('Redis ECONNREFUSED'));
    mocks.opsOtpChallengeFindUnique.mockResolvedValueOnce({
      id: 'challenge_2',
      opsUserId: 'ops_1',
      action: 'system-restart',
      codeHash: hashOtp('654321'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValueOnce({ count: 1 });

    const alertSpy = vi.spyOn(alertModule, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    afterEach(() => vi.restoreAllMocks());

    await expect(
      service.scheduleRestart({
        opsUserId: 'ops_1',
        delayMinutes: 0,
        challengeId: 'challenge_2',
        otpCode: '654321',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/system/restart',
        method: 'POST'
      })
    ).rejects.toMatchObject({
      code: ERROR_CODES.INTERNAL_ERROR,
      statusCode: 503,
      details: expect.objectContaining({
        hintKey: 'ops_restart_enqueue_failed',
        retryable: true
      })
    });

    expect(alertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        failureStage: 'QUEUE_ENQUEUE',
        template: 'ScheduledRestartEnqueue',
        queueName: 'cart-cleanup'
      })
    );
  });

  it('createOpsInvite rejects when active invite already exists for email (Gap 8)', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.userFindUnique.mockResolvedValueOnce(null);
    mocks.opsUserFindUnique.mockResolvedValueOnce(null);
    mocks.opsUserInviteFindFirst.mockResolvedValueOnce({
      id: 'existing_invite',
      inviteEmail: 'ops@example.com',
      status: 'CREATED'
    });

    await expect(
      service.createOpsInvite({
        inviteEmail: 'ops@example.com',
        inviteName: 'Ops Person',
        permissions: ['OPS_READ'],
        ipAllowlist: [],
        setupBaseUrl: 'https://example.com',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/invites',
        method: 'POST'
      })
    ).rejects.toMatchObject({ statusCode: 409, code: ERROR_CODES.CONFLICT });

    expect(mocks.opsUserInviteCreate).not.toHaveBeenCalled();
  });

  const inviteInput = {
    inviteEmail: 'ops@example.com',
    inviteName: 'Ops Person',
    permissions: ['OPS_READ' as const],
    ipAllowlist: [],
    setupBaseUrl: 'https://example.com',
    requestIp: '127.0.0.1',
    requestPath: '/api/v1/ops/invites',
    method: 'POST'
  };

  it('createOpsInvite only counts an unexpired invite as active', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.userFindUnique.mockResolvedValue(null);
    mocks.opsUserFindUnique.mockResolvedValue(null);
    mocks.opsUserInviteCreate.mockResolvedValue({ id: 'invite_new' });
    const expired = { id: 'invite_old', status: 'EMAIL_SENT', expiresAt: new Date(Date.now() - 1_000) };
    (mocks.opsUserInviteFindFirst as Mock).mockImplementation(
      async ({ where }: { where: { expiresAt?: { gt: Date } } }) =>
        where.expiresAt && expired.expiresAt <= where.expiresAt.gt ? null : expired
    );

    await service.createOpsInvite({ ...inviteInput, createdByOpsUserId: 'ops_1' });

    expect(mocks.opsUserInviteCreate).toHaveBeenCalledTimes(1);
  });

  it('sendInviteSetupOtp reports when the code itself expires, not the invite', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.userFindUnique.mockResolvedValue(null);
    mocks.opsUserFindUnique.mockResolvedValue(null);
    const sendWithInviteLeft = async (minutes: number) => {
      mocks.opsUserInviteFindUnique.mockResolvedValue({
        id: 'invite_1',
        inviteEmail: 'ops@example.com',
        status: 'EMAIL_SENT',
        expiresAt: new Date(Date.now() + minutes * 60_000)
      });
      const { expiresAt } = await service.sendInviteSetupOtp({ inviteToken: 't', name: 'Ops Person' });
      expect(mocks.notificationsAdd.mock.lastCall?.[1].data.expiresAt).toBe(expiresAt);
      return (new Date(expiresAt).getTime() - Date.now()) / 60_000;
    };

    expect(await sendWithInviteLeft(10)).toBeCloseTo(5, 0);
    expect(await sendWithInviteLeft(2)).toBeCloseTo(2, 0);
  });

  describe('a mobile number another operator already has', () => {
    function phoneHarness() {
      const harness = createOpsServiceHarness();
      const { mocks } = harness;
      mocks.userFindUnique.mockResolvedValue(null);
      mocks.opsUserFindUnique.mockResolvedValue(null);
      mocks.opsUserInviteFindUnique.mockResolvedValue({
        id: 'invite_1',
        inviteEmail: 'ops@example.com',
        status: 'EMAIL_SENT',
        expiresAt: new Date(Date.now() + 600_000)
      });
      (mocks.opsUserFindFirst as Mock).mockImplementation(async ({ where }: { where: { phone: string | { in: string[] } } }) => {
        const wanted = typeof where.phone === 'string' ? [where.phone] : where.phone.in;
        return wanted.includes('9876543210') ? { id: 'ops_other' } : null;
      });
      return harness;
    }

    it.each(['9876543210', '+919876543210', '09876543210'])('is refused however it is typed: %s', async (phone) => {
      const { service } = phoneHarness();
      await expect(service.sendInviteSetupOtp({ inviteToken: 't', name: 'Ops Person', phone })).rejects.toMatchObject({
        statusCode: 409
      });
    });

    it('is refused when the invite is accepted, too', async () => {
      const { service, mocks } = phoneHarness();
      mocks.redisGet.mockImplementation(async (key: string) => {
        if (key.includes('payload')) return JSON.stringify({ name: 'Ops Person', phone: '+919876543210' });
        return key.includes('attempts') ? null : hashOtp('123456');
      });
      await expect(
        service.consumeOpsInvite({ inviteToken: 't', otp: '123456', requestIp: '127.0.0.1', requestPath: '/', method: 'POST' })
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(mocks.opsUserCreate).not.toHaveBeenCalled();
    });

    it('a free number is kept in its one spelling', async () => {
      const { service, mocks } = phoneHarness();
      await service.sendInviteSetupOtp({ inviteToken: 't', name: 'Ops Person', phone: '+91 98765 00000' });
      const payload = (mocks.redisSet.mock.calls as unknown as string[][]).find(([key]) => key?.includes('payload'));
      expect(JSON.parse(payload![1]!)).toMatchObject({ phone: '9876500000' });
    });
  });

  describe('inviting a deactivated operator again', () => {
    const operator = (isActive: boolean) => ({
      id: 'ops_7',
      email: 'ops@example.com',
      name: 'Old Name',
      phone: '9876543210',
      permissions: ['OPS_READ', 'OPS_WRITE'],
      ipAllowlist: [],
      isActive
    });
    const consumeInput = {
      inviteToken: 'token',
      otp: '123456',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/invites/consume',
      method: 'POST'
    };

    function harnessFor(isActive: boolean) {
      const harness = createOpsServiceHarness();
      const { mocks, fastify } = harness;
      mocks.userFindUnique.mockResolvedValue(null);
      mocks.opsUserFindUnique.mockImplementation(async () => operator(isActive));
      mocks.opsUserInviteCreate.mockResolvedValue({ id: 'invite_1' });
      mocks.opsUserInviteFindUnique.mockResolvedValue({
        id: 'invite_1',
        inviteEmail: 'ops@example.com',
        status: 'EMAIL_SENT',
        expiresAt: new Date(Date.now() + 600_000),
        ipAllowlist: ['203.0.113.10/32'],
        permissions: ['OPS_READ']
      });
      // The session of ops_7 is from before the deactivation; ops_8 is somebody else.
      const stored = new Map<string, string>([
        ['ops:browser-session:old', JSON.stringify({ opsUserId: 'ops_7', permissions: ['OPS_READ', 'OPS_WRITE'] })],
        ['ops:browser-session:other', JSON.stringify({ opsUserId: 'ops_8', permissions: ['OPS_READ'] })]
      ]);
      mocks.redisGet.mockImplementation(async (key: string) => {
        if (stored.has(key)) return stored.get(key);
        if (key.includes('payload')) return JSON.stringify({ name: 'New Name', phone: '9876543210' });
        return hashOtp('123456');
      });
      (mocks.redisDel as Mock).mockImplementation(async (...keys: string[]) => {
        keys.forEach((key) => stored.delete(key));
        return keys.length;
      });
      (fastify.redis as unknown as { scan: unknown }).scan = vi.fn(async (cursor: string) =>
        cursor === '0' ? ['7', ['ops:browser-session:other']] : ['0', ['ops:browser-session:old']]
      );
      return { ...harness, stored };
    }

    it('sends the invite and leaves the account deactivated until it is accepted', async () => {
      const { service, mocks } = harnessFor(false);
      await service.createOpsInvite(inviteInput);
      await service.sendInviteSetupOtp({ inviteToken: 'token', name: 'New Name' });
      expect(mocks.opsUserInviteCreate).toHaveBeenCalledTimes(1);
      expect(mocks.opsUserUpdateMany).not.toHaveBeenCalled();
    });

    it('reactivates the same account with what the new invite grants, and no old session', async () => {
      const { service, mocks, stored } = harnessFor(false);
      (mocks.opsUserFindFirst as Mock).mockResolvedValue({ id: 'ops_7' });
      (mocks.opsUserUpdateMany as Mock).mockImplementation(async () => {
        expect([...stored.keys()]).toEqual(['ops:browser-session:other']);
        return { count: 1 };
      });

      await expect(service.consumeOpsInvite(consumeInput)).resolves.toEqual({
        opsUserId: 'ops_7',
        email: 'ops@example.com',
        name: 'New Name',
        permissions: ['OPS_READ']
      });

      expect(mocks.opsUserUpdateMany).toHaveBeenCalledWith({
        where: { id: 'ops_7', isActive: false },
        data: {
          isActive: true,
          name: 'New Name',
          phone: '9876543210',
          ipAllowlist: ['203.0.113.10/32'],
          permissions: ['OPS_READ']
        }
      });
      expect(mocks.opsUserCreate).not.toHaveBeenCalled();
    });

    it('does not reactivate an account whose old sessions could not be removed', async () => {
      const { service, mocks, fastify } = harnessFor(false);
      (fastify.redis as unknown as { scan: Mock }).scan.mockRejectedValue(new Error('redis down'));
      await expect(service.consumeOpsInvite(consumeInput)).rejects.toThrow('redis down');
      expect(mocks.opsUserUpdateMany).not.toHaveBeenCalled();
    });

    it('counts simultaneous attempts', async () => {
      const { service, mocks, stored } = harnessFor(false);
      const read = mocks.redisGet.getMockImplementation() as (key: string) => Promise<string | null>;
      mocks.redisGet.mockImplementation(async (key: string) =>
        key.includes('attempts') ? (stored.get(key) ?? null) : read(key)
      );
      (mocks.redisIncr as Mock).mockImplementation(async (key: string) => {
        stored.set(key, String(Number(stored.get(key) ?? '0') + 1));
        return Number(stored.get(key));
      });
      const wrong = Array.from({ length: 3 }, () =>
        service.consumeOpsInvite({ ...consumeInput, otp: '000000' }).catch(() => undefined)
      );
      await expect(service.consumeOpsInvite(consumeInput)).rejects.toMatchObject({ statusCode: 401 });
      await Promise.all(wrong);
      expect(mocks.opsUserUpdateMany).not.toHaveBeenCalled();
    });

    it('refuses an active operator at every step', async () => {
      const { service, mocks } = harnessFor(true);
      const conflict = { statusCode: 409, code: ERROR_CODES.CONFLICT };
      await expect(service.createOpsInvite(inviteInput)).rejects.toMatchObject(conflict);
      await expect(service.sendInviteSetupOtp({ inviteToken: 'token', name: 'N' })).rejects.toMatchObject(conflict);
      await expect(service.consumeOpsInvite(consumeInput)).rejects.toMatchObject(conflict);
      expect(mocks.opsUserUpdateMany).not.toHaveBeenCalled();
      expect(mocks.opsUserCreate).not.toHaveBeenCalled();
    });
  });

  it('rejects createOpsInvite when setupBaseUrl points to loopback (SSRF guard)', async () => {
    const { service, mocks } = createOpsServiceHarness();

    await expect(
      service.createOpsInvite({
        inviteEmail: 'ops@example.com',
        inviteName: 'Ops Person',
        permissions: ['OPS_READ'],
        ipAllowlist: [],
        setupBaseUrl: 'https://127.0.0.1',
        requestIp: '127.0.0.1',
        requestPath: '/api/v1/ops/invites',
        method: 'POST'
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('not permitted')
    });

    expect(mocks.opsUserInviteCreate).not.toHaveBeenCalled();
  });

  it('cleanupExpiredInvites attributes audit log to actorOpsUserId when provided (Gap 2)', async () => {
    const { service, mocks } = createOpsServiceHarness();

    mocks.opsUserInviteFindMany.mockResolvedValue([
      { id: 'invite_a', inviteEmail: 'old@example.com', createdByOpsUserId: 'some_creator' }
    ]);
    mocks.opsUserFindUnique.mockResolvedValueOnce({ id: 'ops_actor', email: 'actor@example.com' });

    await service.cleanupExpiredInvites({
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/invites/cleanup-expired',
      method: 'POST',
      actorOpsUserId: 'ops_actor'
    });

    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          opsUserId: 'ops_actor',
          actionType: 'INVITE_EXPIRED_CLEANED'
        })
      })
    );
  });

  it('requestLoginOtp writes FAILED audit log for unknown email without leaking info (Gap 3)', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.opsUserFindUnique.mockResolvedValueOnce(null);
    mocks.opsUserCreate.mockResolvedValueOnce({ id: 'sys_actor' });

    const result = await service.requestLoginOtp({ email: 'ghost@example.com', requestIp: '10.0.0.1' });

    expect(result.message).toMatch(/OTP has been sent/);
    expect(mocks.notificationsAdd).not.toHaveBeenCalled();
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actionType: 'OTP_CHALLENGE_REQUESTED',
          actionStatus: 'FAILED'
        })
      })
    );
  });

  it('requestLoginOtp writes EXECUTED audit log for valid active ops user (Gap 3)', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.opsUserFindUnique.mockResolvedValueOnce({
      id: 'ops_1',
      email: 'ops@example.com',
      name: 'Ops User',
      isActive: true
    });
    mocks.redisSet.mockResolvedValue('OK');

    await service.requestLoginOtp({ email: 'ops@example.com', requestIp: '10.0.0.1' });

    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          opsUserId: 'ops_1',
          actionType: 'OTP_CHALLENGE_REQUESTED',
          actionStatus: 'EXECUTED'
        })
      })
    );
  });

  it('verifyLoginOtp session payload does NOT include ip field (Gap 1)', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const otp = '999888';
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
    mocks.redisGet.mockResolvedValueOnce(`ops_1||${otpHash}`);
    mocks.opsUserFindUnique.mockResolvedValueOnce({
      id: 'ops_1',
      email: 'ops@example.com',
      name: 'Ops User',
      permissions: ['OPS_READ'],
      isActive: true,
      ipAllowlist: []
    });
    mocks.redisSet.mockResolvedValue('OK');

    await service.verifyLoginOtp({
      email: 'ops@example.com',
      otp,
      requestIp: '10.0.0.1',
      requestPath: '/api/v1/ops/auth/login/verify-otp',
      method: 'POST'
    });

    const setCall = mocks.redisSet.mock.calls.find(
      (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).startsWith('ops:browser-session:')
    ) as [string, string, ...unknown[]] | undefined;
    expect(setCall).toBeDefined();
    const sessionPayload = JSON.parse(setCall![1]) as Record<string, unknown>;
    expect(sessionPayload).not.toHaveProperty('ip');
    expect(sessionPayload).toHaveProperty('opsUserId', 'ops_1');
    expect(sessionPayload).toHaveProperty('email', 'ops@example.com');
  });

  it('withOpsAuditChainLock fails fast when lock cannot be acquired within timeout window', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const maybeWithOpsAuditChainLock = Reflect.get(service as object, 'withOpsAuditChainLock');
    if (typeof maybeWithOpsAuditChainLock !== 'function') {
      throw new Error('withOpsAuditChainLock is not available');
    }
    const withOpsAuditChainLock = (
      maybeWithOpsAuditChainLock as (this: OpsService, fn: () => Promise<unknown>) => Promise<unknown>
    ).bind(service) as <T>(fn: () => Promise<T>) => Promise<T>;

    mocks.redisSet.mockResolvedValue(undefined as unknown as string);
    vi.spyOn(Date, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValue(2_001);

    await expect(withOpsAuditChainLock(async () => 'never')).rejects.toMatchObject({
      message: 'Timed out acquiring ops audit chain lock',
      statusCode: 503,
      code: 'INTERNAL_ERROR'
    });
    expect(mocks.redisEval).not.toHaveBeenCalled();
  });

  it('revokeOpsInvite revokes pending invite after OTP verification', async () => {
    const { service, mocks } = createOpsServiceHarness();
    // Mock verifyEmailOtp
    mocks.opsOtpChallengeFindUnique.mockResolvedValueOnce({
      id: 'challenge_1',
      opsUserId: 'ops_1',
      action: 'invite-revoke',
      codeHash: hashOtp('123456'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.opsUserInviteFindUnique.mockResolvedValueOnce({
      id: 'invite_1',
      inviteEmail: 'newops@example.com',
      status: 'CREATED',
      expiresAt: new Date(Date.now() + 600000)
    });
    mocks.opsUserInviteUpdateMany.mockResolvedValueOnce({ count: 1 });

    const result = await service.revokeOpsInvite({
      inviteId: 'invite_1',
      revokerOpsUserId: 'ops_1',
      challengeId: 'challenge_1',
      otpCode: '123456',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/invites/invite_1/revoke',
      method: 'POST'
    });

    expect(result).toEqual({ inviteId: 'invite_1', revoked: true });
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ actionType: 'INVITE_REVOKED' })
      })
    );
  });

  it('setLoadShedModeDirect changes mode after OTP verification and writes audit log', async () => {
    const { service, mocks } = createOpsServiceHarness();
    // Mock verifyEmailOtp
    mocks.opsOtpChallengeFindUnique.mockResolvedValueOnce({
      id: 'challenge_1',
      opsUserId: 'ops_1',
      action: 'load-shed-change',
      codeHash: hashOtp('123456'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.redisSet.mockResolvedValue('OK');

    // Need to pass a Fastify request object for setLoadShedMode — must include server.redis.set
    const mockRequest = {
      id: 'req_1',
      server: { redis: { set: mocks.redisSet } }
    } as unknown as import('fastify').FastifyRequest;

    const result = await service.setLoadShedModeDirect({
      request: mockRequest,
      requesterId: 'ops_1',
      mode: 'reduced',
      reason: 'High traffic spike detected',
      challengeId: 'challenge_1',
      otpCode: '123456',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/load-shed',
      method: 'POST'
    });

    expect(result.mode).toBe('reduced');
    expect(result.updated).toBe(true);
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ actionType: 'LOAD_SHED_CHANGE' })
      })
    );
  });

  it('setLoadShedModeDirect(maintenance) starts pending phase + enqueues activation job', async () => {
    const { service, mocks, fastify } = createOpsServiceHarness();
    mocks.opsOtpChallengeFindUnique.mockResolvedValueOnce({
      id: 'challenge_1',
      opsUserId: 'ops_1',
      action: 'load-shed-change',
      codeHash: hashOtp('123456'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValueOnce({ count: 1 });

    const cartCleanupAdd = (fastify as unknown as {
      queues: { cartCleanup: { add: ReturnType<typeof vi.fn> } };
    }).queues.cartCleanup.add;
    const maintenanceUpsert = (fastify as unknown as {
      prisma: { maintenanceState: { upsert: ReturnType<typeof vi.fn> } };
    }).prisma.maintenanceState.upsert;

    const mockRequest = {
      id: 'req_2',
      server: { redis: { set: mocks.redisSet } }
    } as unknown as import('fastify').FastifyRequest;

    const result = await service.setLoadShedModeDirect({
      request: mockRequest,
      requesterId: 'ops_1',
      mode: 'maintenance',
      reason: 'Planned downtime for DB migration',
      challengeId: 'challenge_1',
      otpCode: '123456',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/load-shed',
      method: 'POST'
    });

    expect(result.mode).toBe('maintenance');
    expect(result.phase).toBe('pending');
    expect(result.pendingUntil).not.toBeNull();
    // pendingUntil must be ~120s in the future (DEFAULT_MAINTENANCE_PENDING_WINDOW_MS)
    if (result.pendingUntil) {
      const diff = new Date(result.pendingUntil).getTime() - Date.now();
      expect(diff).toBeGreaterThan(115_000);
      expect(diff).toBeLessThan(125_000);
    }

    // Durable row was written with mode='maintenance', phase='pending'
    expect(maintenanceUpsert).toHaveBeenCalledTimes(1);
    const upsertCall = maintenanceUpsert.mock.calls[0];
    if (!upsertCall) throw new Error('maintenanceState.upsert was not called');
    const upsertArgs = upsertCall[0] as { create: { mode: string; phase: string | null } };
    expect(upsertArgs.create.mode).toBe('maintenance');
    expect(upsertArgs.create.phase).toBe('pending');

    // Activation job was enqueued with a delay of 120s
    expect(cartCleanupAdd).toHaveBeenCalledWith(
      'maintenance-activation',
      expect.objectContaining({ requestedBy: 'ops_1' }),
      expect.objectContaining({ delay: expect.any(Number) })
    );
    const enqueueCall = cartCleanupAdd.mock.calls[0];
    if (!enqueueCall) throw new Error('cartCleanup.add was not called');
    const enqueueOpts = enqueueCall[2] as { delay: number };
    expect(enqueueOpts.delay).toBeGreaterThan(115_000);
    expect(enqueueOpts.delay).toBeLessThan(125_000);
  });

  it('setLoadShedModeDirect(maintenance) loud-fails (log + tech alert) when cartCleanup queue is missing', async () => {
    // Regression: previously, a missing cartCleanup queue caused the
    // maintenance-activation enqueue to be silently skipped. The state row
    // was written, the operator's request returned success, but the worker
    // never picked up the cutover and the site sat in `pending` for the
    // full 7-min read-side self-heal grace. Now the missing-queue case
    // emits a loud log + tech alert so ops sees it immediately, while still
    // writing the durable state (read-side fast-promote will recover).
    const { service, mocks, fastify } = createOpsServiceHarness();
    mocks.opsOtpChallengeFindUnique.mockResolvedValueOnce({
      id: 'challenge_lf',
      opsUserId: 'ops_1',
      action: 'load-shed-change',
      codeHash: hashOtp('345678'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60_000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValueOnce({ count: 1 });

    // Remove the cartCleanup queue from fastify.queues to simulate a boot
    // where the BullMQ plugin failed to register.
    (fastify as unknown as { queues: Record<string, unknown> }).queues.cartCleanup = undefined;

    const logErrorSpy = vi.spyOn(fastify.log, 'error');
    const alertSpy = vi
      .spyOn(alertModule, 'sendTechnicalFailureAlert')
      .mockResolvedValue('sent');

    const mockRequest = {
      id: 'req_lf',
      server: { redis: { set: mocks.redisSet } }
    } as unknown as import('fastify').FastifyRequest;

    const result = await service.setLoadShedModeDirect({
      request: mockRequest,
      requesterId: 'ops_1',
      mode: 'maintenance',
      reason: 'Loud-fail regression test',
      challengeId: 'challenge_lf',
      otpCode: '345678',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/load-shed',
      method: 'POST'
    });

    // Operator's intent is still recorded — the durable state was written.
    expect(result.mode).toBe('maintenance');
    expect(result.phase).toBe('pending');
    expect(result.pendingUntil).toBeTruthy();

    // Loud-fail: error logged + technical alert dispatched.
    expect(logErrorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ opsUserId: 'ops_1' }),
      expect.stringContaining('fastify.queues.cartCleanup is undefined')
    );
    expect(alertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        failureStage: 'QUEUE_ENQUEUE',
        template: 'MaintenanceActivationEnqueue',
        component: 'maintenance-activation'
      })
    );

    vi.restoreAllMocks();
  });

  it('setLoadShedModeDirect(normal) exits maintenance and clears phase/pendingUntil', async () => {
    const { service, mocks, fastify } = createOpsServiceHarness();
    mocks.opsOtpChallengeFindUnique.mockResolvedValueOnce({
      id: 'challenge_2',
      opsUserId: 'ops_1',
      action: 'load-shed-change',
      codeHash: hashOtp('234567'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValueOnce({ count: 1 });

    // Existing maintenance/active row in DB.
    (fastify as unknown as {
      prisma: { maintenanceState: { findUnique: ReturnType<typeof vi.fn> } };
    }).prisma.maintenanceState.findUnique.mockResolvedValueOnce({
      mode: 'maintenance',
      phase: 'active',
      pendingUntil: null,
      activatedAt: new Date(),
      reason: 'previous',
      setByOpsUserId: 'ops_other',
      setAt: new Date(),
      updatedAt: new Date()
    });

    const maintenanceUpsert = (fastify as unknown as {
      prisma: { maintenanceState: { upsert: ReturnType<typeof vi.fn> } };
    }).prisma.maintenanceState.upsert;
    const cartCleanupAdd = (fastify as unknown as {
      queues: { cartCleanup: { add: ReturnType<typeof vi.fn> } };
    }).queues.cartCleanup.add;

    const mockRequest = {
      id: 'req_3',
      server: { redis: { set: mocks.redisSet } }
    } as unknown as import('fastify').FastifyRequest;

    const result = await service.setLoadShedModeDirect({
      request: mockRequest,
      requesterId: 'ops_1',
      mode: 'normal',
      reason: 'Maintenance window completed',
      challengeId: 'challenge_2',
      otpCode: '234567',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/load-shed',
      method: 'POST'
    });

    expect(result.mode).toBe('normal');
    expect(result.phase).toBeNull();
    expect(result.pendingUntil).toBeNull();

    // Phase/pendingUntil/activatedAt are explicitly cleared on the upsert
    expect(maintenanceUpsert).toHaveBeenCalledTimes(1);
    const upsertCall = maintenanceUpsert.mock.calls[0];
    if (!upsertCall) throw new Error('maintenanceState.upsert was not called');
    const upsertArgs = upsertCall[0] as {
      update: { mode: string; phase: string | null; pendingUntil: Date | null; activatedAt: Date | null };
    };
    expect(upsertArgs.update.mode).toBe('normal');
    expect(upsertArgs.update.phase).toBeNull();
    expect(upsertArgs.update.pendingUntil).toBeNull();
    expect(upsertArgs.update.activatedAt).toBeNull();

    // No activation job enqueued when exiting maintenance.
    expect(cartCleanupAdd).not.toHaveBeenCalled();
  });

  it('removes the cutover job of the pending window it cancels', async () => {
    invalidateMaintenanceProcessCache();
    const { service, mocks, fastify } = createOpsServiceHarness();
    mocks.opsOtpChallengeFindUnique.mockResolvedValueOnce({
      id: 'challenge_3',
      opsUserId: 'ops_1',
      action: 'load-shed-change',
      codeHash: hashOtp('345678'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60000),
      failedAttempts: 0
    });
    mocks.opsOtpChallengeUpdateMany.mockResolvedValueOnce({ count: 1 });
    const setAt = new Date();
    const harness = fastify as unknown as {
      prisma: { maintenanceState: { findUnique: ReturnType<typeof vi.fn> } };
      queues: { cartCleanup: { remove: ReturnType<typeof vi.fn> } };
    };
    harness.prisma.maintenanceState.findUnique.mockResolvedValueOnce({
      mode: 'maintenance',
      phase: 'pending',
      pendingUntil: new Date(setAt.getTime() + 120_000),
      activatedAt: null,
      reason: 'planned',
      setByOpsUserId: 'ops_1',
      setAt,
      updatedAt: setAt
    });

    await service.setLoadShedModeDirect({
      request: { id: 'req_4', server: { redis: { set: mocks.redisSet } } } as unknown as import('fastify').FastifyRequest,
      requesterId: 'ops_1',
      mode: 'normal',
      reason: 'Cancelled',
      challengeId: 'challenge_3',
      otpCode: '345678',
      requestIp: '127.0.0.1',
      requestPath: '/api/v1/ops/load-shed',
      method: 'POST'
    });

    expect(harness.queues.cartCleanup.remove).toHaveBeenCalledWith(`maintenance-activation-${setAt.getTime()}`);
  });

  it('getLoadShedStatus returns full snapshot (mode + phase + pendingUntil)', async () => {
    const { service, fastify } = createOpsServiceHarness();
    (fastify as unknown as {
      prisma: { maintenanceState: { findUnique: ReturnType<typeof vi.fn> } };
    }).prisma.maintenanceState.findUnique.mockResolvedValueOnce({
      mode: 'maintenance',
      phase: 'pending',
      pendingUntil: new Date('2030-01-01T00:02:00Z'),
      activatedAt: null,
      reason: 'planned',
      setByOpsUserId: 'ops_1',
      setAt: new Date('2030-01-01T00:00:00Z'),
      updatedAt: new Date('2030-01-01T00:00:00Z')
    });

    const snapshot = await service.getLoadShedStatus();
    expect(snapshot.mode).toBe('maintenance');
    expect(snapshot.phase).toBe('pending');
    expect(snapshot.pendingUntil).toBe('2030-01-01T00:02:00.000Z');
    expect(snapshot.reason).toBe('planned');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// getStoredConfigSecrets — returns plaintextValue for EVERY active row
// (including real secrets — see ops.service.ts JSDoc for the deliberate
// operator-UX choice that overrides the generic admin-UI masking rule).
// ─────────────────────────────────────────────────────────────────────────────
describe('OpsService.getStoredConfigSecrets', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OPS_DB_ENCRYPTION_KEY = 'test-ops-db-encryption-key';
    process.env.OPS_DB_ENCRYPTION_KEY_VERSION = '1';
  });

  type ConfigSecretRow = {
    domain: 'CORE' | 'PAYMENTS' | 'SHIPPING' | 'NOTIFICATIONS' | 'OPS_SECURITY';
    secretKey: string;
    encryptedValue: string;
    keyVersion: number;
    requiresRestart: boolean;
    updatedAt: Date;
  };

  function makeRow(domain: ConfigSecretRow['domain'], key: string, plain: string): ConfigSecretRow {
    return {
      domain,
      secretKey: key,
      encryptedValue: encryptOpsConfigValue(plain),
      keyVersion: 1,
      requiresRestart: true,
      updatedAt: new Date('2026-05-25T10:00:00.000Z')
    };
  }

  // Helper that casts to satisfy the harness's `never[]`-inferred mock default
  // — the harness intentionally defaults `opsConfigSecretFindMany` to
  // `vi.fn(async () => [])`, which narrows the generic to `never[]`. These
  // tests need to return real rows for assertions; the cast is bounded to
  // test code and remains type-safe via the `ConfigSecretRow` shape.
  function mockRows(mock: ReturnType<typeof vi.fn>, rows: ConfigSecretRow[]): void {
    mock.mockResolvedValueOnce(rows as unknown as never);
  }

  it('returns plaintextValue for non-secret keys (provider selectors, URLs, integer thresholds)', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mockRows(mocks.opsConfigSecretFindMany, [
      makeRow('SHIPPING', 'SHIPPING_PROVIDER', 'shiprocket'),
      makeRow('SHIPPING', 'SHIPROCKET_BASE_URL', 'https://apiv2.shiprocket.in/v1/external'),
      makeRow('SHIPPING', 'SHIPROCKET_WEBHOOK_MAX_SKEW_SECONDS', '300'),
      makeRow('SHIPPING', 'SHIPROCKET_PICKUP_PINCODE', '500001')
    ]);

    const items = await service.getStoredConfigSecrets('shipping');

    expect(items).toHaveLength(4);
    expect(items.find((i) => i.key === 'SHIPPING_PROVIDER')).toMatchObject({
      key: 'SHIPPING_PROVIDER',
      plaintextValue: 'shiprocket',
      maskedValue: expect.any(String)
    });
    expect(items.find((i) => i.key === 'SHIPROCKET_BASE_URL')).toMatchObject({
      plaintextValue: 'https://apiv2.shiprocket.in/v1/external'
    });
    expect(items.find((i) => i.key === 'SHIPROCKET_WEBHOOK_MAX_SKEW_SECONDS')).toMatchObject({
      plaintextValue: '300'
    });
    expect(items.find((i) => i.key === 'SHIPROCKET_PICKUP_PINCODE')).toMatchObject({
      plaintextValue: '500001'
    });
  });

  it('ALSO returns plaintextValue for real secret keys (passwords, tokens, API keys) — deliberate ops-UX policy', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const secretPassword = 'super-secret-password-for-operator-to-see';
    const secretApiKey = 're_test_actual_api_key_value';
    const secretToken = 'shiprocket-webhook-bearer-token';

    mockRows(mocks.opsConfigSecretFindMany, [
      makeRow('SHIPPING', 'SHIPROCKET_PASSWORD', secretPassword),
      makeRow('NOTIFICATIONS', 'RESEND_API_KEY', secretApiKey),
      makeRow('SHIPPING', 'SHIPROCKET_WEBHOOK_TOKEN', secretToken)
    ]);

    const items = await service.getStoredConfigSecrets();

    const password = items.find((i) => i.key === 'SHIPROCKET_PASSWORD');
    const apiKey = items.find((i) => i.key === 'RESEND_API_KEY');
    const token = items.find((i) => i.key === 'SHIPROCKET_WEBHOOK_TOKEN');

    // maskedValue is still computed for every row (used by list/summary views).
    expect(password?.maskedValue).toBe(maskSecretValue(secretPassword));
    expect(apiKey?.maskedValue).toBe(maskSecretValue(secretApiKey));
    expect(token?.maskedValue).toBe(maskSecretValue(secretToken));

    // plaintextValue is ALSO returned for secrets — this is the deliberate
    // operator-UX policy. The Ops console is platform-operator-only behind
    // ops login + OTP + audit chain logging; masking secrets here would only
    // make the editor unusable without buying any real defense (anyone who
    // can reach this response already has ops:read on a backend that holds
    // OPS_DB_ENCRYPTION_KEY).
    expect(password?.plaintextValue).toBe(secretPassword);
    expect(apiKey?.plaintextValue).toBe(secretApiKey);
    expect(token?.plaintextValue).toBe(secretToken);
  });

  it('returns plaintextValue for the documented early-return non-secret keys (RAZORPAY_KEY_ID, RESEND_FROM, SHIPROCKET_EMAIL)', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mockRows(mocks.opsConfigSecretFindMany, [
      makeRow('PAYMENTS', 'RAZORPAY_KEY_ID', 'rzp_test_public_id_123'),
      makeRow('NOTIFICATIONS', 'RESEND_FROM', 'noreply@store.example.com'),
      makeRow('SHIPPING', 'SHIPROCKET_EMAIL', 'shipping-account@store.example.com')
    ]);

    const items = await service.getStoredConfigSecrets();

    expect(items.find((i) => i.key === 'RAZORPAY_KEY_ID')).toMatchObject({
      plaintextValue: 'rzp_test_public_id_123'
    });
    expect(items.find((i) => i.key === 'RESEND_FROM')).toMatchObject({
      plaintextValue: 'noreply@store.example.com'
    });
    expect(items.find((i) => i.key === 'SHIPROCKET_EMAIL')).toMatchObject({
      plaintextValue: 'shipping-account@store.example.com'
    });
  });

  it('returns BOTH plaintextValue and maskedValue for every secret-suffix pattern (_SECRET / _APP_SECRET / _PASSWORD / _AUTH_KEY)', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const fixtures: Array<[Parameters<typeof makeRow>[0], string, string]> = [
      ['CORE', 'JWT_SECRET', 'jwt-signing-secret-32chars'],
      ['PAYMENTS', 'RAZORPAY_WEBHOOK_SECRET', 'razorpay-webhook-secret'],
      ['NOTIFICATIONS', 'META_WHATSAPP_APP_SECRET', 'whatsapp-app-secret'],
      ['NOTIFICATIONS', 'MSG91_AUTH_KEY', 'msg91-auth-key-12345']
    ];
    mockRows(
      mocks.opsConfigSecretFindMany,
      fixtures.map(([domain, key, value]) => makeRow(domain, key, value))
    );

    const items = await service.getStoredConfigSecrets();

    for (const [, key, value] of fixtures) {
      const item = items.find((i) => i.key === key);
      expect(item).toBeDefined();
      // Every row carries the plaintext value the operator entered.
      expect(item?.plaintextValue).toBe(value);
      // And the masked form alongside (used by list/summary views).
      expect(item?.maskedValue).toBe(maskSecretValue(value));
    }
  });

  it('correctly distinguishes _SECONDS suffix from _SECRET pattern (regression guard)', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mockRows(mocks.opsConfigSecretFindMany, [
      makeRow('SHIPPING', 'SHIPROCKET_WEBHOOK_MAX_SKEW_SECONDS', '300'),
      makeRow('SHIPPING', 'DELHIVERY_WEBHOOK_MAX_SKEW_SECONDS', '180')
    ]);

    const items = await service.getStoredConfigSecrets();

    // These end in _SECONDS — must NOT be confused with _SECRET and must
    // return plaintextValue so the operator sees the actual numeric value
    // in the Ops Config editor field.
    expect(items.find((i) => i.key === 'SHIPROCKET_WEBHOOK_MAX_SKEW_SECONDS')).toMatchObject({
      plaintextValue: '300'
    });
    expect(items.find((i) => i.key === 'DELHIVERY_WEBHOOK_MAX_SKEW_SECONDS')).toMatchObject({
      plaintextValue: '180'
    });
  });

  it('preserves domain filtering — domain parameter passed through to prisma query', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mockRows(mocks.opsConfigSecretFindMany, []);

    await service.getStoredConfigSecrets('payments');

    expect(mocks.opsConfigSecretFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ domain: 'PAYMENTS' })
      })
    );
  });
});

describe('OpsService OTP use, targets and audit', () => {
  const requestMeta = { requestIp: '203.0.113.7', requestPath: '/api/v1/ops/x', method: 'POST' };

  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A challenge row that behaves like the real one: `updateMany` applies only when `where` matches. */
  function withStoredChallenge(
    mocks: ReturnType<typeof createOpsServiceHarness>['mocks'],
    overrides: Record<string, unknown> = {}
  ) {
    const row: Record<string, unknown> = {
      id: 'challenge_1',
      opsUserId: 'ops_1',
      action: 'system-restart',
      targetId: null,
      status: 'PENDING',
      codeHash: hashOtp('123456'),
      consumedAt: null,
      requestHash: null,
      expiresAt: new Date(Date.now() + 60_000),
      failedAttempts: 0,
      ...overrides
    };
    mocks.opsOtpChallengeFindUnique.mockImplementation(async () => ({ ...row }));
    mocks.opsOtpChallengeUpdateMany.mockImplementation((async (args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => {
      const matches = Object.entries(args.where).every(([key, value]) =>
        typeof (value as { lt?: unknown } | null)?.lt === 'number'
          ? Number(row[key]) < (value as { lt: number }).lt
          : key === 'opsUser' // the operator who asked for the code; active in these tests
            ? (value as { isActive?: boolean }).isActive === true
            : row[key] === value
      );
      if (matches) Object.assign(row, args.data);
      return { count: matches ? 1 : 0 };
    }) as never);
    return row;
  }

  const permissionsInput = {
    targetAdminUserId: 'admin_1',
    requestorOpsUserId: 'ops_1',
    permissions: ['orders:read', 'orders:write'],
    reason: 'Joined the dispatch team',
    challengeId: 'challenge_1',
    otpCode: '123456',
    ...requestMeta
  };
  const activeAdmin = { id: 'admin_1', email: 'merchant@example.com', role: 'ADMIN', isBanned: false };

  it('uses a code for one action only', async () => {
    const { service, mocks } = createOpsServiceHarness();
    withStoredChallenge(mocks, { action: 'admin-permissions-update', targetId: 'admin_1' });
    mocks.userFindUnique.mockResolvedValue(activeAdmin);

    await expect(service.updateMerchantAdminPermissions(permissionsInput)).resolves.toEqual({
      adminUserId: 'admin_1',
      permissions: ['orders:read', 'orders:write']
    });
    await expect(service.updateMerchantAdminPermissions(permissionsInput)).rejects.toMatchObject({
      statusCode: 409,
      details: expect.objectContaining({ currentStatus: 'USED' })
    });
    expect(mocks.adminPermissionGrantCreateMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a code requested for another record or another action', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const row = withStoredChallenge(mocks, { action: 'admin-permissions-update', targetId: 'admin_2' });
    mocks.userFindUnique.mockResolvedValue(activeAdmin);

    await expect(service.updateMerchantAdminPermissions(permissionsInput)).rejects.toMatchObject({
      statusCode: 403,
      details: expect.objectContaining({ hintKey: 'ops_otp_target_mismatch' })
    });
    row.targetId = 'admin_1';
    row.action = 'admin-user-deactivate';
    await expect(service.updateMerchantAdminPermissions(permissionsInput)).rejects.toMatchObject({
      statusCode: 403,
      details: expect.objectContaining({ hintKey: 'ops_otp_action_mismatch' })
    });
    expect(mocks.adminPermissionGrantCreateMany).not.toHaveBeenCalled();
    expect(row.consumedAt).toBeNull();
  });

  it('still accepts a code requested without a target, and records that it was not bound', async () => {
    const { service, mocks } = createOpsServiceHarness();
    withStoredChallenge(mocks, { action: 'admin-permissions-update' });
    mocks.userFindUnique.mockResolvedValue(activeAdmin);

    await expect(service.updateMerchantAdminPermissions(permissionsInput)).resolves.toBeDefined();
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actionType: 'OTP_CHALLENGE_VERIFIED',
        summary: expect.objectContaining({ targetId: 'admin_1', targetWasBound: false })
      })
    });
  });

  it('updates grants to exactly the requested set and audits what changed', async () => {
    const { service, mocks } = createOpsServiceHarness();
    withStoredChallenge(mocks, { action: 'admin-permissions-update', targetId: 'admin_1' });
    mocks.userFindUnique.mockResolvedValue(activeAdmin);

    await service.updateMerchantAdminPermissions(permissionsInput);

    expect(mocks.adminPermissionGrantDeleteMany).toHaveBeenCalledWith({
      where: { userId: 'admin_1', permission: { notIn: ['orders:read', 'orders:write'] } }
    });
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actionType: 'ADMIN_PERMISSIONS_UPDATED',
        summary: expect.objectContaining({ added: ['orders:write'], removed: ['orders:refund'] })
      })
    });
    await expect(
      service.updateMerchantAdminPermissions({ ...permissionsInput, permissions: ['ops:write'] })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('changes nothing and leaves the code usable when the audit lock times out', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const row = withStoredChallenge(mocks, { action: 'user-deactivate', targetId: 'ops_2' });
    mocks.redisSet.mockResolvedValue(null as unknown as string);
    const deactivate = () =>
      service.deactivateOpsUser({
        targetOpsUserId: 'ops_2',
        requestorOpsUserId: 'ops_1',
        reason: 'Left the company',
        challengeId: 'challenge_1',
        otpCode: '123456',
        ...requestMeta
      });

    await expect(deactivate()).rejects.toMatchObject({
      statusCode: 503,
      details: expect.objectContaining({ hintKey: 'ops_audit_chain_lock_timeout', retryable: true })
    });
    expect(mocks.opsUserUpdateMany).not.toHaveBeenCalled();
    expect(row.consumedAt).toBeNull();

    // The console retries by itself with the same code.
    mocks.redisSet.mockResolvedValue('OK');
    mocks.opsUserFindUnique.mockResolvedValue({ id: 'ops_2', email: 'two@example.com', name: 'Two', isActive: true, permissions: [] });
    await expect(deactivate()).resolves.toEqual({ opsUserId: 'ops_2', deactivated: true });
  });

  it('runOtpProtected lets only the identical request retry after a transient failure', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const row = withStoredChallenge(mocks);
    const request = (delayMinutes: number) => ({
      method: 'POST',
      url: '/api/v1/ops/system/restart',
      body: { delayMinutes, challengeId: 'challenge_1', otpCode: '123456' }
    });
    const attempt = (delayMinutes: number, work: () => Promise<string>) =>
      service.runOtpProtected(request(delayMinutes), 'ops_1', async () => {
        await service.verifyEmailOtp({
          opsUserId: 'ops_1',
          challengeId: 'challenge_1',
          code: '123456',
          expectedAction: 'system-restart',
          ...requestMeta
        });
        return work();
      });
    const transient = new AppError(ERROR_CODES.INTERNAL_ERROR, 'busy', 503, { retryable: true });
    const used = { statusCode: 409, details: expect.objectContaining({ currentStatus: 'USED' }) };

    await expect(attempt(5, () => Promise.reject(transient))).rejects.toBe(transient);
    expect(row.requestHash).toEqual(expect.any(String));

    await expect(attempt(0, async () => 'different request')).rejects.toMatchObject(used);
    await expect(attempt(5, async () => 'done')).resolves.toBe('done');
    await expect(attempt(5, async () => 'again')).rejects.toMatchObject(used);
  });

  it('schedules one restart when Redis stored the job but its answer was lost', async () => {
    const { service, fastify, mocks } = createOpsServiceHarness();
    withStoredChallenge(mocks);
    vi.spyOn(alertModule, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    // BullMQ keeps the first job of an id and ignores later ones.
    const jobs = new Map<string, { data: { scheduledFor: string } }>();
    const queue = (fastify as unknown as {
      queues: { cartCleanup: Record<'add' | 'getJob', Mock<(...args: never[]) => Promise<unknown>>> };
    }).queues.cartCleanup;
    queue.add.mockImplementation(async (_name: string, data: { scheduledFor: string }, options: { jobId: string }) => {
      if (!jobs.has(options.jobId)) jobs.set(options.jobId, { data });
      if (queue.add.mock.calls.length === 1) throw new Error('Connection is closed.');
    });
    queue.getJob.mockImplementation(async (id: string) => jobs.get(id));
    const requestIds = new Set<string>();
    mocks.opsAuditLogCreate.mockImplementation((async ({ data }: { data: { requestId: string } }) => {
      if (requestIds.has(data.requestId)) throw new Error('Unique constraint failed on requestId');
      requestIds.add(data.requestId);
      return {};
    }) as never);

    const body = { delayMinutes: 5, challengeId: 'challenge_1', otpCode: '123456' };
    const request = { method: 'POST', url: '/api/v1/ops/system/restart', body };
    const schedule = () =>
      service.runOtpProtected(request, 'ops_1', () => service.scheduleRestart({ opsUserId: 'ops_1', ...body, ...requestMeta }));

    await expect(schedule()).rejects.toMatchObject({ statusCode: 503 });
    const result = await schedule();

    expect([...jobs.keys()]).toEqual([result.jobId]);
    expect(result.scheduledFor).toBe(jobs.get(result.jobId)!.data.scheduledFor);
  });

  it('runOtpProtected does not give the code back after a failure that is not transient', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const row = withStoredChallenge(mocks);

    await expect(
      service.runOtpProtected({ method: 'POST', url: '/x', body: {} }, 'ops_1', async () => {
        await service.verifyEmailOtp({
          opsUserId: 'ops_1',
          challengeId: 'challenge_1',
          code: '123456',
          expectedAction: 'system-restart',
          ...requestMeta
        });
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(row.consumedAt).toEqual(expect.any(Date));
  });

  it('names the target in the OTP email and refuses a target that does not exist', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.opsUserFindUnique.mockImplementation(async (args: { where: { id?: string } }) =>
      args.where.id === 'ops_1'
        ? { id: 'ops_1', email: 'one@example.com', name: 'One', isActive: true }
        : args.where.id === 'ops_2'
          ? { email: 'two@example.com' }
          : null
    );
    mocks.opsOtpChallengeCreate.mockResolvedValue({ id: 'challenge_9' });
    const send = (targetId: string) =>
      service.requestEmailOtp({ opsUserId: 'ops_1', action: 'user-deactivate', targetId, ...requestMeta });

    await send('ops_2');
    expect(mocks.opsOtpChallengeCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ targetId: 'ops_2' }) });
    expect(mocks.notificationsAdd).toHaveBeenCalledWith(
      'send-email',
      expect.objectContaining({ data: expect.objectContaining({ action: 'user-deactivate (two@example.com)' }) }),
      expect.anything()
    );

    await expect(send('ops_missing')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('writes audit entries whose hash covers the actor, action and IP', async () => {
    const { service, mocks } = createOpsServiceHarness();
    mocks.opsAuditLogFindFirst.mockResolvedValue({ chainHash: 'previous', createdAt: new Date(Date.now() + 5_000) } as never);

    await service.runAuditedMutation(({ audit }) =>
      audit({
        opsUserId: 'ops_1',
        actionType: 'ENV_UPDATE',
        actionStatus: 'EXECUTED',
        requestId: 'request_1',
        summary: { keys: ['A'] },
        ...requestMeta
      })
    );

    const { data } = (mocks.opsAuditLogCreate.mock.calls as unknown as Array<
      [{ data: OpsAuditHashInput & { chainHash: string; previousChainHash: string; hashVersion: number } }]
    >)[0]![0];
    expect(data).toMatchObject({ hashVersion: 2, previousChainHash: 'previous' });
    expect(data.chainHash).toBe(hashOpsAuditEntryV2('previous', data));
    expect(data.chainHash).not.toBe(hashOpsAuditEntryV2('previous', { ...data, opsUserId: 'ops_2' }));
    // Always later than the entry before it, even when the clock says otherwise.
    expect(data.createdAt.getTime()).toBeGreaterThan(Date.now());
  });

  it.each([
    ['', false, 'EXECUTED'],
    ['true', true, 'FAILED']
  ])('IP allowlist with enforcement "%s": blocked=%s, and records it once an hour', async (setting, blocked, status) => {
    vi.stubEnv('OPS_IP_ALLOWLIST_ENFORCED', setting);
    const { service, fastify, mocks } = createOpsServiceHarness();
    const check = (requestIp: string, ipAllowlist: string[]) =>
      service.isBlockedByIpAllowlist({ opsUserId: 'ops_1', ipAllowlist, ...requestMeta, requestIp });

    expect(await check('203.0.113.7', [])).toBe(false);
    expect(await check('203.0.113.7', ['203.0.113.0/24'])).toBe(false);
    expect(mocks.opsAuditLogCreate).not.toHaveBeenCalled();

    expect(await check('198.51.100.9', ['203.0.113.0/24'])).toBe(blocked);
    expect(fastify.log.warn).toHaveBeenCalledTimes(1);
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actionType: 'IP_ALLOWLIST_VIOLATION',
        actionStatus: status,
        requestIp: '198.51.100.9',
        summary: expect.objectContaining({ blocked, wouldBlock: true })
      })
    });

    mocks.redisSet.mockResolvedValue(null as unknown as string);
    expect(await check('198.51.100.9', ['203.0.113.0/24'])).toBe(blocked);
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledTimes(1);
  });

  /** A Redis that keeps string keys, enough for the sign-in code and the audit lock. */
  function withLoginOtp(mocks: ReturnType<typeof createOpsServiceHarness>['mocks'], otp: string) {
    const store = new Map<string, string>();
    const otpKey = `ops:login-otp:${hashOtp('ops@example.com')}`;
    store.set(otpKey, `ops_1||${hashOtp(otp)}`);
    mocks.redisGet.mockImplementation(async (key: string) => store.get(key) ?? null);
    mocks.redisSet.mockImplementation((async (key: string, value: string, ...options: unknown[]) => {
      if (options.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }) as never);
    mocks.redisDel.mockImplementation((async (...keys: string[]) => keys.filter((key) => store.delete(key)).length) as never);
    mocks.redisEval.mockImplementation((async (_script: string, _count: number, key: string, ...rest: unknown[]) => {
      if (!store.has(key) || !rest.includes(store.get(key))) return 0;
      store.delete(key);
      return 200_000;
    }) as never);
    mocks.opsUserFindUnique.mockResolvedValue({
      id: 'ops_1', email: 'ops@example.com', name: 'Ops', permissions: ['OPS_READ'], isActive: true, ipAllowlist: []
    });
    return { store, otpKey, sessions: () => [...store.keys()].filter((key) => key.startsWith('ops:browser-session:')) };
  }

  const signIn = { email: 'ops@example.com', otp: '654321', ...requestMeta };

  it.each(['the audit log', 'the session store'])('keeps the sign-in code when %s is unavailable', async (part) => {
    const { service, mocks } = createOpsServiceHarness();
    const { store, otpKey, sessions } = withLoginOtp(mocks, '654321');
    if (part === 'the audit log') {
      vi.spyOn(service, 'runAuditedMutation').mockRejectedValueOnce(new AppError(ERROR_CODES.INTERNAL_ERROR, 'busy', 503));
    } else {
      const set = mocks.redisSet.getMockImplementation() as (...args: unknown[]) => Promise<string | null>;
      let failed = false;
      mocks.redisSet.mockImplementation((async (key: string, ...rest: unknown[]) => {
        if (!failed && key.startsWith('ops:browser-session:')) {
          failed = true;
          throw new Error('Connection is closed.');
        }
        return set(key, ...rest);
      }) as never);
    }

    await expect(service.verifyLoginOtp(signIn)).rejects.toThrow();
    expect(sessions()).toHaveLength(0);
    expect(mocks.redisSet).toHaveBeenCalledWith(otpKey, `ops_1||${hashOtp('654321')}`, 'PX', 200_000, 'NX');

    await expect(service.verifyLoginOtp(signIn)).resolves.toMatchObject({ opsUserId: 'ops_1' });
    expect(store.has(otpKey)).toBe(false);
    await expect(service.verifyLoginOtp(signIn)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('creates one session when the same sign-in code is sent twice at once', async () => {
    const { service, mocks } = createOpsServiceHarness();
    const { sessions } = withLoginOtp(mocks, '654321');

    const results = await Promise.allSettled([service.verifyLoginOtp(signIn), service.verifyLoginOtp(signIn)]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(sessions()).toHaveLength(1);
  });

  it('refuses sign-in from outside the allowlist while enforced, and creates no session', async () => {
    vi.stubEnv('OPS_IP_ALLOWLIST_ENFORCED', 'true');
    const { service, mocks } = createOpsServiceHarness();
    mocks.redisGet.mockResolvedValueOnce(`ops_1||${hashOtp('654321')}`);
    mocks.opsUserFindUnique.mockResolvedValue({
      id: 'ops_1',
      email: 'ops@example.com',
      name: 'Ops',
      permissions: ['OPS_READ'],
      isActive: true,
      ipAllowlist: ['10.0.0.0/8']
    });

    await expect(
      service.verifyLoginOtp({ email: 'ops@example.com', otp: '654321', ...requestMeta })
    ).rejects.toMatchObject({ statusCode: 403, details: expect.objectContaining({ hintKey: 'ops_ip_not_allowed' }) });
    expect(mocks.redisSet.mock.calls.some((call: unknown[]) => String(call[0]).startsWith('ops:browser-session:'))).toBe(false);
  });
});
