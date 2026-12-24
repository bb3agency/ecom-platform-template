import { describe, expect, it } from 'vitest';
import { courierRefusingLogin, isParcelUnknownToCourier } from './courier-refusal';

describe('courierRefusingLogin', () => {
  it.each([
    ['Delhivery API error 401: Invalid token', 'Delhivery'],
    ['Delhivery API error 403: Forbidden', 'Delhivery'],
    ['Shiprocket auth HTTP 400', 'Shiprocket'],
    ['Shiprocket request failed (HTTP 401)', 'Shiprocket'],
    ['Shiprocket rejected the request (HTTP 403): Unauthorized', 'Shiprocket'],
    ['Delhivery API error 400: pin code 401101 is not served', null],
    ['Shiprocket auth HTTP 429', null],
    ['Shiprocket auth HTTP 503', null],
    ['Shiprocket rejected the request (HTTP 422): awb 401', null],
    ['Shipping provider temporarily unavailable', null]
  ])('%s -> %s', (message, courier) => {
    expect(courierRefusingLogin(new Error(message))).toBe(courier);
  });
});

describe('isParcelUnknownToCourier', () => {
  it.each([
    ['Shiprocket rejected the request (HTTP 404): AWB not found', true],
    ['Delhivery API error 400: Invalid waybill', true],
    ['Shiprocket auth HTTP 400', false],
    ['Shiprocket request failed (HTTP 401)', false],
    ['Shiprocket request failed (HTTP 429)', false],
    ['Delhivery API error 503: busy', false],
    ['The operation was aborted due to timeout', false],
    ['Shipping provider temporarily unavailable', false]
  ])('%s -> %s', (message, unknown) => {
    expect(isParcelUnknownToCourier(new Error(message))).toBe(unknown);
  });
});
