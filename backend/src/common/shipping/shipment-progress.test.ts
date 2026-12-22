import { describe, expect, it } from 'vitest';
import { shouldApplyShipmentStatus } from './shipment-progress';

const at = (iso: string) => new Date(iso);
const NOON = at('2026-12-01T12:00:00Z');
const LATER = at('2026-12-01T18:00:00Z');
const EARLIER = at('2026-12-01T06:00:00Z');

const apply = (
  current: Parameters<typeof shouldApplyShipmentStatus>[0]['current'],
  next: Parameters<typeof shouldApplyShipmentStatus>[0]['next'],
  occurredAt: Date | null,
  latestScanAt: Date | null = NOON
) => shouldApplyShipmentStatus({ current, next, occurredAt, latestScanAt });

describe('shouldApplyShipmentStatus', () => {
  it('ignores a late event that would walk the shipment back', () => {
    expect(apply('DELIVERED', 'IN_TRANSIT', EARLIER)).toBe(false);
    expect(apply('DELIVERED', 'IN_TRANSIT', LATER)).toBe(false);
    expect(apply('OUT_FOR_DELIVERY', 'IN_TRANSIT', EARLIER)).toBe(false);
    expect(apply('OUT_FOR_DELIVERY', 'IN_TRANSIT', null)).toBe(false);
    expect(apply('OUT_FOR_DELIVERY', 'FAILED_DELIVERY', EARLIER)).toBe(false);
  });

  it('accepts real steps back and corrections that happened after the latest scan', () => {
    expect(apply('OUT_FOR_DELIVERY', 'IN_TRANSIT', LATER)).toBe(true);
    expect(apply('FAILED_DELIVERY', 'OUT_FOR_DELIVERY', LATER)).toBe(true);
    expect(apply('FAILED_DELIVERY', 'RTO_INITIATED', LATER)).toBe(true);
    expect(apply('OUT_FOR_DELIVERY', 'RTO_INITIATED', LATER)).toBe(true);
    expect(apply('DELIVERED', 'RTO_INITIATED', LATER)).toBe(true);
  });

  it('accepts forward steps when a time is missing', () => {
    expect(apply('BOOKED', 'IN_TRANSIT', null, null)).toBe(true);
    expect(apply('IN_TRANSIT', 'OUT_FOR_DELIVERY', LATER, null)).toBe(true);
    expect(apply('OUT_FOR_DELIVERY', 'RTO_INITIATED', null)).toBe(true);
  });

  it('always accepts arrival, whatever the clock says', () => {
    expect(apply('IN_TRANSIT', 'DELIVERED', EARLIER)).toBe(true);
    expect(apply('RTO_INITIATED', 'RTO_DELIVERED', EARLIER)).toBe(true);
  });

  it('does not refund on a cancellation older than the latest scan', () => {
    expect(apply('IN_TRANSIT', 'CANCELLED', EARLIER)).toBe(false);
    expect(apply('IN_TRANSIT', 'CANCELLED', LATER)).toBe(true);
  });

  it('reopens a cancelled shipment only when it is proven to be moving', () => {
    expect(apply('CANCELLED', 'IN_TRANSIT', LATER)).toBe(true);
    expect(apply('CANCELLED', 'IN_TRANSIT', EARLIER)).toBe(false);
    expect(apply('CANCELLED', 'BOOKED', LATER)).toBe(false);
  });
});
