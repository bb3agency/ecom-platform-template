import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import {
  ADMIN_AUDIT_CHAIN,
  appendAuditChainEntry,
  appendAuditChainEntryInTx,
  ensureAuditChain,
  pruneAuditChain,
  verifyAuditChain
} from './audit-chain';
import { createFakeAuditChainStore } from './audit-chain.fake';

describe('durable audit chain', () => {
  beforeEach(() => vi.stubEnv('AUDIT_ANCHOR_SECRET', 'audit-chain-test-key'));
  afterEach(() => vi.unstubAllEnvs());

  it('records where the chain starts and what preceded it, once', async () => {
    const store = createFakeAuditChainStore();
    const predecessor = vi.fn(async () => ({ lastKnownHash: 'abc' }));

    await ensureAuditChain(store.prisma, ADMIN_AUDIT_CHAIN, predecessor);
    await ensureAuditChain(store.prisma, ADMIN_AUDIT_CHAIN, predecessor);

    expect(predecessor).toHaveBeenCalledTimes(1);
    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]).toMatchObject({ sequence: 0, kind: 'GENESIS', previousHash: 'GENESIS' });
    expect(JSON.parse(store.entries[0]!.payload)).toMatchObject({ predecessor: { lastKnownHash: 'abc' } });
  });

  it('verifies an untouched chain and rolls the entry back with the caller transaction', async () => {
    const store = createFakeAuditChainStore();
    await ensureAuditChain(store.prisma, ADMIN_AUDIT_CHAIN);
    await appendAuditChainEntry(store.prisma, ADMIN_AUDIT_CHAIN, { id: 1 });
    await expect(
      store.prisma.$transaction(async (tx) => {
        await appendAuditChainEntryInTx(tx, ADMIN_AUDIT_CHAIN, { id: 2 });
        throw new Error('audited change failed');
      })
    ).rejects.toThrow('audited change failed');
    await appendAuditChainEntry(store.prisma, ADMIN_AUDIT_CHAIN, { id: 3 });

    expect(store.entries.map((entry) => entry.sequence)).toEqual([0, 1, 2]);
    await expect(verifyAuditChain(store.prisma, ADMIN_AUDIT_CHAIN)).resolves.toMatchObject({
      valid: true,
      entriesChecked: 3,
      firstBreak: null
    });
  });

  it('still verifies after retention, because the cut leaves a chained checkpoint', async () => {
    const store = createFakeAuditChainStore();
    await ensureAuditChain(store.prisma, ADMIN_AUDIT_CHAIN);
    for (let i = 1; i <= 4; i += 1) await appendAuditChainEntry(store.prisma, ADMIN_AUDIT_CHAIN, { i });
    const old = new Date('2026-01-01T00:00:00.000Z');
    for (const entry of store.entries.slice(0, 3)) entry.createdAt = old;

    const removed = await pruneAuditChain(store.prisma, ADMIN_AUDIT_CHAIN, new Date('2026-02-01T00:00:00.000Z'));

    expect(removed).toBe(3);
    expect(store.entries.map((entry) => entry.sequence)).toEqual([3, 4, 5]);
    await expect(verifyAuditChain(store.prisma, ADMIN_AUDIT_CHAIN)).resolves.toMatchObject({ valid: true });
  });

  it.each([
    ['a rewritten entry', 1, (s: ReturnType<typeof createFakeAuditChainStore>) => { s.entries[1]!.payload = '{"i":99}'; }],
    ['a deleted entry', 2, (s: ReturnType<typeof createFakeAuditChainStore>) => { s.entries.splice(2, 1); }],
    ['a deleted tail', 3, (s: ReturnType<typeof createFakeAuditChainStore>) => { s.entries.pop(); }],
    ['a beginning removed without a checkpoint', 1, (s: ReturnType<typeof createFakeAuditChainStore>) => { s.entries.shift(); }]
  ])('reports %s', async (_name, sequence, tamper) => {
    const store = createFakeAuditChainStore();
    await ensureAuditChain(store.prisma, ADMIN_AUDIT_CHAIN);
    for (let i = 1; i <= 3; i += 1) await appendAuditChainEntry(store.prisma, ADMIN_AUDIT_CHAIN, { i });
    tamper(store);

    const report = await verifyAuditChain(store.prisma, ADMIN_AUDIT_CHAIN);

    expect(report.valid).toBe(false);
    expect(report.firstBreak?.sequence).toBe(sequence);
  });

  it('separates a rotated key from tampering', async () => {
    const store = createFakeAuditChainStore();
    await ensureAuditChain(store.prisma, ADMIN_AUDIT_CHAIN);
    await appendAuditChainEntry(store.prisma, ADMIN_AUDIT_CHAIN, { i: 1 });
    vi.stubEnv('AUDIT_ANCHOR_SECRET', 'rotated-key');
    await appendAuditChainEntry(store.prisma, ADMIN_AUDIT_CHAIN, { i: 2 });

    await expect(verifyAuditChain(store.prisma, ADMIN_AUDIT_CHAIN)).resolves.toMatchObject({
      valid: true,
      entriesChecked: 3,
      entriesWithOtherKey: 2
    });
  });
});
