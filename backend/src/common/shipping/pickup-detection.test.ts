import { describe, expect, it } from 'vitest';
import {
  isExistingPickupMessage,
  isPickupNotApplicableMessage,
  parsePickupSlot,
  payloadIndicatesExistingPickup
} from './pickup-detection';

describe('isExistingPickupMessage', () => {
  it('matches provider phrases for an already-arranged pickup', () => {
    const positives = [
      'Already in Pickup Queue.',
      'Pickup request already exists for this warehouse',
      'open pickup request pending',
      'A pickup is already scheduled for today',
      'duplicate pickup request',
      'pr_exist: true'
    ];
    for (const message of positives) {
      expect(isExistingPickupMessage(message)).toBe(true);
    }
  });

  it('does not match unrelated failures', () => {
    const negatives = [
      'ClientWarehouse matching query does not exist',
      'pickup location does not exist',
      'pickup address already deleted',
      'No open pickup request found',
      'Order already delivered, pickup cannot be generated',
      'Invalid shipment id',
      'Insufficient balance',
      'Pincode not serviceable',
      '',
      undefined,
      null,
      42
    ];
    for (const message of negatives) {
      expect(isExistingPickupMessage(message)).toBe(false);
    }
  });
});

describe('payloadIndicatesExistingPickup', () => {
  it('detects the signal across common message/error fields', () => {
    expect(payloadIndicatesExistingPickup({ message: 'Already in Pickup Queue.' })).toBe(true);
    expect(payloadIndicatesExistingPickup({ error: 'open pickup request pending' })).toBe(true);
    expect(payloadIndicatesExistingPickup({ error: ['pickup already exists'] })).toBe(true);
    expect(payloadIndicatesExistingPickup({ rmk: 'duplicate pickup' })).toBe(true);
  });

  it('returns false for a normal success payload', () => {
    expect(payloadIndicatesExistingPickup({ pickup_id: 12345, success: true })).toBe(false);
    expect(payloadIndicatesExistingPickup({ status: 1, pickup_token_number: 'PKP1' })).toBe(false);
  });
});

describe('payloadIndicatesExistingPickup scope', () => {
  it('reads the explicit flag and nested messages, not every key of the body', () => {
    expect(payloadIndicatesExistingPickup({ pr_exist: true, pickup_id: 1 })).toBe(true);
    expect(payloadIndicatesExistingPickup({ response: { data: 'Already in Pickup Queue.' } })).toBe(true);
    expect(payloadIndicatesExistingPickup({ pr_exist: false, pickup_id: 1 })).toBe(false);
    expect(payloadIndicatesExistingPickup({ note: 'open pickup window 10-18' })).toBe(false);
  });
});

describe('parsePickupSlot', () => {
  const MESSAGE = 'Pickup Request 9 Already Exist for 16 Jun in slot 18:00 - 21:00';

  it('reads the slot as IST in the current year', () => {
    expect(parsePickupSlot(MESSAGE, new Date('2026-06-15T10:00:00Z'))).toBe('2026-06-16T12:30:00.000Z');
  });

  it('rolls over the new year', () => {
    expect(parsePickupSlot('for 2 Jan in slot 10:00 - 12:00', new Date('2026-12-31T10:00:00Z'))).toBe(
      '2027-01-02T04:30:00.000Z'
    );
  });

  it('returns null when no slot is named', () => {
    expect(parsePickupSlot('Pickup request already exists')).toBeNull();
    expect(parsePickupSlot('for 99 Foo in slot 18:00')).toBeNull();
    expect(parsePickupSlot(undefined)).toBeNull();
  });
});

describe('isPickupNotApplicableMessage', () => {
  it("matches Shiprocket's refusal to raise a new pickup request", () => {
    const positives = [
      'Shiprocket rejected the request (HTTP 400): Invalid Status for pickup generation',
      'invalid status for pickup generation',
      'Pickup is not allowed for this shipment',
      'Cannot generate pickup for this AWB'
    ];
    for (const message of positives) {
      expect(isPickupNotApplicableMessage(message)).toBe(true);
    }
  });

  it('stays distinct from a proven already-scheduled pickup', () => {
    // "Invalid Status for pickup generation" must NOT be read as proof that a
    // pickup exists — that would tick "Pickup scheduled" on an unsubstantiated
    // signal (the shipment may instead be cancelled or already collected).
    expect(isExistingPickupMessage('Invalid Status for pickup generation')).toBe(false);
    expect(isPickupNotApplicableMessage('Already in Pickup Queue.')).toBe(false);
  });

  it('does not match unrelated failures or empty input', () => {
    const negatives = [
      'Invalid order id',
      'Ohh! This AWB has been cancelled.',
      'Request failed with status code 500',
      '',
      '   '
    ];
    for (const message of negatives) {
      expect(isPickupNotApplicableMessage(message)).toBe(false);
    }
    expect(isPickupNotApplicableMessage(null)).toBe(false);
    expect(isPickupNotApplicableMessage(42)).toBe(false);
  });
});
