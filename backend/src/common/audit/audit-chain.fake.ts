import type { AuditChainPrisma } from './audit-chain';

/** In-memory stand-in for the two audit-chain tables. Test support only. */
export type FakeAuditEntry = {
  chain: string;
  sequence: number;
  kind: string;
  payload: string;
  previousHash: string;
  chainHash: string;
  keyId: string;
  createdAt: Date;
};

type SequenceFilter = { gt?: number; lte?: number };
type EntryWhere = { chain: string; sequence?: SequenceFilter; createdAt?: { lt: Date } };

export function createFakeAuditChainStore() {
  const heads = new Map<string, { id: string; chain: string; sequence: number; chainHash: string }>();
  const entries: FakeAuditEntry[] = [];

  const matches = (entry: FakeAuditEntry, where: EntryWhere) =>
    entry.chain === where.chain &&
    (where.sequence?.gt === undefined || entry.sequence > where.sequence.gt) &&
    (where.sequence?.lte === undefined || entry.sequence <= where.sequence.lte) &&
    (where.createdAt === undefined || entry.createdAt < where.createdAt.lt);
  const select = (where: EntryWhere, direction: 'asc' | 'desc') =>
    entries
      .filter((entry) => matches(entry, where))
      .sort((a, b) => (direction === 'asc' ? a.sequence - b.sequence : b.sequence - a.sequence));

  const delegates = {
    auditChainHead: {
      findUnique: async ({ where }: { where: { chain: string } }) => {
        const head = heads.get(where.chain);
        return head ? { ...head } : null;
      },
      createMany: async ({ data }: { data: Array<{ chain: string; sequence: number; chainHash: string }> }) => {
        let count = 0;
        for (const row of data) {
          if (heads.has(row.chain)) continue;
          heads.set(row.chain, { id: `head-${row.chain}`, ...row });
          count += 1;
        }
        return { count };
      },
      update: async ({
        where,
        data
      }: {
        where: { chain: string };
        data: { sequence?: { increment: number }; chainHash?: string };
      }) => {
        const head = heads.get(where.chain);
        if (!head) throw new Error('Record to update not found.');
        if (data.sequence) head.sequence += data.sequence.increment;
        if (data.chainHash !== undefined) head.chainHash = data.chainHash;
        return { ...head };
      }
    },
    auditChainEntry: {
      create: async ({ data }: { data: Omit<FakeAuditEntry, 'createdAt'> }) => {
        const row = { ...data, createdAt: new Date() };
        entries.push(row);
        return row;
      },
      findFirst: async ({ where, orderBy }: { where: EntryWhere; orderBy: { sequence: 'asc' | 'desc' } }) =>
        select(where, orderBy.sequence)[0] ?? null,
      findMany: async ({ where, take }: { where: EntryWhere; take: number }) => select(where, 'asc').slice(0, take),
      count: async ({ where }: { where: EntryWhere }) => select(where, 'asc').length,
      deleteMany: async ({ where }: { where: EntryWhere }) => {
        const doomed = new Set(select(where, 'asc'));
        const kept = entries.filter((entry) => !doomed.has(entry));
        entries.splice(0, entries.length, ...kept);
        return { count: doomed.size };
      }
    }
  };

  /** Restores both tables if the callback throws, like a real rollback. */
  const runWithRollback = async <T>(fn: () => Promise<T>): Promise<T> => {
    const headSnapshot = [...heads].map(([key, head]) => [key, { ...head }] as const);
    const entrySnapshot = entries.map((entry) => ({ ...entry }));
    try {
      return await fn();
    } catch (error) {
      heads.clear();
      headSnapshot.forEach(([key, head]) => heads.set(key, head));
      entries.splice(0, entries.length, ...entrySnapshot);
      throw error;
    }
  };

  const prisma = {
    ...delegates,
    $transaction: (fn: (tx: typeof delegates) => Promise<unknown>) => runWithRollback(() => fn(delegates))
  } as unknown as AuditChainPrisma;

  return { prisma, delegates, heads, entries, runWithRollback };
}
