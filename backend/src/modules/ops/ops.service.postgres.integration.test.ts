import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { hashOpsAuditEntryV1 } from './ops-audit-chain';
import { OpsService } from './ops.service';

/**
 * Needs a migrated, EMPTY throwaway database: the tests delete rows. It has its own variable so it
 * can never run against the database in `.env`.
 */
const databaseUrl = process.env.OPS_INTEGRATION_DATABASE_URL;

describe.skipIf(!databaseUrl)('OpsService against Postgres', () => {
  let prisma: PrismaClient;
  let service: OpsService;
  let opsUserId: string;
  let adminUserId: string;
  const meta = { requestIp: '203.0.113.7', requestPath: '/api/v1/ops/x', method: 'POST' };

  beforeAll(() => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    const keys = new Map<string, string>();
    const redis = {
      get: async (key: string) => keys.get(key) ?? null,
      set: async (key: string, value: string, ...options: unknown[]) => {
        if (options.includes('NX') && keys.has(key)) return null;
        keys.set(key, value);
        return 'OK';
      },
      del: async (key: string) => Number(keys.delete(key)),
      eval: async (_script: string, _count: number, key: string) => Number(keys.delete(key))
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    service = new OpsService({ prisma, redis, log, queues: { notifications: { add: vi.fn() } } } as unknown as FastifyInstance);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  beforeEach(async () => {
    await prisma.opsAuditLog.deleteMany();
    await prisma.opsOtpChallenge.deleteMany();
    await prisma.user.deleteMany();
    await prisma.opsUser.deleteMany();
    opsUserId = (
      await prisma.opsUser.create({
        data: { email: 'ops@example.com', name: 'Ops', permissions: ['OPS_READ', 'OPS_WRITE'] }
      })
    ).id;
    adminUserId = (
      await prisma.user.create({
        data: {
          email: 'merchant@example.com',
          firstName: 'M',
          lastName: 'A',
          passwordHash: 'x',
          role: 'ADMIN',
          adminPermissionGrants: { create: [{ permission: 'orders:read' }, { permission: 'orders:refund' }] }
        }
      })
    ).id;
  });

  async function createChallenge(action: string, targetId: string | null) {
    return prisma.opsOtpChallenge.create({
      data: {
        opsUserId,
        action,
        targetId,
        codeHash: crypto.createHash('sha256').update('123456').digest('hex'),
        expiresAt: new Date(Date.now() + 60_000)
      }
    });
  }

  const grants = async () =>
    (await prisma.adminPermissionGrant.findMany({ where: { userId: adminUserId }, orderBy: { permission: 'asc' } })).map(
      (grant) => grant.permission
    );

  it('commits the grants, the used code and both audit rows, and the chain verifies', async () => {
    const challenge = await createChallenge('admin-permissions-update', adminUserId);

    await service.updateMerchantAdminPermissions({
      targetAdminUserId: adminUserId,
      requestorOpsUserId: opsUserId,
      permissions: ['orders:write', 'orders:read'],
      reason: 'Joined the dispatch team',
      challengeId: challenge.id,
      otpCode: '123456',
      ...meta
    });

    expect(await grants()).toEqual(['orders:read', 'orders:write']);
    expect((await prisma.opsOtpChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).consumedAt).not.toBeNull();
    const rows = await prisma.opsAuditLog.findMany({ orderBy: { createdAt: 'asc' } });
    expect(rows.map((row) => row.actionType)).toEqual(['OTP_CHALLENGE_VERIFIED', 'ADMIN_PERMISSIONS_UPDATED']);
    expect(await service.verifyAuditChain({})).toMatchObject({ valid: true, complete: true, checkedEntries: 2 });

    await prisma.opsAuditLog.update({ where: { id: rows[1]!.id }, data: { requestIp: '198.51.100.1' } });
    expect((await service.verifyAuditChain({})).issues).toEqual([
      expect.objectContaining({ id: rows[1]!.id, kind: 'CONTENT_CHANGED' })
    ]);
  });

  it('rolls back the change and the code when the audit row cannot be written', async () => {
    const challenge = await createChallenge('admin-user-deactivate', adminUserId);

    await expect(
      service.runOtpAuthorisedMutation(
        { opsUserId, challengeId: challenge.id, code: '123456', expectedAction: 'admin-user-deactivate', targetId: adminUserId, ...meta },
        async ({ tx }) => {
          await tx.user.update({ where: { id: adminUserId }, data: { isBanned: true } });
          throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'audit failed', 500);
        }
      )
    ).rejects.toThrow('audit failed');

    expect((await prisma.user.findUniqueOrThrow({ where: { id: adminUserId } })).isBanned).toBe(false);
    expect(await prisma.opsOtpChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).toMatchObject({
      status: 'PENDING',
      consumedAt: null
    });
    expect(await prisma.opsAuditLog.count()).toBe(0);
  });

  it('lets one of two simultaneous uses of a code through', async () => {
    const challenge = await createChallenge('system-restart', null);
    const use = () =>
      service.verifyEmailOtp({ opsUserId, challengeId: challenge.id, code: '123456', expectedAction: 'system-restart', ...meta });

    const results = await Promise.allSettled([use(), use(), use()]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });

  it('accepts no code after three wrong ones, however many are tried at the same moment', async () => {
    const challenge = await createChallenge('system-restart', null);
    const attempt = (code: string) =>
      service.verifyEmailOtp({ opsUserId, challengeId: challenge.id, code, expectedAction: 'system-restart', ...meta });

    const wrong = await Promise.allSettled(['000001', '000002', '000003', '000004', '000005'].map(attempt));
    expect(wrong.map((result) => (result as PromiseRejectedResult).reason)).toEqual(
      wrong.map(() => expect.objectContaining({ statusCode: 401 }))
    );

    expect(await prisma.opsOtpChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).toMatchObject({
      status: 'FAILED',
      failedAttempts: 3
    });
    await expect(attempt('123456')).rejects.toMatchObject({ statusCode: 409 });
    // Every attempt has its own audit entry.
    expect(await prisma.opsAuditLog.count({ where: { actionType: 'OTP_CHALLENGE_FAILED' } })).toBe(5);
  });

  it('refuses a correct code when wrong ones used up the attempts after it was read', async () => {
    const challenge = await createChallenge('system-restart', null);
    const input = { opsUserId, challengeId: challenge.id, code: '123456', expectedAction: 'system-restart' as const, ...meta };
    const lock = vi.spyOn(service, 'runAuditedMutation').mockImplementationOnce(async (run) => {
      await prisma.opsOtpChallenge.update({ where: { id: challenge.id }, data: { failedAttempts: 3 } });
      lock.mockRestore();
      return service.runAuditedMutation(run);
    });

    await expect(service.verifyEmailOtp(input)).rejects.toMatchObject({ statusCode: 409 });
    expect((await prisma.opsOtpChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).consumedAt).toBeNull();
  });

  it('verifies entries written by the previous version, whose JSON Postgres has reordered', async () => {
    let previousChainHash = 'GENESIS';
    for (let i = 0; i < 3; i += 1) {
      const entry = {
        opsUserId,
        actionType: 'ENV_UPDATE' as const,
        actionStatus: 'EXECUTED' as const,
        requestId: `old_${i}`,
        ...meta,
        summary: { zebra: i, domain: 'payments', a: ['x'] },
        createdAt: new Date(Date.now() - 10_000 + i)
      };
      const chainHash = hashOpsAuditEntryV1(previousChainHash, entry);
      await prisma.opsAuditLog.create({ data: { ...entry, chainHash, previousChainHash } });
      previousChainHash = chainHash;
    }
    await service.runAuditedMutation(({ audit }) =>
      audit({ opsUserId, actionType: 'ENV_UPDATE', actionStatus: 'EXECUTED', requestId: 'new', summary: { b: 1, a: 2 }, ...meta })
    );

    expect(await service.verifyAuditChain({})).toMatchObject({
      valid: true,
      complete: true,
      checkedEntries: 4,
      legacyEntries: 3,
      unverifiableEntries: 0
    });
  });
});
