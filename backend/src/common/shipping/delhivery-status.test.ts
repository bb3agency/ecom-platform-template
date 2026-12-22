import { describe, expect, it } from 'vitest';
import { mapShipmentWebhookStatus } from '@common/orders/webhook-status-mappers';
import { resolveDelhiveryStatus } from './delhivery-status';

const mapped = (status: string | undefined, type: string | undefined) => {
  const resolved = resolveDelhiveryStatus(status, type);
  return resolved ? mapShipmentWebhookStatus(resolved) : null;
};

describe('resolveDelhiveryStatus', () => {
  it('reads DL + RTO as returned to the seller, never as delivered', () => {
    expect(mapped('RTO', 'DL')).toBe('RTO_DELIVERED');
    expect(mapped('Delivered', 'DL')).toBe('DELIVERED');
    expect(mapped('DTO', 'DL')).toBeNull();
  });

  it('reads the forward leg (UD) by its status text', () => {
    expect(mapped('Manifested', 'UD')).toBe('BOOKED');
    expect(mapped('Not Picked', 'UD')).toBe('BOOKED');
    expect(mapped('In Transit', 'UD')).toBe('IN_TRANSIT');
    expect(mapped('Pending', 'UD')).toBe('IN_TRANSIT');
    expect(mapped('Dispatched', 'UD')).toBe('OUT_FOR_DELIVERY');
    expect(mapped('LOST', 'UD')).toBe('FAILED_DELIVERY');
    expect(mapped('Delivered', 'UD')).toBe('IN_TRANSIT');
  });

  it('reads every return-leg (RT) scan as on its way back, not arrived and not forward', () => {
    expect(mapped('In Transit', 'RT')).toBe('RTO_INITIATED');
    expect(mapped('Pending', 'RT')).toBe('RTO_INITIATED');
    expect(mapped('Dispatched', 'RT')).toBe('RTO_INITIATED');
  });

  it('falls back to whichever half is present', () => {
    expect(resolveDelhiveryStatus('In Transit', undefined)).toBe('In Transit');
    expect(resolveDelhiveryStatus(undefined, 'OFD')).toBe('OFD');
    expect(resolveDelhiveryStatus('', '')).toBeNull();
  });
});
