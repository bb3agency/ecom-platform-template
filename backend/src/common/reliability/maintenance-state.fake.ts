import type { MaintenanceStatePrismaLike, MaintenanceStateRecord } from './maintenance-state';

type Row = NonNullable<Awaited<ReturnType<MaintenanceStatePrismaLike['maintenanceState']['findUnique']>>>;

const toRow = (record: MaintenanceStateRecord): Row => ({
  ...record,
  pendingUntil: record.pendingUntil ? new Date(record.pendingUntil) : null,
  activatedAt: record.activatedAt ? new Date(record.activatedAt) : null,
  setAt: new Date(record.setAt),
  updatedAt: new Date(record.updatedAt)
});

/**
 * In-memory stand-in for the MaintenanceState row (tests only). It evaluates the
 * `where` of `updateMany` for real, so lost compare-and-set races behave as in Postgres.
 */
export function createFakeMaintenanceState(initial: MaintenanceStateRecord | null = null) {
  let row: Row | null = initial ? toRow(initial) : null;
  let down = false;
  const guard = (): void => {
    if (down) throw new Error('database unavailable');
  };
  const maintenanceState: MaintenanceStatePrismaLike['maintenanceState'] = {
    findUnique: async () => {
      guard();
      return row;
    },
    upsert: async ({ create, update }) => {
      guard();
      row = { ...(row ? update : create), updatedAt: new Date() };
      return row;
    },
    updateMany: async ({ where, data }) => {
      guard();
      if (
        !row ||
        row.mode !== where.mode ||
        row.phase !== where.phase ||
        row.setAt.getTime() !== where.setAt.getTime()
      ) {
        return { count: 0 };
      }
      row = { ...data, updatedAt: new Date() };
      return { count: 1 };
    }
  };
  return {
    prisma: { maintenanceState } satisfies MaintenanceStatePrismaLike,
    current: () => row,
    /** Changes the row the way another process or an operator elsewhere would. */
    replace: (record: MaintenanceStateRecord | null): void => {
      row = record ? toRow(record) : null;
    },
    setDown: (value: boolean): void => {
      down = value;
    }
  };
}
