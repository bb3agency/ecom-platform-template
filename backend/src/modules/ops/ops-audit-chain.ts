import crypto from 'node:crypto';

/** Hash format written by this version of the code. Version 1 rows are kept and still verified. */
export const OPS_AUDIT_HASH_VERSION = 2;
export const OPS_AUDIT_GENESIS = 'GENESIS';

/** Beyond this many keys a version 1 summary has too many possible key orders to try. */
const V1_MAX_PERMUTED_KEYS = 6;
const MAX_REPORTED_ISSUES = 100;

export interface OpsAuditHashInput {
  opsUserId: string;
  actionType: string;
  actionStatus: string;
  requestId: string;
  requestIp: string;
  requestPath: string;
  method: string;
  previousState?: unknown;
  newState?: unknown;
  summary?: unknown;
  createdAt: Date;
}

export interface OpsAuditChainRow extends OpsAuditHashInput {
  id: string;
  chainHash: string;
  previousChainHash: string | null;
  hashVersion: number;
}

export type OpsAuditIssueKind =
  /** The entry no longer matches its own hash: it was edited. */
  | 'CONTENT_CHANGED'
  /** The entry before this one is missing: one or more entries were deleted. */
  | 'PREVIOUS_ENTRY_MISSING'
  /** Two entries follow the same entry: one was inserted, or two writers overlapped. */
  | 'DUPLICATE_POSITION'
  /** An old-format entry written after the new format was in use (rollback, or a downgrade to hide the actor). */
  | 'OLD_FORMAT_AFTER_NEW'
  /** A format this code does not know. */
  | 'UNKNOWN_FORMAT';

export interface OpsAuditIssue {
  id: string;
  requestId: string;
  createdAt: string;
  kind: OpsAuditIssueKind;
}

export interface OpsAuditChainReport {
  valid: boolean;
  checkedEntries: number;
  issueCount: number;
  issues: OpsAuditIssue[];
  /** Version 1 entries: their hash never covered the actor, action type or IP address. */
  legacyEntries: number;
  /** Version 1 entries whose stored JSON lost the key order needed to recompute the hash. Links are still checked. */
  unverifiableEntries: number;
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** JSON with object keys sorted, so a value read back from `jsonb` (which reorders keys) serialises identically. */
export function canonicalJson(value: unknown): string {
  const plain: unknown = value === undefined ? null : JSON.parse(JSON.stringify(value) ?? 'null');
  const sortKeys = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(sortKeys);
    if (node && typeof node === 'object') {
      return Object.fromEntries(
        Object.entries(node)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, child]) => [key, sortKeys(child)])
      );
    }
    return node;
  };
  return JSON.stringify(sortKeys(plain));
}

/** Current format: covers every recorded field, including who acted, what they did, from where and when. */
export function hashOpsAuditEntryV2(previousChainHash: string, entry: OpsAuditHashInput): string {
  return sha256(
    `v2:${previousChainHash}:${canonicalJson([
      entry.opsUserId,
      entry.actionType,
      entry.actionStatus,
      entry.requestId,
      entry.requestIp,
      entry.requestPath,
      entry.method,
      entry.previousState ?? null,
      entry.newState ?? null,
      entry.summary ?? null,
      entry.createdAt.toISOString()
    ])}`
  );
}

/** Original format. Kept only to verify existing entries; depends on the key order the writer used. */
export function hashOpsAuditEntryV1(previousChainHash: string, entry: OpsAuditHashInput): string {
  return sha256(
    `${previousChainHash}:${JSON.stringify({
      requestId: entry.requestId,
      actionStatus: entry.actionStatus,
      requestPath: entry.requestPath,
      method: entry.method,
      previousState: entry.previousState,
      newState: entry.newState,
      summary: entry.summary
    })}`
  );
}

function* keyOrders(keys: string[]): Generator<string[]> {
  if (keys.length <= 1) {
    yield keys;
    return;
  }
  for (const key of keys) {
    for (const rest of keyOrders(keys.filter((other) => other !== key))) {
      yield [key, ...rest];
    }
  }
}

