import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '@prisma/client';
import { ADMIN_AUDIT_CHAIN, verifyAuditChain } from '@common/audit/audit-chain';
import { createFakeAuditChainStore } from '@common/audit/audit-chain.fake';
import { registerObservabilityPlugin } from './observability.plugin';

type Store = ReturnType<typeof createFakeAuditChainStore>;

/** One API replica: its own process and Redis view, but the shared database. */
async function buildReplica(store: Store, redis: Map<string, string>) {
  let created = 0;
  const app = Fastify({ logger: false });
  app.decorate('prisma', {
    ...store.prisma,
    adminAuditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created += 1;
        return { id: `log-${created}`, createdAt: new Date(), ...data };
      }
    }
  } as never);
  app.decorate('redis', { get: async (key: string) => redis.get(key) ?? null } as never);
  app.decorateRequest('user', null as never);
  app.addHook('onRequest', async (request) => {
    (request as { user: unknown }).user = { sub: 'admin-1', role: Role.ADMIN };
  });
  await registerObservabilityPlugin(app);
  app.post('/api/v1/admin/coupons', async () => ({ ok: true }));
  return app;
}

describe('admin audit chain', () => {
  beforeEach(() => vi.stubEnv('AUDIT_ANCHOR_SECRET', 'anchor-test-key'));
  afterEach(() => vi.unstubAllEnvs());

  it('stays one verifiable chain across a Redis flush and across replicas', async () => {
    const store = createFakeAuditChainStore();
    const redis = new Map([['audit:admin:last_hash', 'old-chain-head']]);
    const first = await buildReplica(store, redis);
    const second = await buildReplica(store, redis);

    await first.inject({ method: 'POST', url: '/api/v1/admin/coupons', payload: {} });
    await vi.waitFor(() => expect(store.entries).toHaveLength(2));
    redis.clear();
    await second.inject({ method: 'POST', url: '/api/v1/admin/coupons', payload: {} });
    await vi.waitFor(() => expect(store.entries).toHaveLength(3));

    expect(store.entries.map((entry) => entry.kind)).toEqual(['GENESIS', 'ENTRY', 'ENTRY']);
    // The changeover from the old Redis/file chain is written down, not implied.
    expect(JSON.parse(store.entries[0]!.payload)).toMatchObject({
      predecessor: { source: 'redis:audit:admin:last_hash', lastKnownHash: 'old-chain-head' }
    });
    await expect(verifyAuditChain(store.prisma, ADMIN_AUDIT_CHAIN)).resolves.toMatchObject({
      valid: true,
      entriesChecked: 3
    });

    await first.close();
    await second.close();
  });
});
