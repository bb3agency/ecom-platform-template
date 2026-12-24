import crypto from 'node:crypto';
import { PrismaClient, Role } from '@prisma/client';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as alerts from '@modules/notifications/notification-failure-alert';
import { registerObservabilityPlugin } from './observability.plugin';

const databaseUrl = process.env.DATABASE_URL;

/** Creates its own admin and audit rows and removes them again; writes nothing to the audit chain. */
describe.skipIf(!databaseUrl)('the audit row of an admin request, against Postgres', () => {
  const adminUserId = crypto.randomUUID();
  const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
  let prisma: PrismaClient;
  let app: FastifyInstance;

  beforeAll(async () => {
    vi.stubEnv('AUDIT_ANCHOR_SECRET', '');
    vi.stubEnv('JWT_SECRET', '');
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    await prisma.user.create({ data: { id: adminUserId, email: `audit-row-${adminUserId}@test.local`, passwordHash: 'x', role: Role.ADMIN } });
    app = Fastify();
    app.decorate('prisma', prisma);
    app.decorateRequest('user', null as never);
    app.addHook('onRequest', async (request) => {
      (request as { user: unknown }).user = { sub: adminUserId, role: Role.ADMIN };
    });
    await registerObservabilityPlugin(app);
    app.patch('/api/v1/admin/notes/:id', async () => ({ ok: true }));
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.adminAuditLog.deleteMany({ where: { adminUserId } });
    await prisma?.user.deleteMany({ where: { id: adminUserId } });
    await prisma?.$disconnect();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const LONG_NOTE = `${'x'.repeat(399)}\u{1F600} and more`;

  it.each([
    ['a zero character', 'a%00b', { note: 'c\u0000d', 'e\u0000': 1 }, 'a\ufffdb', { note: 'c\ufffdd', 'e\ufffd': 1 }],
    ['an emoji where a long text is cut', 'long', { note: LONG_NOTE }, 'long', { note: `${'x'.repeat(399)}\ufffd...[TRUNCATED]` }]
  ])('is written for %s in it', async (_label, id, body, resourceId, savedBody) => {
    const { statusCode } = await app.inject({ method: 'PATCH', url: `/api/v1/admin/notes/${id}`, payload: body });
    expect(statusCode).toBe(200);
    await vi.waitFor(async () => {
      const row = await prisma.adminAuditLog.findFirst({ where: { adminUserId, resourceId } });
      expect(row?.summary).toMatchObject({ params: { id: resourceId }, body: savedBody });
    });
    expect(alert).not.toHaveBeenCalled();
  });
});
