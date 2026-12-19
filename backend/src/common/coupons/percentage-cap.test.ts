import { CouponType } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  clampStoredCouponPercentage,
  couponPercentageFieldError,
  isCouponPercentageWithinCap,
  isPercentageCouponType,
  MAX_COUPON_PERCENTAGE
} from './percentage-cap';

describe('coupon percentage cap', () => {
  it('caps a percentage coupon below 100 so a paise amount cannot become a free cart', () => {
    expect(MAX_COUPON_PERCENTAGE).toBe(99);
    expect(isCouponPercentageWithinCap(0)).toBe(true);
    expect(isCouponPercentageWithinCap(99)).toBe(true);
    // 100 is rejected on purpose: a genuine 100%-off promotion must not be reachable by
    // typing "₹500" into the percent field.
    expect(isCouponPercentageWithinCap(100)).toBe(false);
    expect(isCouponPercentageWithinCap(500)).toBe(false);
    expect(isCouponPercentageWithinCap(-1)).toBe(false);
  });

  it('clamps a stored out-of-range percentage and reports that it clamped', () => {
    expect(clampStoredCouponPercentage(20)).toEqual({ percentage: 20, clamped: false });
    expect(clampStoredCouponPercentage(500)).toEqual({ percentage: 99, clamped: true });
    expect(clampStoredCouponPercentage(100)).toEqual({ percentage: 99, clamped: true });
    expect(clampStoredCouponPercentage(-5)).toEqual({ percentage: 0, clamped: true });
    expect(clampStoredCouponPercentage(Number.NaN)).toEqual({ percentage: 0, clamped: true });
  });

  it('describes the offending field the way the admin console consumes it', () => {
    const field = couponPercentageFieldError(500);
    expect(field.field).toBe('value');
    expect(field.rule).toBe('max:99');
    expect(field.message).toContain('FLAT_AMOUNT_OFF');
  });

  it('only treats PERCENTAGE_OFF as a percentage-carrying type', () => {
    expect(isPercentageCouponType(CouponType.PERCENTAGE_OFF)).toBe(true);
    expect(isPercentageCouponType(CouponType.FLAT_AMOUNT_OFF)).toBe(false);
    expect(isPercentageCouponType(CouponType.FREE_SHIPPING)).toBe(false);
  });
});
