import { createHmac } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * Durable, tamper-evident audit hash chains stored in Postgres.
 *
 * They replace a head kept in Redis (a flush silently restarted the chain at
 * GENESIS) and entries kept in container-local files (lost on rebuild, split
 * across replicas, and rewritten by retention). Here:
 *   - the head row and the entry commit together, or not at all;
 *   - the head row's lock serialises appends across every API replica and worker;
 *   - a chain start and a retention cut are themselves chained entries
 *     (GENESIS / CHECKPOINT), so neither can look like, or hide, a break.
 *
 * The OPS audit chain (`OpsAuditLog`) is separate and is not handled here.
 */

export const ADMIN_AUDIT_CHAIN = 'admin';
export const REPLAY_AUDIT_CHAIN = 'analytics-replay';
export const AUDIT_CHAINS = [ADMIN_AUDIT_CHAIN, REPLAY_AUDIT_CHAIN] as const;
export type AuditChainName = (typeof AUDIT_CHAINS)[number];

/**
 * How long the admin chain is kept: two years. An audit log is read long after the event, unlike a
 * debug log. PCI DSS 10.5.1 asks for at least 12 months and India's DPDP Rules 2025 (rule 6) for
 * one year; the second year leaves room for an investigation that starts late.
 */
export const ADMIN_AUDIT_RETENTION_DAYS = 730;

type AuditEntryKind = 'GENESIS' | 'ENTRY' | 'CHECKPOINT';

const GENESIS_PREVIOUS_HASH = 'GENESIS';
const VERIFY_BATCH_SIZE = 500;

type AuditChainTx = Pick<Prisma.TransactionClient, 'auditChainHead' | 'auditChainEntry'>;
export type AuditChainPrisma = Pick<PrismaClient, 'auditChainHead' | 'auditChainEntry' | '$transaction'>;

/** HMAC key for the chains. Null when neither variable is set. */
export function resolveAuditChainSecret(env: Record<string, string | undefined> = process.env): string | null {
  return env.AUDIT_ANCHOR_SECRET?.trim() || env.JWT_SECRET?.trim() || null;
}

function requireSecret(): string {
  const secret = resolveAuditChainSecret();
  if (!secret) {
    throw new Error('Audit chain key is not configured (AUDIT_ANCHOR_SECRET or JWT_SECRET)');
  }
  return secret;
}

/** Identifies a key without revealing it, so entries signed with a rotated key can be told apart. */
function keyIdFor(secret: string): string {
  return createHmac('sha256', secret).update('audit-chain-key-id').digest('hex').slice(0, 16);
}

function hashEntry(
  secret: string,
  entry: { chain: string; sequence: number; kind: string; previousHash: string; payload: string }
): string {
  return createHmac('sha256', secret)
    .update(`${entry.chain}:${entry.sequence}:${entry.kind}:${entry.previousHash}:${entry.payload}`)
    .digest('hex');
}

/**
 * Starts a chain if it does not exist yet. `describePredecessor` is only called
 * when the chain really is new; its result is written into the GENESIS entry, so
 * where the chain begins, and what came before it, is recorded rather than implied.
 */
export async function ensureAuditChain(
  prisma: AuditChainPrisma,
  chain: AuditChainName,
  describePredecessor?: () => Promise<Record<string, unknown>>
): Promise<void> {
  const existing = await prisma.auditChainHead.findUnique({ where: { chain }, select: { id: true } });
  if (existing) return;

  const secret = requireSecret();
  const payload = JSON.stringify({
    startedAt: new Date().toISOString(),
    predecessor: describePredecessor ? await describePredecessor() : null
  });
  const genesis = { chain, sequence: 0, kind: 'GENESIS', previousHash: GENESIS_PREVIOUS_HASH, payload };
  const chainHash = hashEntry(secret, genesis);

  await prisma.$transaction(async (tx) => {
    // ON CONFLICT DO NOTHING: a replica that lost the race adds nothing.
    const created = await tx.auditChainHead.createMany({
      data: [{ chain, sequence: 0, chainHash }],
      skipDuplicates: true
    });
    if (created.count === 0) return;
    await tx.auditChainEntry.create({ data: { ...genesis, chainHash, keyId: keyIdFor(secret) } });
  });
}

/**
 * Appends one entry inside the caller's transaction, so the audited change and
 * its record commit together. `ensureAuditChain` must have run first.
 */
export async function appendAuditChainEntryInTx(
  tx: AuditChainTx,
  chain: AuditChainName,
  payload: Record<string, unknown>,
  kind: AuditEntryKind = 'ENTRY'
): Promise<{ sequence: number; chainHash: string }> {
  const secret = requireSecret();
  // This UPDATE takes the row lock and holds it to commit: the hash it returns is
  // the true predecessor and nobody else can chain onto it.
  const head = await tx.auditChainHead.update({
    where: { chain },
    data: { sequence: { increment: 1 } },
    select: { sequence: true, chainHash: true }
  });
  const entry = {
    chain,
    sequence: head.sequence,
    kind,
    previousHash: head.chainHash,
    payload: JSON.stringify(payload)
  };
  const chainHash = hashEntry(secret, entry);
  await tx.auditChainEntry.create({ data: { ...entry, chainHash, keyId: keyIdFor(secret) } });
  await tx.auditChainHead.update({ where: { chain }, data: { chainHash } });
  return { sequence: head.sequence, chainHash };
}

/** Appends one entry in its own transaction. Resolves only once it is durable. */
export async function appendAuditChainEntry(
  prisma: AuditChainPrisma,
  chain: AuditChainName,
  payload: Record<string, unknown>
): Promise<{ sequence: number; chainHash: string }> {
  return prisma.$transaction((tx) => appendAuditChainEntryInTx(tx, chain, payload));
}

