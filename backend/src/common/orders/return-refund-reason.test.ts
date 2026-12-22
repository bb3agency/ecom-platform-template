import { describe, expect, it } from 'vitest';
import { buildReturnRefundReason, readReturnRequestIdFromRefundNotes } from './return-refund-reason';

describe('return refund reason', () => {
  it('survives the round trip through the provider notes', () => {
    const id = '0b9f2f0e-5a0c-4c0e-9a55-3f1d1f6f8f11';
    expect(readReturnRequestIdFromRefundNotes({ orderId: 'x', reason: buildReturnRefundReason(id) })).toBe(id);
  });

  it('ignores refunds that are not for a return, and empty notes', () => {
    expect(readReturnRequestIdFromRefundNotes({ reason: 'Order cancelled' })).toBeNull();
    expect(readReturnRequestIdFromRefundNotes([])).toBeNull();
    expect(readReturnRequestIdFromRefundNotes(undefined)).toBeNull();
  });
});
