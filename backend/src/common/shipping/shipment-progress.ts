import type { ShipmentStatus } from '@prisma/client';

/** How far along a shipment is. A larger number is later in the normal journey. */
const RANK: Record<ShipmentStatus, number> = {
  PENDING: 0,
  BOOKED: 1,
  PICKED_UP: 2,
  IN_TRANSIT: 3,
  OUT_FOR_DELIVERY: 4,
  FAILED_DELIVERY: 5,
  RTO_INITIATED: 6,
  RTO_DELIVERED: 7,
  DELIVERED: 7,
  CANCELLED: 7
};

/**
 * Decides whether a PUSHED courier event may change the shipment status.
 *
 * Webhooks are retried and queued, so they arrive out of order: a late IN_TRANSIT after
 * DELIVERED must not walk the shipment back. But going "back" is often real: a failed
 * attempt returns to the hub and goes out again, and an undelivered parcel turns into an
 * RTO. The event's own time tells the two apart, so an event may step back only when it
 * really happened after the latest scan we know about. Without a usable time only forward
 * steps are taken. The status poll and "Check courier" read the courier's CURRENT state and
 * therefore do not need this rule.
 */
export function shouldApplyShipmentStatus(input: {
  current: ShipmentStatus;
  next: ShipmentStatus;
  /** When the event happened, or null when the courier did not say. */
  occurredAt: Date | null;
  /** Time of the latest scan already recorded for this shipment, or null when there is none. */
  latestScanAt: Date | null;
}): boolean {
  const { current, next, occurredAt, latestScanAt } = input;
  if (current === next) {
    return false;
  }
  const timed = occurredAt !== null && latestScanAt !== null;
  const newer = timed && occurredAt.getTime() > latestScanAt.getTime();
  const older = timed && occurredAt.getTime() < latestScanAt.getTime();

  if (current === 'RTO_DELIVERED') {
    return false;
  }
  if (current === 'DELIVERED') {
    // A wrong "delivered" scan that the courier later corrects to a return.
    return newer && (next === 'RTO_INITIATED' || next === 'RTO_DELIVERED');
  }
  if (current === 'CANCELLED') {
    // A cancellation the courier did not honour: the parcel is demonstrably still moving.
    return newer && RANK[next] >= RANK.PICKED_UP;
  }
  if (next === 'DELIVERED' || next === 'RTO_DELIVERED') {
    return true;
  }
  if (RANK[next] > RANK[current]) {
    return !older;
  }
  return newer;
}