/**
 * Removes entries older than `cutoff`, leaving a chained CHECKPOINT that names the
 * last removed entry and its hash. The survivors therefore still verify.
 */
export async function pruneAuditChain(
  prisma: AuditChainPrisma,
  chain: AuditChainName,
  cutoff: Date
): Promise<number> {
  const newestExpired = { where: { chain, createdAt: { lt: cutoff } }, orderBy: { sequence: 'desc' as const } };
  const candidate = await prisma.auditChainEntry.findFirst({ ...newestExpired, select: { id: true } });
  if (!candidate) return 0;

  return prisma.$transaction(async (tx) => {
    // Re-read under the head lock so two pruners cannot both cut the same range.
    await tx.auditChainHead.update({ where: { chain }, data: { sequence: { increment: 0 } } });
    const last = await tx.auditChainEntry.findFirst({
      ...newestExpired,
      select: { sequence: true, chainHash: true }
    });
    if (!last) return 0;
    const range = { chain, sequence: { lte: last.sequence } };
    const entriesRemoved = await tx.auditChainEntry.count({ where: range });
    await appendAuditChainEntryInTx(
      tx,
      chain,
      {
        prunedThroughSequence: last.sequence,
        prunedThroughHash: last.chainHash,
        entriesRemoved,
        cutoff: cutoff.toISOString()
      },
      'CHECKPOINT'
    );
    await tx.auditChainEntry.deleteMany({ where: range });
    return entriesRemoved;
  });
}

export type AuditChainVerification = {
  chain: AuditChainName;
  valid: boolean;
  entriesChecked: number;
  /** Entries signed with a key other than the current one: linkage checked, HMAC not. */
  entriesWithOtherKey: number;
  firstBreak: { sequence: number; reason: string } | null;
};

function parseCheckpoint(payload: string): { sequence: number; hash: string } | null {
  try {
    const parsed = JSON.parse(payload) as { prunedThroughSequence?: unknown; prunedThroughHash?: unknown };
    return typeof parsed.prunedThroughSequence === 'number' && typeof parsed.prunedThroughHash === 'string'
      ? { sequence: parsed.prunedThroughSequence, hash: parsed.prunedThroughHash }
      : null;
  } catch {
    return null;
  }
}

/** Walks a chain from its first surviving entry to its head and reports the first break. */
export async function verifyAuditChain(
  prisma: Pick<PrismaClient, 'auditChainHead' | 'auditChainEntry'>,
  chain: AuditChainName
): Promise<AuditChainVerification> {
  const secret = requireSecret();
  const currentKeyId = keyIdFor(secret);
  const result: AuditChainVerification = {
    chain,
    valid: true,
    entriesChecked: 0,
    entriesWithOtherKey: 0,
    firstBreak: null
  };
  const broken = (sequence: number, reason: string): AuditChainVerification => ({
    ...result,
    valid: false,
    firstBreak: { sequence, reason }
  });

  // Read the head first: entries appended while we walk are simply not covered.
  const head = await prisma.auditChainHead.findUnique({ where: { chain } });
  if (!head) {
    const orphan = await prisma.auditChainEntry.findFirst({ where: { chain }, orderBy: { sequence: 'asc' } });
    return orphan ? broken(orphan.sequence, 'chain head is missing') : result;
  }

  let first: { sequence: number; previousHash: string } | null = null;
  let previous: { sequence: number; chainHash: string } | null = null;
  let checkpoint: { sequence: number; hash: string } | null = null;

  for (;;) {
    const batch: Array<{
      sequence: number;
      kind: string;
      payload: string;
      previousHash: string;
      chainHash: string;
      keyId: string;
    }> = await prisma.auditChainEntry.findMany({
      where: { chain, sequence: { gt: previous?.sequence ?? -1, lte: head.sequence } },
      orderBy: { sequence: 'asc' },
      take: VERIFY_BATCH_SIZE
    });
    for (const entry of batch) {
      if (previous) {
        if (entry.sequence !== previous.sequence + 1) {
          return broken(previous.sequence + 1, 'entry is missing');
        }
        if (entry.previousHash !== previous.chainHash) {
          return broken(entry.sequence, 'entry does not link to its predecessor');
        }
      } else {
        first = { sequence: entry.sequence, previousHash: entry.previousHash };
      }
      if (entry.keyId === currentKeyId) {
        if (hashEntry(secret, { chain, ...entry }) !== entry.chainHash) {
          return broken(entry.sequence, 'entry content does not match its hash');
        }
      } else {
        result.entriesWithOtherKey += 1;
      }
      if (entry.kind === 'CHECKPOINT') {
        checkpoint = parseCheckpoint(entry.payload);
      }
      previous = { sequence: entry.sequence, chainHash: entry.chainHash };
      result.entriesChecked += 1;
    }
    if (batch.length < VERIFY_BATCH_SIZE) break;
  }

  if (!first || !previous) return broken(0, 'chain has no entries');
  if (first.sequence !== 0) {
    // Only a retention CHECKPOINT may explain a missing beginning.
    if (checkpoint?.sequence !== first.sequence - 1 || checkpoint.hash !== first.previousHash) {
      return broken(first.sequence, 'earlier entries were removed without a retention checkpoint');
    }
  } else if (first.previousHash !== GENESIS_PREVIOUS_HASH) {
    return broken(0, 'chain does not start at a genesis entry');
  }
  if (previous.sequence !== head.sequence || previous.chainHash !== head.chainHash) {
    return broken(previous.sequence + 1, 'newest entries are missing (head does not match the last entry)');
  }
  return result;
}
