import type { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { recordNewShipmentScans } from './shipment-events';

type Row = {
  id: string;
  shipmentId: string;
  status: string;
  description: string;
  location: string | null;
  occurredAt: Date;
};

/** In-memory ShipmentEvent table that enforces the primary key, like Postgres does. */
function fakeTable() {
  const rows: Row[] = [];
  const tx = {
    shipmentEvent: {
      findMany: async ({ where }: { where: { shipmentId: string } }) =>
        rows.filter((row) => row.shipmentId === where.shipmentId),
      createMany: async ({ data }: { data: Row[] }) => {
        for (const row of data) {
          if (!rows.some((existing) => existing.id === row.id)) rows.push(row);
        }
      }
    }
  } as unknown as Prisma.TransactionClient;
  return { rows, tx };
}

const HISTORY = [
  { status: 'PU', description: 'Picked up', location: 'Pune', occurredAt: '2026-12-01T10:00:00.000Z' },
  { status: 'IT', description: 'In transit', location: 'Mumbai', occurredAt: '2026-12-02T10:00:00.000Z' },
  { status: 'NOTE', description: 'No timestamp from the courier' }
];

describe('recordNewShipmentScans', () => {
  it('stores each scan once however often the courier history is synced', async () => {
    const { rows, tx } = fakeTable();
    await recordNewShipmentScans(tx, 's1', HISTORY);
    await recordNewShipmentScans(tx, 's1', HISTORY);
    await recordNewShipmentScans(tx, 's1', [
      ...HISTORY,
      { status: 'OFD', description: 'Out for delivery', location: 'Mumbai', occurredAt: '2026-12-03T04:00:00.000Z' }
    ]);
    expect(rows.map((row) => row.status)).toEqual(['PU', 'IT', 'NOTE', 'OFD']);
  });

  it('does not repeat scans stored earlier under another id', async () => {
    const { rows, tx } = fakeTable();
    rows.push({
      id: 'legacy-random-id',
      shipmentId: 's1',
      status: 'PU',
      description: 'Picked up',
      location: 'Pune',
      occurredAt: new Date('2026-12-01T10:00:00.000Z')
    });
    await recordNewShipmentScans(tx, 's1', HISTORY);
    expect(rows.filter((row) => row.status === 'PU')).toHaveLength(1);
  });

  it('gives the same scan the same id, so a concurrent sync cannot double it', async () => {
    const first = fakeTable();
    const second = fakeTable();
    await recordNewShipmentScans(first.tx, 's1', HISTORY);
    await recordNewShipmentScans(second.tx, 's1', HISTORY);
    expect(first.rows.map((row) => row.id)).toEqual(second.rows.map((row) => row.id));
    expect(first.rows[0]?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
