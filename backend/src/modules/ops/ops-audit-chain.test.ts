import { describe, expect, it } from 'vitest';
import {
  hashOpsAuditEntryV1,
  hashOpsAuditEntryV2,
  verifyOpsAuditChain,
  type OpsAuditChainRow
} from './ops-audit-chain';

/** Builds a valid chain the way the service writes one. */
function buildChain(versions: Array<1 | 2>, summary: unknown = { zebra: 1, a: 'x', mid: true }): OpsAuditChainRow[] {
  const rows: OpsAuditChainRow[] = [];
  versions.forEach((hashVersion, index) => {
    const previousChainHash = rows.at(-1)?.chainHash ?? 'GENESIS';
    const entry = {
      opsUserId: 'ops_1',
      actionType: 'USER_DEACTIVATED',
      actionStatus: 'EXECUTED',
      requestId: `request_${index}`,
      requestIp: '203.0.113.7',
      requestPath: '/api/v1/ops/users/x/deactivate',
      method: 'POST',
      previousState: undefined as unknown,
      newState: { isActive: false } as unknown,
      summary,
      createdAt: new Date(1_760_000_000_000 + index * 1000)
    };
    const chainHash = (hashVersion === 1 ? hashOpsAuditEntryV1 : hashOpsAuditEntryV2)(previousChainHash, entry);
    rows.push({ ...entry, id: `row_${index}`, chainHash, previousChainHash, hashVersion });
  });
  // What comes back from Postgres: NULL for a missing column, and jsonb's own key order.
  return rows.map((row) => ({ ...row, previousState: null, summary: jsonbOrder(row.summary) }));
}

/** jsonb sorts keys by length, then bytewise. */
function jsonbOrder(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1))
  );
}

const whole = { startsAtGenesis: true };
const kinds = async (rows: OpsAuditChainRow[], options = whole) =>
  (await verifyOpsAuditChain(rows, options)).issues.map((issue) => `${issue.id}:${issue.kind}`);

describe('verifyOpsAuditChain', () => {
  it('accepts existing version 1 entries followed by version 2 entries', async () => {
    const report = await verifyOpsAuditChain(buildChain([1, 1, 2, 2]), whole);

    expect(report).toMatchObject({ valid: true, checkedEntries: 4, legacyEntries: 2, unverifiableEntries: 0, issues: [] });
  });

  it.each([
    ['actor', { opsUserId: 'ops_2' }],
    ['action type', { actionType: 'OTP_CHALLENGE_REQUESTED' }],
    ['IP address', { requestIp: '198.51.100.1' }],
    ['time', { createdAt: new Date(1_760_000_001_500) }],
    ['summary', { summary: { a: 'changed' } }]
  ])('detects a changed %s in a version 2 entry', async (_name, change) => {
    const rows = buildChain([2, 2, 2]);
    rows[1] = { ...rows[1]!, ...change };

    expect(await kinds(rows)).toEqual(['row_1:CONTENT_CHANGED']);
  });

  it('detects a changed version 1 summary, and counts version 1 entries as legacy', async () => {
    const rows = buildChain([1, 1]);
    rows[0] = { ...rows[0]!, summary: { a: 'x', mid: false, zebra: 1 } };

    expect(await kinds(rows)).toEqual(['row_0:CONTENT_CHANGED']);
  });

  it('reports a version 1 entry it cannot recompute as unverifiable, not as tampered', async () => {
    const rows = buildChain([1], { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, longerKey: 7, g: 8 });
    rows[0] = { ...rows[0]!, summary: { g: 8, a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, longerKey: 7 } };

    expect(await verifyOpsAuditChain(rows, whole)).toMatchObject({ valid: true, unverifiableEntries: 1 });
  });

  it('detects a deleted entry, including the very first one', async () => {
    const rows = buildChain([2, 2, 2]);

    expect(await kinds([rows[0]!, rows[2]!])).toEqual(['row_2:PREVIOUS_ENTRY_MISSING']);
    expect(await kinds(rows.slice(1))).toEqual(['row_1:PREVIOUS_ENTRY_MISSING']);
    // A partial check starts mid-chain on purpose.
    expect(await kinds(rows.slice(1), { startsAtGenesis: false })).toEqual([]);
  });

  it('detects two entries in the same position', async () => {
    const rows = buildChain([2, 2]);
    const inserted = { ...rows[1]!, id: 'forged', requestId: 'forged' };
    inserted.chainHash = hashOpsAuditEntryV2(inserted.previousChainHash!, inserted);

    expect(await kinds([...rows, inserted])).toEqual(['forged:DUPLICATE_POSITION']);
  });

  it('detects an entry relabelled to the old format to hide a changed actor', async () => {
    const rows = buildChain([2, 2]);
    const downgraded = { ...rows[1]!, opsUserId: 'ops_2', hashVersion: 1 };
    downgraded.chainHash = hashOpsAuditEntryV1(downgraded.previousChainHash!, { ...downgraded, previousState: undefined });

    expect(await kinds([rows[0]!, downgraded])).toEqual(['row_1:OLD_FORMAT_AFTER_NEW']);
  });
});
