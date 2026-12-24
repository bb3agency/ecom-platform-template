import { describe, expect, it } from 'vitest';
import {
  cancelRefusedReview,
  isCourierCancellationLeftToMerchant,
  isMerchantOnlyShipmentNote,
  resolveShipmentReview,
  secondBookingReview,
  sharedParcelKeptReview
} from './shipment-review';

const review = (
  statusText: string,
  mappedStatus: Parameters<typeof resolveShipmentReview>[0]['mappedStatus'],
  orderStatus: Parameters<typeof resolveShipmentReview>[0]['orderStatus'] = 'SHIPPED'
) => resolveShipmentReview({ statusText, mappedStatus, orderStatus, awb: 'AWB1' });

describe('resolveShipmentReview', () => {
  it('names the reports a person has to decide on', () => {
    expect(review('PARTIAL_DELIVERED', null)?.kind).toBe('PARTIAL_DELIVERY');
    expect(review('Lost', 'FAILED_DELIVERY')?.kind).toBe('LOST_OR_DAMAGED');
    expect(review('RTO Delivered', 'RTO_DELIVERED')?.kind).toBe('RETURNED_TO_SELLER');
    expect(review('RTO Initiated', 'RTO_INITIATED')?.kind).toBe('RETURN_STARTED');
    expect(review('Pickup Error', 'BOOKED')?.kind).toBe('PICKUP_PROBLEM');
    expect(review('Cancellation Requested', null)?.kind).toBe('CANCELLATION_REQUESTED');
  });

  it('stays silent for ordinary statuses', () => {
    expect(review('In Transit', 'IN_TRANSIT')).toBeNull();
    expect(review('Undelivered', 'FAILED_DELIVERY')).toBeNull();
    expect(review('Delivered', 'DELIVERED')).toBeNull();
    expect(review('some_new_state', null)).toBeNull();
  });

  it('on a cancelled order only a delivery is news', () => {
    expect(review('RTO Delivered', 'RTO_DELIVERED', 'CANCELLED')).toBeNull();
    expect(review('Delivered', 'DELIVERED', 'CANCELLED')?.kind).toBe('DELIVERED_AFTER_CANCEL');
  });

  it('marks its notes as merchant-only', () => {
    expect(isMerchantOnlyShipmentNote(review('Lost', null)?.note ?? null)).toBe(true);
    expect(isMerchantOnlyShipmentNote(cancelRefusedReview('AWB1').note)).toBe(true);
    expect(isMerchantOnlyShipmentNote('Shipment status changed to Delivered')).toBe(false);
    expect(isMerchantOnlyShipmentNote(null)).toBe(false);
  });

  it('names the other orders in a shared parcel, and both AWBs of a second booking', () => {
    const shared = sharedParcelKeptReview('AWB1', ['ORD-1', 'ORD-2']);
    expect(shared.detail).toContain('ORD-1, ORD-2');
    const second = secondBookingReview('AWB2', 'AWB1');
    expect(second.detail).toMatch(/AWB1.+AWB2/);
    for (const { note, email } of [shared, second]) {
      expect(isMerchantOnlyShipmentNote(note)).toBe(true);
      expect(email).toBe(true);
      expect(isCourierCancellationLeftToMerchant([{ note }], 'AWB1')).toBe(false);
      expect(isCourierCancellationLeftToMerchant([{ note }], 'AWB2')).toBe(false);
    }
  });

  it('remembers per parcel that a courier cancellation was left to the merchant', () => {
    const note = review('Cancelled', 'CANCELLED', 'OUT_FOR_DELIVERY')?.note ?? null;
    expect(isCourierCancellationLeftToMerchant([{ note: null }, { note }], 'AWB1')).toBe(true);
    // Shipped again: the next parcel follows the ordinary rule.
    expect(isCourierCancellationLeftToMerchant([{ note }], 'AWB2')).toBe(false);
    expect(isCourierCancellationLeftToMerchant([{ note }], 'AWB')).toBe(false);
    expect(isCourierCancellationLeftToMerchant([], 'AWB1')).toBe(false);
    // Another report on the same parcel is not that decision.
    const lost = review('Lost', 'FAILED_DELIVERY', 'OUT_FOR_DELIVERY')?.note ?? null;
    expect(isCourierCancellationLeftToMerchant([{ note: lost }], 'AWB1')).toBe(false);
  });
});
