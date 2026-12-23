import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { OpsService } from './ops.service';

/** Only Postgres itself shows what two transactions see of each other. */
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** Creates its own operators and invites and removes them again; touches no other row. */
describe.skipIf(!databaseUrl || !redisUrl)('ops operators against Postgres', () => {
  const unique = `ops-operators-${crypto.randomUUID()}`;
  const meta = { requestIp: '203.0.113.7', requestPath: '/api/v1/ops/x', method: 'POST' };
  let prisma: PrismaClient;
  let redis: Redis;
  let service: OpsService;
  let count = 0;

  beforeAll(() => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    redis = new Redis(redisUrl!);
    service = new OpsService({
      prisma,
      redis,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      queues: { notifications: { add: vi.fn() } }
    } as unknown as FastifyInstance);
    // The audit chain is shared by the whole database, so these tests add nothing to it.
    (service as unknown as Record<string, unknown>).insertAuditEntry = async () => undefined;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await prisma.opsUserInvite.deleteMany({ where: { inviteEmail: { startsWith: unique } } });
    await prisma.opsUser.deleteMany({ where: { email: { startsWith: unique } } });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    redis?.disconnect();
  });

  /** Both calls have passed every check before the first of them may change anything. */
  function startChangesTogether(calls: number) {
    const original = service.runAuditedMutation.bind(service);
    let waiting = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    vi.spyOn(service, 'runAuditedMutation').mockImplementation(async (run) => {
      waiting += 1;
      if (waiting === calls) open();
      await gate;
      return original(run);
    });
  }

  const createOperator = (phone: string | null = null) =>
    prisma.opsUser.create({
      data: { email: `${unique}-${(count += 1)}@example.com`, name: 'Op', phone, permissions: ['OPS_READ', 'OPS_WRITE'] }
    });

  const createChallenge = (opsUserId: string, action: string, targetId: string | null) =>
    prisma.opsOtpChallenge.create({
      data: { opsUserId, action, targetId, codeHash: sha256('123456'), expiresAt: new Date(Date.now() + 60_000) }
    });

  async function deactivate(requestorOpsUserId: string, targetOpsUserId: string) {
    const challenge = await createChallenge(requestorOpsUserId, 'user-deactivate', targetOpsUserId);
    return () =>
      service.deactivateOpsUser({
        targetOpsUserId,
        requestorOpsUserId,
        reason: 'Left the company',
        challengeId: challenge.id,
        otpCode: '123456',
        ...meta
      });
  }

  async function createInviteReadyToAccept(phone: string | null = null) {
    const token = `${unique}-token-${(count += 1)}`;
    const invite = await prisma.opsUserInvite.create({
      data: {
        inviteEmail: `${unique}-${count}@example.com`,
        inviteName: 'New operator',
        inviteTokenHash: sha256(token),
        setupBaseUrl: 'https://store.test',
        status: 'EMAIL_SENT',
        ipAllowlist: [],
        expiresAt: new Date(Date.now() + 60_000)
      }
    });
    await redis.set(`ops-invite:setup:payload:${sha256(token)}`, JSON.stringify({ name: 'New operator', phone }), 'EX', 60);
    await redis.set(`ops-invite:setup:otp:${sha256(token)}`, sha256('123456'), 'EX', 60);
    return { invite, accept: () => service.consumeOpsInvite({ inviteToken: token, otp: '123456', ...meta }) };
  }

  it('leaves one operator when two deactivate each other at the same moment', async () => {
    const [first, second] = [await createOperator(), await createOperator()];
    const calls = [await deactivate(first.id, second.id), await deactivate(second.id, first.id)];
    startChangesTogether(2);

    const results = await Promise.allSettled(calls.map((call) => call()));

    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect(await prisma.opsUser.count({ where: { id: { in: [first.id, second.id] }, isActive: true } })).toBe(1);
  });

  it('a single operator can deactivate another one, and use a code for an action without a target', async () => {
    const [first, second] = [await createOperator(), await createOperator()];
    await expect((await deactivate(first.id, second.id))()).resolves.toMatchObject({ deactivated: true });

    const challenge = await createChallenge(first.id, 'system-restart', null);
    await expect(
      service.verifyEmailOtp({ opsUserId: first.id, challengeId: challenge.id, code: '123456', expectedAction: 'system-restart', ...meta })
    ).resolves.toEqual({ verified: true });
  });

  it.each([
    'config-save',
    'load-shed-change',
    'system-restart',
    'delivery-mode',
    'user-deactivate',
    'admin-user-deactivate',
    'admin-permissions-update',
    'invite-revoke'
  ] as const)(
    'does not carry out %s for an operator who was deactivated after the code was checked',
    async (expectedAction) => {
      const operator = await createOperator();
      const challenge = await createChallenge(operator.id, expectedAction, null);
      const original = service.runAuditedMutation.bind(service);
      vi.spyOn(service, 'runAuditedMutation').mockImplementation(async (run) => {
        await prisma.opsUser.update({ where: { id: operator.id }, data: { isActive: false } });
        return original(run);
      });
      const change = vi.fn(async () => undefined);
      const code = { opsUserId: operator.id, challengeId: challenge.id, code: '123456', expectedAction, ...meta };

      await expect(service.runOtpAuthorisedMutation(code, change)).rejects.toMatchObject({ statusCode: 409 });
      await expect(service.verifyEmailOtp(code)).rejects.toMatchObject({ statusCode: 409 });
      expect(change).not.toHaveBeenCalled();
    }
  );

  it('answers 409 to the second of two simultaneous accepts of one invite', async () => {
    const { invite, accept } = await createInviteReadyToAccept();
    startChangesTogether(2);

    const results = await Promise.allSettled([accept(), accept()]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect(await prisma.opsUser.count({ where: { email: invite.inviteEmail } })).toBe(1);
  });

  it('keeps the invite and its code usable when creating the account fails', async () => {
    const phone = `+91${crypto.randomInt(6_000_000_000, 9_999_999_999)}`;
    const { invite, accept } = await createInviteReadyToAccept(phone);
    const original = service.runAuditedMutation.bind(service);
    let other: { id: string } | undefined;
    vi.spyOn(service, 'runAuditedMutation').mockImplementationOnce(async (run) => {
      other = await createOperator(phone);
      return original(run);
    });

    await expect(accept()).rejects.toMatchObject({ code: 'P2002' });
    expect(await prisma.opsUserInvite.findUniqueOrThrow({ where: { id: invite.id } })).toMatchObject({
      status: 'EMAIL_SENT',
      consumedAt: null
    });

    await prisma.opsUser.delete({ where: { id: other!.id } });
    await expect(accept()).resolves.toMatchObject({ email: invite.inviteEmail });
  });
});
