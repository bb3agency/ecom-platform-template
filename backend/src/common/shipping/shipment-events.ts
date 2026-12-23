import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { mapShipmentWebhookStatus } from '@common/orders/webhook-status-mappers';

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

type StoredScan = { status: string; description: string; location: string | null; occurredAt: Date };

function words(text: string): string {
  return text.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
}

function second(time: Date): number {
  return Math.floor(time.getTime() / 1000);
}

/**
 * One scan told by two sources: the webhook, the courier's tracking, or tracking as an older version
 * stored it (a scan code as the status, the label as the text). Only asked about scans of one second.
 *
 * Two scans that both say more than their label ("Received at facility", "Added to bag") are
 * different ones, and so are two that mean different shipment statuses.
 */
function tellsTheSameScan(a: CourierScan, b: CourierScan): boolean {
  const [aLabel, aText, bLabel, bText] = [a.status, a.description, b.status, b.description].map(words) as [
    string,
    string,
    string,
    string
  ];
  if (aText === bText) {
    const [aStatus, bStatus] = [mapShipmentWebhookStatus(a.status), mapShipmentWebhookStatus(b.status)];
    return !aStatus || !bStatus || aStatus === bStatus;
  }
  const oneLabel = aLabel === bLabel || aLabel === bText || aText === bLabel;
  const onlyLabel = (text: string) => text === '' || text === aLabel || text === bLabel;
  return oneLabel && (onlyLabel(aText) || onlyLabel(bText));
}

/**
 * The scans of `scans` that are not in `stored`. A stored row accounts for one scan only, and the
 * row that is exactly the scan goes first, so two scans of one second are never taken for one.
 */
function pickNewScans<T extends CourierScan>(stored: ReadonlyArray<StoredScan>, scans: ReadonlyArray<T>): T[] {
  const free = new Set(stored);
  const seenText = new Set(stored.map(textKey));
  const notExact = scans.filter((scan) => {
    const occurredAt = parseTime(scan.occurredAt);
    const text = textKey(scan);
    if (!occurredAt) {
      // No usable time: matched on its text only.
      const known = seenText.has(text);
      seenText.add(text);
      return !known;
    }
    const same = stored.filter((row) => textKey(row) === text && second(row.occurredAt) === second(occurredAt));
    same.forEach((row) => free.delete(row));
    return same.length === 0;
  });
  return notExact.filter((scan) => {
    const occurredAt = parseTime(scan.occurredAt);
    if (!occurredAt) {
      return true;
    }
    for (const row of free) {
      if (second(row.occurredAt) === second(occurredAt) && tellsTheSameScan(row, scan)) {
        free.delete(row);
        return false;
      }
    }
    return true;
  });
}

const STORED_SCAN = { status: true, description: true, location: true, occurredAt: true } as const;

/** True when the courier's tracking already brought this scan. One without a time is never taken as known. */
export async function isScanStored(
  tx: Prisma.TransactionClient,
  shipmentId: string,
  scan: CourierScan
): Promise<boolean> {
  const occurredAt = parseTime(scan.occurredAt);
  if (!occurredAt) {
    return false;
  }
  const from = second(occurredAt) * 1000;
  const stored = await tx.shipmentEvent.findMany({
    where: { shipmentId, occurredAt: { gte: new Date(from), lt: new Date(from + 1000) } },
    select: STORED_SCAN
  });
  return pickNewScans(stored, [scan]).length === 0;
}

/**
 * Stores the courier's scan history without repeating scans that are already there.
 *
 * Every track call returns the WHOLE history, and ShipmentEvent has no unique key, so
 * `skipDuplicates` alone never skipped anything. Scans are compared by the second, because the
 * webhook and the tracking of one courier write the same scan with other words and precision.
 */
export async function recordNewShipmentScans(
  tx: Prisma.TransactionClient,
  shipmentId: string,
  scans: ReadonlyArray<CourierScan>
): Promise<void> {
  if (scans.length === 0) {
    return;
  }
  const stored = await tx.shipmentEvent.findMany({ where: { shipmentId }, select: STORED_SCAN });

  const rows = new Map<string, Prisma.ShipmentEventCreateManyInput>();
  for (const scan of pickNewScans(stored, scans)) {
    const occurredAt = parseTime(scan.occurredAt);
    const text = textKey(scan);
    const key = occurredAt ? `${text}@${occurredAt.toISOString()}` : text;
    if (rows.has(key)) {
      continue;
    }
    rows.set(key, {
      id: scanId(shipmentId, key),
      shipmentId,
      status: scan.status,
      description: scan.description,
      location: scan.location ?? null,
      occurredAt: occurredAt ?? new Date()
    });
  }
  if (rows.size > 0) {
    await tx.shipmentEvent.createMany({ data: [...rows.values()], skipDuplicates: true });
  }
}
