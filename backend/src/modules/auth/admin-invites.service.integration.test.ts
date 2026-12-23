import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AdminInvitesService } from './admin-invites.service';

/** Only Postgres itself shows what two transactions see of each other. */
const databaseUrl = process.env.DATABASE_URL;

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** Creates its own invites and accounts and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('accepting a merchant admin invite against Postgres', () => {
  const unique = `admin-invite-${crypto.randomUUID()}`;
  const store = new Map<string, string>();
  let prisma: PrismaClient;
  let service: AdminInvitesService;
  /** Set by a test: runs after every check, right before the transaction opens. */
  let beforeTransaction: () => Promise<unknown> = async () => undefined;
  let count = 0;

  beforeAll(() => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    const observed = new Proxy(prisma, {
      get(target, key) {
        if (key !== '$transaction') return Reflect.get(target, key) as unknown;
        return async (run: Parameters<PrismaClient['$transaction']>[0]) => {
          await beforeTransaction();
          return target.$transaction(run as never);
        };
      }
    });
    const redis = {
      get: async (key: string) => store.get(key) ?? null,
      del: async (...keys: string[]) => keys.filter((key) => store.delete(key)).length
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    service = new AdminInvitesService({ prisma: observed, redis, log } as unknown as FastifyInstance);
  });

  afterEach(async () => {
    beforeTransaction = async () => undefined;
    await prisma.adminUserInvite.deleteMany({ where: { inviteEmail: { startsWith: unique } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: unique } } });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  async function createInviteReadyToAccept(phone: string | null = null) {
    const token = `${unique}-token-${(count += 1)}`;
    const invite = await prisma.adminUserInvite.create({
      data: {
        inviteEmail: `${unique}-${count}@example.com`,
        inviteName: 'New Admin',
        inviteTokenHash: sha256(token),
        setupBaseUrl: 'https://store.test',
        status: 'EMAIL_SENT',
        permissions: ['orders:read'],
        expiresAt: new Date(Date.now() + 60_000)
      }
    });
    store.set(`admin-invite:setup:payload:${sha256(token)}`, JSON.stringify({ name: 'New Admin', phone, passwordHash: 'x' }));
    store.set(`admin-invite:setup:otp:${sha256(token)}`, sha256('123456'));
    return { invite, accept: () => service.consumeAdminInvite({ inviteToken: token, otp: '123456' }) };
  }

  it('answers 409 to the second of two simultaneous accepts of one invite', async () => {
    const { invite, accept } = await createInviteReadyToAccept();
    let waiting = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    beforeTransaction = async () => {
      waiting += 1;
      if (waiting === 2) open();
      await gate;
    };

    const results = await Promise.allSettled([accept(), accept()]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect(await prisma.user.count({ where: { email: invite.inviteEmail } })).toBe(1);
  });

  it('keeps the invite and its code usable when creating the account fails', async () => {
    const phone = `+91${crypto.randomInt(6_000_000_000, 9_999_999_999)}`;
    const { invite, accept } = await createInviteReadyToAccept(phone);
    let customer: { id: string } | undefined;
    beforeTransaction = async () => {
      customer = await prisma.user.create({ data: { email: `${unique}-customer@example.com`, phone, passwordHash: 'x' } });
    };

    await expect(accept()).rejects.toMatchObject({ code: 'P2002' });
    expect(await prisma.adminUserInvite.findUniqueOrThrow({ where: { id: invite.id } })).toMatchObject({
      status: 'EMAIL_SENT',
      consumedAt: null
    });

    beforeTransaction = async () => undefined;
    await prisma.user.delete({ where: { id: customer!.id } });
    await expect(accept()).resolves.toMatchObject({ email: invite.inviteEmail });
  });
});
