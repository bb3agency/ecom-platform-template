import crypto from 'node:crypto';
import { describe, expect, it, vi, type Mock } from 'vitest';
import { AdminInvitesService } from './admin-invites.service';
import { fakeCounterMulti } from '@common/redis/window-counter.fake';

const actor = {
  opsUserId: 'ops_1',
  requestIp: '203.0.113.7',
  requestPath: '/api/v1/ops/admin-invites',
  method: 'POST'
};

function createHarness() {
  const adminUserInviteCreate = vi.fn(async () => ({ id: 'invite_1' }));
  const adminUserInviteUpdate = vi.fn(async () => ({ id: 'invite_1' }));
  const adminUserInviteFindUnique = vi.fn();
  const adminUserInviteFindFirst = vi.fn(async (): Promise<unknown> => null);
  const adminUserInviteFindMany = vi.fn(async (): Promise<unknown[]> => []);
  const adminUserInviteCount = vi.fn(async () => 0);
  const adminUserInviteUpdateMany = vi.fn(async () => ({ count: 2 }));
  const userFindUnique = vi.fn<() => Promise<unknown>>(async () => null);
  const userFindFirst = vi.fn<() => Promise<unknown>>(async () => null);
  const opsUserFindUnique = vi.fn();
  const storeSettingsFindUnique = vi.fn(async (): Promise<unknown> => null);
  const redisGet = vi.fn();
  const redisSet = vi.fn(async () => 'OK');
  const redisDel = vi.fn(async () => 1);
  const redisIncr = vi.fn(async () => 1);
  const redisExpire = vi.fn(async () => 1);
  const txUserCreate = vi.fn(async () => ({
    id: 'admin_1',
    email: 'merchant@example.com',
    firstName: 'Merchant',
    lastName: 'Owner'
  }));
  const txUserUpdate = vi.fn(async () => ({
    id: 'admin_deactivated',
    email: 'merchant@example.com',
    firstName: 'Merchant',
    lastName: 'Owner'
  }));
  const txGrantCreateMany = vi.fn(async () => ({ count: 3 }));
  const txGrantDeleteMany = vi.fn(async () => ({ count: 2 }));
  const txInviteUpdateMany = vi.fn(async () => ({ count: 1 }));
  const opsAuditLogCreate = vi.fn(async (_args: { data: Record<string, unknown> }) => ({}));
  const opsOtpChallengeFindUnique = vi.fn(async (): Promise<unknown> => null);
  const opsOtpChallengeUpdateMany = vi.fn(async () => ({ count: 1 }));
  const transaction = vi.fn(
    async (
      callback: (tx: unknown) => Promise<unknown>
    ) =>
      callback({
        user: { create: txUserCreate, update: txUserUpdate },
        adminPermissionGrant: { createMany: txGrantCreateMany, deleteMany: txGrantDeleteMany },
        adminUserInvite: {
          create: adminUserInviteCreate,
          findUnique: adminUserInviteFindUnique,
          findMany: adminUserInviteFindMany,
          updateMany: txInviteUpdateMany
        },
        opsAuditLog: { findFirst: vi.fn(async () => null), create: opsAuditLogCreate },
        opsOtpChallenge: { findUnique: opsOtpChallengeFindUnique, updateMany: opsOtpChallengeUpdateMany }
      })
  );
  const notificationsAdd = vi.fn(async () => ({ id: 'job_1' }));
  const logInfo = vi.fn();
  const fastify = {
    log: { info: logInfo, warn: vi.fn(), error: vi.fn() },
    prisma: {
      user: { findUnique: userFindUnique, findFirst: userFindFirst },
      opsUser: { findUnique: opsUserFindUnique },
      adminUserInvite: {
        create: adminUserInviteCreate,
        update: adminUserInviteUpdate,
        findUnique: adminUserInviteFindUnique,
        findFirst: adminUserInviteFindFirst,
        findMany: adminUserInviteFindMany,
        count: adminUserInviteCount,
        updateMany: adminUserInviteUpdateMany
      },
      storeSettings: { findUnique: storeSettingsFindUnique },
      opsAuditLog: { findFirst: vi.fn(async () => null), create: opsAuditLogCreate },
      opsOtpChallenge: { findUnique: opsOtpChallengeFindUnique, updateMany: opsOtpChallengeUpdateMany },
      opsConfigSecret: { findMany: vi.fn().mockResolvedValue([]) },
      $transaction: transaction
    },
    queues: {
      notifications: { add: notificationsAdd }
    },
    redis: {
      get: redisGet,
      set: redisSet,
      del: redisDel,
      multi() {
        return fakeCounterMulti(this);
      },
      incr: redisIncr,
      expire: redisExpire,
      eval: vi.fn(async () => 1)
    }
  } as unknown as ConstructorParameters<typeof AdminInvitesService>[0];
  return {
    service: new AdminInvitesService(fastify),
    mocks: {
      adminUserInviteCreate,
      adminUserInviteUpdate,
      adminUserInviteFindUnique,
      adminUserInviteFindFirst,
      adminUserInviteFindMany,
      adminUserInviteCount,
      adminUserInviteUpdateMany,
      userFindUnique,
      userFindFirst,
      opsUserFindUnique,
      storeSettingsFindUnique,
      redisGet,
      redisSet,
      redisDel,
      redisIncr,
      redisExpire,
      txUserCreate,
      txUserUpdate,
      txGrantCreateMany,
      txGrantDeleteMany,
      txInviteUpdateMany,
      transaction,
      opsAuditLogCreate,
      opsOtpChallengeFindUnique,
      opsOtpChallengeUpdateMany,
      notificationsAdd
    }
  };
}

