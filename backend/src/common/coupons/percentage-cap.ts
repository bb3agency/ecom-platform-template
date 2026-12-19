import { CouponType } from '@prisma/client';

/**
 * Upper bound for a `PERCENTAGE_OFF` coupon's `value`.
 *
 * `Coupon.value` is ONE untyped integer column shared by two unrelated units:
 * paise for `FLAT_AMOUNT_OFF`, percent for `PERCENTAGE_OFF`. Nothing in the column
 * type or in the JSON Schema distinguishes them, so an admin who means "₹500 off"
 * but leaves the type on `PERCENTAGE_OFF` stores `value = 500` — which the discount
 * maths then clamps to the whole subtotal, i.e. 100% off every order until a human
 * notices. The cap below is what makes that typo impossible to store.
 *
 * 99 (not 100) is deliberate: a genuine 100%-off promotion is a real thing, but it
 * must never be reachable by mistyping a paise amount into a percent field. A free
 * cart is expressed as a `FLAT_AMOUNT_OFF` large enough to cover it (that discount is
 * clamped to the subtotal), which is an explicit, auditable choice rather than a
 * silent consequence of picking the wrong type.
 */
export const MAX_COUPON_PERCENTAGE = 99;

/** True when `value` is a legal percentage for a `PERCENTAGE_OFF` coupon. */
export function isCouponPercentageWithinCap(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= MAX_COUPON_PERCENTAGE;
}

/**
 * The `error.details.fields` entry the admin console renders against the `value`
 * input (CLAUDE.md §4.5 "Admin form validation"). Shape must match
 * `errorDetailsSchema.fields` in `common/errors/error-response.schema.ts`.
 */
export function couponPercentageFieldError(value: number): {
  field: string;
  rule: string;
  message: string;
} {
  return {
    field: 'value',
    rule: `max:${MAX_COUPON_PERCENTAGE}`,
    message:
      `A PERCENTAGE_OFF coupon's value is a percentage and must be between 0 and ${MAX_COUPON_PERCENTAGE}. ` +
      `Received ${value}. To give a fixed amount off, set type to FLAT_AMOUNT_OFF (value is then in paise).`
  };
}

/**
 * Defensive read-side clamp for the APPLY path.
 *
 * Write-side validation cannot repair rows a client database already holds, so every
 * place that turns a stored percentage into money clamps through this first. Returns
 * the effective percentage plus whether it had to be clamped, so the caller can log
 * the corruption instead of silently giving the order away.
 */
export function clampStoredCouponPercentage(value: number): {
  percentage: number;
  clamped: boolean;
} {
  if (isCouponPercentageWithinCap(value)) {
    return { percentage: value, clamped: false };
  }
  const percentage = Math.min(Math.max(Number.isFinite(value) ? value : 0, 0), MAX_COUPON_PERCENTAGE);
  return { percentage, clamped: true };
}

/** Narrow a coupon type to the one that carries a percentage. */
export function isPercentageCouponType(type: CouponType): boolean {
  return type === CouponType.PERCENTAGE_OFF;
}