function containsObject(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsObject);
  return typeof value === 'object' && value !== null && Object.keys(value).length > 1;
}

function checkV1(row: OpsAuditChainRow, previousChainHash: string): 'match' | 'mismatch' | 'unverifiable' {
  // A column stored as NULL was left out of the hashed payload.
  const base: OpsAuditHashInput = {
    ...row,
    previousState: row.previousState ?? undefined,
    newState: row.newState ?? undefined,
    summary: row.summary ?? undefined
  };
  if (hashOpsAuditEntryV1(previousChainHash, base) === row.chainHash) return 'match';

  const summary = base.summary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    return containsObject(summary) || containsObject(base.previousState) || containsObject(base.newState)
      ? 'unverifiable'
      : 'mismatch';
  }
  const fields = summary as Record<string, unknown>;
  const keys = Object.keys(fields);
  if (keys.length > V1_MAX_PERMUTED_KEYS) return 'unverifiable';
  for (const order of keyOrders(keys)) {
    const reordered = Object.fromEntries(order.map((key) => [key, fields[key]]));
    if (hashOpsAuditEntryV1(previousChainHash, { ...base, summary: reordered }) === row.chainHash) return 'match';
  }
  const nested = Object.values(fields).some(containsObject);
  return nested || containsObject(base.previousState) || containsObject(base.newState) ? 'unverifiable' : 'mismatch';
}

/**
 * Checks a run of audit entries, oldest first.
 *
 * Every entry must match its own hash and point at an entry that exists, and no two entries may
 * point at the same one. Deleting the NEWEST entries cannot be detected from the table alone;
 * compare the reported latest hash with one noted earlier.
 *
 * @param rows - Entries in ascending `createdAt` order.
 * @param options.startsAtGenesis - True when `rows` is the whole table, so the first entry must be the first ever.
 */
export async function verifyOpsAuditChain(
  rows: readonly OpsAuditChainRow[],
  options: { startsAtGenesis: boolean }
): Promise<OpsAuditChainReport> {
  const known = new Set(rows.map((row) => row.chainHash));
  const usedPredecessors = new Set<string>();
  const issues: OpsAuditIssue[] = [];
  let issueCount = 0;
  let legacyEntries = 0;
  let unverifiableEntries = 0;
  let seenV2 = false;

  const report = (row: OpsAuditChainRow, kind: OpsAuditIssueKind): void => {
    issueCount += 1;
    if (issues.length < MAX_REPORTED_ISSUES) {
      issues.push({ id: row.id, requestId: row.requestId, createdAt: row.createdAt.toISOString(), kind });
    }
  };

  for (const [index, row] of rows.entries()) {
    // Recomputing hashes is CPU work; let other requests run in between.
    if (index % 200 === 199) await new Promise((resolve) => setImmediate(resolve));

    const previous = row.previousChainHash ?? OPS_AUDIT_GENESIS;
    const isWindowStart = index === 0;
    const predecessorKnown = isWindowStart
      ? !options.startsAtGenesis || previous === OPS_AUDIT_GENESIS
      : known.has(previous);
    if (!predecessorKnown) report(row, 'PREVIOUS_ENTRY_MISSING');
    if (usedPredecessors.has(previous)) report(row, 'DUPLICATE_POSITION');
    usedPredecessors.add(previous);

    if (row.hashVersion === OPS_AUDIT_HASH_VERSION) {
      seenV2 = true;
      if (hashOpsAuditEntryV2(previous, row) !== row.chainHash) report(row, 'CONTENT_CHANGED');
    } else if (row.hashVersion === 1) {
      legacyEntries += 1;
      if (seenV2) report(row, 'OLD_FORMAT_AFTER_NEW');
      const outcome = checkV1(row, previous);
      if (outcome === 'mismatch') report(row, 'CONTENT_CHANGED');
      if (outcome === 'unverifiable') unverifiableEntries += 1;
    } else {
      report(row, 'UNKNOWN_FORMAT');
    }
  }

  return {
    valid: issueCount === 0,
    checkedEntries: rows.length,
    issueCount,
    issues,
    legacyEntries,
    unverifiableEntries
  };
}