describe('AdminInvitesService', () => {
  it('creates merchant admin invites with explicitly provided permissions and admin setup URL', async () => {
    const { service, mocks } = createHarness();

    const result = await service.createAdminInvite({
      actor,
      inviteEmail: 'Merchant@Example.com',
      inviteName: 'Merchant Owner',
      setupBaseUrl: 'https://client.example.com',
      permissions: ['products:write', 'orders:read']
    });

    expect(result.setupUrl).toContain('/admin/setup?token=');
    expect(result.permissions).toContain('products:write');
    expect(result.permissions).toContain('orders:read');
    expect(result.permissions).not.toContain('ops:read');
    expect(mocks.adminUserInviteCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        inviteEmail: 'merchant@example.com',
        inviteName: 'Merchant Owner',
        status: 'CREATED',
        createdByOpsUserId: 'ops_1'
      })
    }));
    expect(mocks.notificationsAdd).toHaveBeenCalledWith('send-email', expect.objectContaining({
      to: 'merchant@example.com',
      template: 'AdminInviteSetup'
    }), expect.any(Object));
    expect(mocks.adminUserInviteUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'invite_1', status: 'CREATED' }),
        data: { status: 'EMAIL_SENT' }
      })
    );
  });

  it('rejects developer/disallowed permissions in merchant admin invites', async () => {
    const { service } = createHarness();

    await expect(service.createAdminInvite({
      actor,
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      setupBaseUrl: 'https://client.example.com',
      permissions: ['products:read', 'ops:read']
    })).rejects.toThrow('Permission is not allowed for a merchant admin: ops:read');

    await expect(service.createAdminInvite({
      actor,
      inviteEmail: 'merchant2@example.com',
      inviteName: 'Merchant Owner 2',
      setupBaseUrl: 'https://client.example.com',
      permissions: ['products:read', 'queues:inspect']
    })).rejects.toThrow('Permission is not allowed for a merchant admin: queues:inspect');
  });

  it('consumes an active invite by creating an admin user and permission grants once', async () => {
    const { service, mocks } = createHarness();
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read', 'orders:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });

    const inviteTokenHash = crypto.createHash('sha256').update('token_1234567890').digest('hex');
    const otpHash = crypto.createHash('sha256').update('123456').digest('hex');
    mocks.redisGet.mockImplementation(async (key: string) => {
      if (key === `admin-invite:setup:payload:${inviteTokenHash}`) {
        return JSON.stringify({
          name: 'Merchant Owner',
          phone: '+911234567890',
          passwordHash: 'stored-password-hash'
        });
      }
      if (key === `admin-invite:setup:otp:${inviteTokenHash}`) {
        return otpHash;
      }
      return null;
    });

    const result = await service.consumeAdminInvite({
      inviteToken: 'token_1234567890',
      otp: '123456'
    });

    expect(result).toEqual({
      adminUserId: 'admin_1',
      email: 'merchant@example.com',
      name: 'Merchant Owner',
      permissions: ['products:read', 'orders:read']
    });
    expect(mocks.txUserCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        email: 'merchant@example.com',
        phone: '+911234567890',
        passwordHash: 'stored-password-hash',
        firstName: 'Merchant',
        lastName: 'Owner',
        role: 'ADMIN',
        isVerified: true
      })
    });
    expect(mocks.txGrantCreateMany).toHaveBeenCalledWith({
      data: [
        { userId: 'admin_1', permission: 'products:read' },
        { userId: 'admin_1', permission: 'orders:read' }
      ],
      skipDuplicates: true
    });
    expect(mocks.txInviteUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'invite_1' }),
        data: expect.objectContaining({ status: 'CONSUMED' })
      })
    );
  });

  it('marks expired invites as expired and fails closed', async () => {
    const { service, mocks } = createHarness();
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read'],
      expiresAt: new Date(Date.now() - 60_000)
    });

    await expect(service.consumeAdminInvite({
      inviteToken: 'token_1234567890',
      otp: '123456'
    })).rejects.toThrow('Admin invite has expired');
    expect(mocks.adminUserInviteUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'invite_1' }),
        data: { status: 'EXPIRED_CLEANED' }
      })
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('sendSetupOtp accepts name + password without phone and stores null phone in Redis', async () => {
    const { service, mocks } = createHarness();
    mocks.storeSettingsFindUnique.mockResolvedValue({
      notifyEmailEnabled: true,
      notifySmsEnabled: false,
      notifyWhatsappEnabled: false,
      primaryNotificationChannels: { OtpVerification: 'EMAIL' }
    });
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });

    const result = await service.sendSetupOtp({
      inviteToken: 'token_1234567890',
      name: 'Merchant Owner',
      password: 'securepassword'
    });

    expect(result.message).toBe('OTP sent successfully');
    const redisSetCall = mocks.redisSet.mock.calls.find(
      (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes('payload')
    ) as [string, string, ...unknown[]] | undefined;
    expect(redisSetCall).toBeDefined();
    const stored = JSON.parse(redisSetCall![1]) as { name: string; phone: string | null };
    expect(stored.name).toBe('Merchant Owner');
    expect(stored.phone).toBeNull();
    expect(mocks.notificationsAdd).toHaveBeenCalledWith(
      'send-email',
      expect.objectContaining({ template: 'OtpVerification', to: 'merchant@example.com' }),
      expect.any(Object)
    );
  });

  it('sendSetupOtp rejects when name is missing', async () => {
    const { service, mocks } = createHarness();
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });

    await expect(
      service.sendSetupOtp({
        inviteToken: 'token_1234567890',
        name: '   ',
        password: 'securepassword'
      })
    ).rejects.toThrow('Name is required');
  });

  it('sendSetupOtp stores phone when provided and checks uniqueness', async () => {
    const { service, mocks } = createHarness();
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });
    mocks.userFindFirst.mockResolvedValueOnce({ id: 'other_user', phone: '+911234567890' } as unknown as null);

    await expect(
      service.sendSetupOtp({
        inviteToken: 'token_1234567890',
        name: 'Merchant Owner',
        password: 'securepassword',
        phone: '+911234567890'
      })
    ).rejects.toThrow('User already exists for invite phone number');
  });

  describe('a mobile number a customer already has', () => {
    const customer = { id: 'customer_1', phone: '9876543210' };
    type PhoneWhere = { phone: string | { in: string[] } };

    function phoneHarness() {
      const harness = createHarness();
      const { mocks } = harness;
      mocks.adminUserInviteFindUnique.mockResolvedValue({
        id: 'invite_1',
        inviteEmail: 'merchant@example.com',
        inviteName: 'Merchant Owner',
        status: 'EMAIL_SENT',
        permissions: ['products:read'],
        expiresAt: new Date(Date.now() + 60_000)
      });
      (mocks.userFindFirst as Mock).mockImplementation(async ({ where }: { where: PhoneWhere }) => {
        const wanted = typeof where.phone === 'string' ? [where.phone] : where.phone.in;
        return wanted.includes(customer.phone) ? customer : null;
      });
      return harness;
    }
    const setup = { inviteToken: 'token_1234567890', name: 'Merchant Owner', password: 'securepassword' };

    it.each(['9876543210', '+919876543210', '09876543210', '+91 98765 43210'])(
      'is refused for an admin however it is typed: %s',
      async (phone) => {
        const { service, mocks } = phoneHarness();
        await expect(service.sendSetupOtp({ ...setup, phone })).rejects.toMatchObject({ statusCode: 409 });
        expect(mocks.redisSet).not.toHaveBeenCalled();
      }
    );

    it('is refused when the invite is accepted, too', async () => {
      const { service, mocks } = phoneHarness();
      mocks.redisGet.mockImplementation(async (key: string) => {
        if (key.includes('payload')) return JSON.stringify({ name: 'Owner', phone: '+919876543210', passwordHash: 'hash' });
        return key.includes('attempts') ? null : crypto.createHash('sha256').update('123456').digest('hex');
      });
      await expect(service.consumeAdminInvite({ inviteToken: 'token_1234567890', otp: '123456' })).rejects.toMatchObject({
        statusCode: 409
      });
      expect(mocks.txUserCreate).not.toHaveBeenCalled();
    });

    it('a free number is kept in its one spelling', async () => {
      const { service, mocks } = phoneHarness();
      await service.sendSetupOtp({ ...setup, phone: '+91 98765 00000' });
      const payload = (mocks.redisSet.mock.calls as unknown as string[][]).find(([key]) => key?.includes('payload'));
      expect(JSON.parse(payload![1]!)).toMatchObject({ phone: '9876500000' });
    });
  });

  it('sendSetupOtp never sends the setup OTP to the body-supplied phone, even when SMS is the primary channel', async () => {
    const { service, mocks } = createHarness();
    mocks.storeSettingsFindUnique.mockResolvedValue({
      notifyEmailEnabled: true,
      notifySmsEnabled: true,
      notifyWhatsappEnabled: false,
      primaryNotificationChannels: { OtpVerification: 'SMS' }
    });
    vi.stubEnv('SMS_PROVIDER', 'msg91');
    vi.stubEnv('MSG91_AUTH_KEY', 'msg91-key');
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });

    await service.sendSetupOtp({
      inviteToken: 'token_1234567890',
      name: 'Merchant Owner',
      password: 'securepassword',
      phone: '+911234567890'
    });

    expect(mocks.notificationsAdd).toHaveBeenCalledTimes(1);
    expect(mocks.notificationsAdd).toHaveBeenCalledWith(
      'send-email',
      expect.objectContaining({ to: 'merchant@example.com', template: 'OtpVerification' }),
      expect.any(Object)
    );
    expect(mocks.notificationsAdd).not.toHaveBeenCalledWith('send-sms', expect.anything(), expect.anything());
    vi.unstubAllEnvs();
  });

  it('listAdminInvites returns paginated invite lifecycle', async () => {
    const { service, mocks } = createHarness();
    mocks.adminUserInviteFindMany.mockResolvedValue([
      {
        id: 'invite_1',
        inviteEmail: 'merchant@example.com',
        inviteName: 'Merchant Owner',
        status: 'EMAIL_SENT',
        permissions: ['products:read'],
        expiresAt: new Date('2026-05-28T00:00:00.000Z'),
        createdAt: new Date('2026-05-27T00:00:00.000Z'),
        createdByOpsUserId: 'ops_1',
        consumedAt: null
      }
    ]);
    mocks.adminUserInviteCount.mockResolvedValue(1);

    const result = await service.listAdminInvites({ limit: 10, page: 1 });

    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      status: 'EMAIL_SENT'
    });
  });

  it('revokeAdminInvite uses up the code, cancels the invite and writes the audit row in one transaction', async () => {
    const { service, mocks } = createHarness();
    mocks.opsOtpChallengeFindUnique.mockResolvedValue({
      id: 'challenge_1',
      opsUserId: 'ops_1',
      action: 'invite-revoke',
      targetId: 'invite_1',
      status: 'PENDING',
      codeHash: crypto.createHash('sha256').update('123456').digest('hex'),
      failedAttempts: 0,
      expiresAt: new Date(Date.now() + 60_000)
    });
    mocks.adminUserInviteFindUnique.mockResolvedValue({ id: 'invite_1', inviteEmail: 'merchant@example.com' });

    const input = { actor, challengeId: 'challenge_1', otpCode: '123456' };
    const result = await service.revokeAdminInvite({ ...input, inviteId: 'invite_1' });

    expect(result).toEqual({ inviteId: 'invite_1', revoked: true });
    expect(mocks.txInviteUpdateMany).toHaveBeenCalledWith({
      where: { id: 'invite_1', status: { in: ['CREATED', 'EMAIL_SENT'] } },
      data: { status: 'CANCELLED' }
    });
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ actionType: 'INVITE_REVOKED', opsUserId: 'ops_1' })
    });

    // The same code does not revoke another invite.
    mocks.txInviteUpdateMany.mockClear();
    await expect(service.revokeAdminInvite({ ...input, inviteId: 'invite_2' })).rejects.toMatchObject({
      details: expect.objectContaining({ hintKey: 'ops_otp_target_mismatch' })
    });
    expect(mocks.txInviteUpdateMany).not.toHaveBeenCalled();
  });

  it('records who invited an admin and with which permissions', async () => {
    const { service, mocks } = createHarness();

    await service.createAdminInvite({
      actor,
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      setupBaseUrl: 'https://client.example.com',
      permissions: ['products:read']
    });

    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        opsUserId: 'ops_1',
        actionType: 'INVITE_CREATED',
        summary: expect.objectContaining({ inviteEmail: 'merchant@example.com', permissions: ['products:read'] })
      })
    });
  });

  it('cancels the invite when its email cannot be queued, so the next attempt is not blocked', async () => {
    const { service, mocks } = createHarness();
    mocks.notificationsAdd.mockRejectedValue(new Error('queue-down'));

    await expect(
      service.createAdminInvite({
        actor,
        inviteEmail: 'merchant@example.com',
        inviteName: 'Merchant Owner',
        setupBaseUrl: 'https://client.example.com',
        permissions: ['products:read']
      })
    ).rejects.toThrow('queue-down');

    expect(mocks.txInviteUpdateMany).toHaveBeenCalledWith({
      where: { id: 'invite_1', status: 'CREATED' },
      data: { status: 'CANCELLED' }
    });
  });

  it('consumeAdminInvite creates admin user with null phone when phone was not provided at setup', async () => {
    const { service, mocks } = createHarness();
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });

    const inviteTokenHash = crypto.createHash('sha256').update('token_1234567890').digest('hex');
    const otpHash = crypto.createHash('sha256').update('123456').digest('hex');
    mocks.redisGet.mockImplementation(async (key: string) => {
      if (key === `admin-invite:setup:payload:${inviteTokenHash}`) {
        return JSON.stringify({ name: 'Merchant Owner', phone: null, passwordHash: 'hashed-pw' });
      }
      if (key === `admin-invite:setup:otp:${inviteTokenHash}`) {
        return otpHash;
      }
      return null;
    });

    await service.consumeAdminInvite({ inviteToken: 'token_1234567890', otp: '123456' });

    expect(mocks.txUserCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ phone: null })
    });
    expect(mocks.userFindFirst).not.toHaveBeenCalled();
  });

  it('cleans up expired active merchant admin invites', async () => {
    const { service, mocks } = createHarness();

    mocks.adminUserInviteFindMany.mockResolvedValue([{ id: 'invite_1' }, { id: 'invite_2' }]);
    mocks.txInviteUpdateMany.mockResolvedValue({ count: 2 });

    await expect(service.cleanupExpiredAdminInvites({ actor })).resolves.toEqual({ cleaned: 2 });
    expect(mocks.adminUserInviteFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: { in: ['CREATED', 'EMAIL_SENT'] }, expiresAt: { lt: expect.any(Date) } }
      })
    );
    expect(mocks.txInviteUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ['invite_1', 'invite_2'] }, status: { in: ['CREATED', 'EMAIL_SENT'] } },
      data: { status: 'EXPIRED_CLEANED' }
    });
    expect(mocks.opsAuditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ actionType: 'INVITE_EXPIRED_CLEANED', opsUserId: 'ops_1' })
    });
  });

  it('rejects createAdminInvite when email already belongs to an ops account', async () => {
    const { service, mocks } = createHarness();
    mocks.opsUserFindUnique.mockResolvedValueOnce({ id: 'ops_1', email: 'shared@example.com' });

    await expect(
      service.createAdminInvite({
        actor,
        inviteEmail: 'shared@example.com',
        inviteName: 'Merchant Owner',
        setupBaseUrl: 'https://client.example.com',
        permissions: ['products:read']
      })
    ).rejects.toThrow('Email is already in use by an ops account');

    expect(mocks.adminUserInviteCreate).not.toHaveBeenCalled();
  });

  it('rejects ops:read and ops:write in merchant admin invites', async () => {
    const { service } = createHarness();

    await expect(service.createAdminInvite({
      actor,
      inviteEmail: 'developer@example.com',
      inviteName: 'Dev Admin',
      setupBaseUrl: 'https://client.example.com',
      permissions: ['products:read', 'ops:read']
    })).rejects.toThrow('Permission is not allowed for a merchant admin: ops:read');

    await expect(service.createAdminInvite({
      actor,
      inviteEmail: 'developer2@example.com',
      inviteName: 'Dev Admin 2',
      setupBaseUrl: 'https://client.example.com',
      permissions: ['products:read', 'ops:write']
    })).rejects.toThrow('Permission is not allowed for a merchant admin: ops:write');
  });

  it('allows createAdminInvite for a deactivated merchant admin email', async () => {
    const { service, mocks } = createHarness();
    mocks.userFindUnique.mockResolvedValueOnce({
      id: 'admin_deactivated',
      role: 'ADMIN',
      isBanned: true
    });
    mocks.opsUserFindUnique.mockResolvedValueOnce(null);

    const result = await service.createAdminInvite({
      actor,
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      setupBaseUrl: 'https://client.example.com',
      permissions: ['products:read']
    });

    expect(result.setupUrl).toContain('/admin/setup?token=');
    expect(mocks.adminUserInviteCreate).toHaveBeenCalled();
  });

  it('rejects createAdminInvite when email belongs to a customer account', async () => {
    const { service, mocks } = createHarness();
    mocks.userFindUnique.mockResolvedValueOnce({
      id: 'customer_1',
      role: 'CUSTOMER',
      isBanned: false
    });

    await expect(
      service.createAdminInvite({
        actor,
        inviteEmail: 'customer@example.com',
        inviteName: 'Not Admin',
        setupBaseUrl: 'https://client.example.com',
        permissions: ['products:read']
      })
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('customer account') });

    expect(mocks.adminUserInviteCreate).not.toHaveBeenCalled();
  });

  it('sendSetupOtp allows reusing phone number on the same deactivated admin account', async () => {
    const { service, mocks } = createHarness();
    mocks.storeSettingsFindUnique.mockResolvedValue({
      notifyEmailEnabled: true,
      notifySmsEnabled: false,
      notifyWhatsappEnabled: false,
      primaryNotificationChannels: { OtpVerification: 'EMAIL' }
    });
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });
    mocks.userFindUnique.mockResolvedValue({
      id: 'admin_deactivated',
      role: 'ADMIN',
      isBanned: true
    });
    mocks.userFindFirst.mockResolvedValue({ id: 'admin_deactivated', phone: '+911234567890' });
    mocks.opsUserFindUnique.mockResolvedValue(null);

    await expect(
      service.sendSetupOtp({
        inviteToken: 'token_1234567890',
        name: 'Merchant Owner',
        password: 'securepassword',
        phone: '+911234567890'
      })
    ).resolves.toMatchObject({ message: 'OTP sent successfully' });
  });

  it('sendSetupOtp refuses a phone belonging to a different deactivated merchant admin', async () => {
    const { service, mocks } = createHarness();
    mocks.storeSettingsFindUnique.mockResolvedValue({
      notifyEmailEnabled: true,
      notifySmsEnabled: false,
      notifyWhatsappEnabled: false,
      primaryNotificationChannels: { OtpVerification: 'EMAIL' }
    });
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });
    // Email matches a deactivated admin
    mocks.userFindUnique.mockResolvedValue({
      id: 'admin_deactivated',
      role: 'ADMIN',
      isBanned: true
    });
    // But phone belongs to a DIFFERENT deactivated admin
    mocks.userFindFirst.mockResolvedValue({
      id: 'other_deactivated_admin',
      role: 'ADMIN',
      isBanned: true,
      phone: '+911234567890'
    });
    mocks.opsUserFindUnique.mockResolvedValue(null);

    await expect(
      service.sendSetupOtp({
        inviteToken: 'token_1234567890',
        name: 'Merchant Owner',
        password: 'securepassword',
        phone: '+911234567890'
      })
    ).rejects.toMatchObject({ statusCode: 409, message: 'User already exists for invite phone number' });
  });

  it('sendSetupOtp allows deactivated merchant admin email before consume', async () => {
    const { service, mocks } = createHarness();
    mocks.storeSettingsFindUnique.mockResolvedValue({
      notifyEmailEnabled: true,
      notifySmsEnabled: false,
      notifyWhatsappEnabled: false,
      primaryNotificationChannels: { OtpVerification: 'EMAIL' }
    });
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });
    mocks.userFindUnique.mockResolvedValue({
      id: 'admin_deactivated',
      role: 'ADMIN',
      isBanned: true
    });
    mocks.opsUserFindUnique.mockResolvedValue(null);

    const result = await service.sendSetupOtp({
      inviteToken: 'token_1234567890',
      name: 'Merchant Owner',
      password: 'securepassword'
    });

    expect(result.message).toBe('OTP sent successfully');
    expect(mocks.redisSet).toHaveBeenCalled();
  });

  it('sendSetupOtp sends the setup OTP to the invited email only, even when WhatsApp is enabled and a phone is supplied', async () => {
    const { service, mocks } = createHarness();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('OTP_WHATSAPP_ENABLED', 'true');
    vi.stubEnv('NOTIFY_EMAIL_ENABLED', 'true');
    vi.stubEnv('NOTIFY_WHATSAPP_ENABLED', 'true');
    vi.stubEnv('RESEND_API_KEY', 'test-resend-key');
    vi.stubEnv('META_WHATSAPP_ACCESS_TOKEN', 'test-wa-token');
    vi.stubEnv('META_WHATSAPP_PHONE_NUMBER_ID', 'test-wa-phone-id');
    mocks.storeSettingsFindUnique.mockResolvedValue({
      notifyEmailEnabled: true,
      notifySmsEnabled: false,
      notifyWhatsappEnabled: true,
      primaryNotificationChannels: { OtpVerification: ['EMAIL', 'WHATSAPP'] }
    });
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });
    mocks.userFindUnique.mockResolvedValue(null);
    mocks.userFindFirst.mockResolvedValue(null);
    mocks.opsUserFindUnique.mockResolvedValue(null);

    const result = await service.sendSetupOtp({
      inviteToken: 'token_1234567890',
      name: 'Merchant Owner',
      password: 'securepassword',
      phone: '+911234567890'
    });

    expect(result.message).toBe('OTP sent successfully');
    expect(mocks.notificationsAdd).toHaveBeenCalledWith(
      'send-email',
      expect.objectContaining({ to: 'merchant@example.com', template: 'OtpVerification' }),
      expect.anything()
    );
    expect(mocks.notificationsAdd).toHaveBeenCalledTimes(1);
    expect(mocks.notificationsAdd).not.toHaveBeenCalledWith('send-whatsapp', expect.anything(), expect.anything());

    vi.unstubAllEnvs();
  });

  it('rejects createAdminInvite when an active merchant admin uses the email', async () => {
    const { service, mocks } = createHarness();
    mocks.userFindUnique.mockResolvedValueOnce({
      id: 'admin_active',
      role: 'ADMIN',
      isBanned: false
    });

    await expect(
      service.createAdminInvite({
        actor,
        inviteEmail: 'merchant@example.com',
        inviteName: 'Merchant Owner',
        setupBaseUrl: 'https://client.example.com',
        permissions: ['products:read']
      })
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('active merchant admin') });

    expect(mocks.adminUserInviteCreate).not.toHaveBeenCalled();
  });

  it('counts simultaneous attempts', async () => {
    const { service, mocks } = createHarness();
    const token = 'token_parallel';
    const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
    const store = new Map<string, string>([
      [`admin-invite:setup:payload:${hash(token)}`, JSON.stringify({ name: 'M', phone: null, passwordHash: 'h' })],
      [`admin-invite:setup:otp:${hash(token)}`, hash('123456')]
    ]);
    mocks.redisGet.mockImplementation(async (key: string) => store.get(key) ?? null);
    (mocks.redisDel as import('vitest').Mock).mockImplementation(async (...keys: string[]) => {
      keys.forEach((key) => store.delete(key));
      return keys.length;
    });
    (mocks.redisIncr as import('vitest').Mock).mockImplementation(async (key: string) => {
      store.set(key, String(Number(store.get(key) ?? '0') + 1));
      return Number(store.get(key));
    });
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });

    const wrong = Array.from({ length: 3 }, () =>
      service.consumeAdminInvite({ inviteToken: token, otp: '000000' }).catch(() => undefined)
    );
    await expect(service.consumeAdminInvite({ inviteToken: token, otp: '123456' })).rejects.toMatchObject({ statusCode: 401 });
    await Promise.all(wrong);
    expect(mocks.txUserCreate).not.toHaveBeenCalled();
  });

  it('reactivates a deactivated merchant admin when invite setup is consumed', async () => {
    const { service, mocks } = createHarness();
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['products:read', 'orders:read'],
      expiresAt: new Date(Date.now() + 60_000)
    });
    mocks.userFindUnique.mockResolvedValue({
      id: 'admin_deactivated',
      role: 'ADMIN',
      isBanned: true
    });
    mocks.opsUserFindUnique.mockResolvedValue(null);

    const inviteTokenHash = crypto.createHash('sha256').update('token_reactivate').digest('hex');
    const otpHash = crypto.createHash('sha256').update('123456').digest('hex');
    mocks.redisGet.mockImplementation(async (key: string) => {
      if (key === `admin-invite:setup:payload:${inviteTokenHash}`) {
        return JSON.stringify({
          name: 'Merchant Owner',
          phone: null,
          passwordHash: 'new-password-hash'
        });
      }
      if (key === `admin-invite:setup:otp:${inviteTokenHash}`) {
        return otpHash;
      }
      return null;
    });

    const result = await service.consumeAdminInvite({
      inviteToken: 'token_reactivate',
      otp: '123456'
    });

    expect(result.adminUserId).toBe('admin_deactivated');
    expect(mocks.txUserCreate).not.toHaveBeenCalled();
    expect(mocks.txUserUpdate).toHaveBeenCalledWith({
      where: { id: 'admin_deactivated' },
      data: expect.objectContaining({
        isBanned: false,
        bannedAt: null,
        bannedReason: null,
        passwordHash: 'new-password-hash'
      })
    });
    expect(mocks.txGrantDeleteMany).toHaveBeenCalledWith({ where: { userId: 'admin_deactivated' } });
  });

  it('rejects createAdminInvite when active invite already exists for email (Gap 9)', async () => {
    const { service, mocks } = createHarness();
    mocks.opsUserFindUnique.mockResolvedValueOnce(null);
    mocks.adminUserInviteFindFirst.mockResolvedValueOnce({
      id: 'existing_1',
      inviteEmail: 'merchant@example.com',
      status: 'EMAIL_SENT'
    });

    await expect(
      service.createAdminInvite({
        actor,
        inviteEmail: 'merchant@example.com',
        inviteName: 'Merchant Owner',
        setupBaseUrl: 'https://client.example.com',
        permissions: ['products:read']
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(mocks.adminUserInviteCreate).not.toHaveBeenCalled();
  });

  it('sends a new invite when the earlier one to that email has expired', async () => {
    const { service, mocks } = createHarness();
    const expired = { id: 'invite_old', status: 'EMAIL_SENT', expiresAt: new Date(Date.now() - 60_000) };
    mocks.adminUserInviteFindFirst.mockImplementation((async ({ where }: { where: { expiresAt?: { gt: Date } } }) =>
      where.expiresAt && expired.expiresAt <= where.expiresAt.gt ? null : expired) as never);

    await expect(
      service.createAdminInvite({
        actor,
        inviteEmail: 'merchant@example.com',
        inviteName: 'Merchant Owner',
        permissions: ['orders:read'],
        setupBaseUrl: 'https://store.example.com'
      })
    ).resolves.toMatchObject({ inviteId: 'invite_1' });
  });

  it('states when the setup code expires, not when the invite does', async () => {
    const { service, mocks } = createHarness();
    mocks.adminUserInviteFindUnique.mockResolvedValue({
      id: 'invite_1',
      inviteEmail: 'merchant@example.com',
      inviteName: 'Merchant Owner',
      status: 'EMAIL_SENT',
      permissions: ['orders:read'],
      expiresAt: new Date(Date.now() + 10 * 60_000)
    });

    const result = await service.sendSetupOtp({ inviteToken: 'token', name: 'Merchant Owner', password: 'long-password' });

    const secondsLeft = (new Date(result.expiresAt).getTime() - Date.now()) / 1000;
    expect(secondsLeft).toBeLessThanOrEqual(300);
    expect(secondsLeft).toBeGreaterThan(290);
  });

  it('rejects createAdminInvite when setupBaseUrl points to localhost (SSRF guard)', async () => {
    const { service, mocks } = createHarness();

    await expect(
      service.createAdminInvite({
        actor,
        inviteEmail: 'merchant@example.com',
        inviteName: 'Merchant Owner',
        setupBaseUrl: 'https://127.0.0.1',
        permissions: ['products:read']
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('not permitted')
    });

    expect(mocks.adminUserInviteCreate).not.toHaveBeenCalled();
  });
});
