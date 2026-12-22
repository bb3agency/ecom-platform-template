import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';

export type CourierScan = {
  status: string;
  description: string;
  location?: string | null | undefined;
  occurredAt?: string | Date | null | undefined;
};

function parseTime(raw: CourierScan['occurredAt']): Date | null {
  if (!raw) {
    return null;
  }
  const parsed = raw instanceof Date ? raw : new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function textKey(scan: CourierScan): string {
  return JSON.stringify([scan.status, scan.description, scan.location ?? null]);
}

/** Same scan, same id: two syncs running at once cannot both insert it. */
function scanId(shipmentId: string, key: string): string {
  const hex = createHash('sha256').update(`${shipmentId}|${key}`).digest('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), `5${hex.slice(13, 16)}`, `a${hex.slice(17, 20)}`, hex.slice(20, 32)].join('-');
}

/**
 * Stores the courier's scan history without repeating scans that are already there.
 *
 * Every track call returns the WHOLE history, and ShipmentEvent has no unique key, so
 * `skipDuplicates` alone never skipped anything. A scan is the same when status, text,
 * location and time match; a scan without a usable time is matched on its text only.
 */
export async function recordNewShipmentScans(
  tx: Prisma.TransactionClient,
  shipmentId: string,
  scans: ReadonlyArray<CourierScan>
): Promise<void> {
  if (scans.length === 0) {
    return;
  }
  const stored = await tx.shipmentEvent.findMany({
    where: { shipmentId },
    select: { status: true, description: true, location: true, occurredAt: true }
  });
  const seenTimed = new Set(stored.map((event) => `${textKey(event)}@${event.occurredAt.toISOString()}`));
  const seenText = new Set(stored.map((event) => textKey(event)));

  const rows: Prisma.ShipmentEventCreateManyInput[] = [];
  for (const scan of scans) {
    const occurredAt = parseTime(scan.occurredAt);
    const text = textKey(scan);
    const key = occurredAt ? `${text}@${occurredAt.toISOString()}` : text;
    if (occurredAt ? seenTimed.has(key) : seenText.has(text)) {
      continue;
    }
    seenTimed.add(key);
    seenText.add(text);
    rows.push({
      id: scanId(shipmentId, key),
      shipmentId,
      status: scan.status,
      description: scan.description,
      location: scan.location ?? null,
      occurredAt: occurredAt ?? new Date()
    });
  }
  if (rows.length > 0) {
    await tx.shipmentEvent.createMany({ data: rows, skipDuplicates: true });
  }
}
