import type { AdminCreateCouponInput } from "@/lib/admin-api";
import { parseRupeesToPaise } from "@/lib/admin-product-pricing";

/** The server's cap, so that a rupee amount typed as a percentage cannot give orders away. */
export const MAX_COUPON_PERCENTAGE = 99;

/** Why the discount value cannot be saved, or undefined when it can. */
export function couponValueError(
  type: AdminCreateCouponInput["type"],
  value: string,
): string | undefined {
  if (type === "FREE_SHIPPING") return undefined;
  if (!value.trim()) return "Discount value is required";
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return "Enter a valid positive number";
  if (type === "PERCENTAGE_OFF" && (!Number.isInteger(amount) || amount > MAX_COUPON_PERCENTAGE)) {
    return `Enter a whole number from 1 to ${MAX_COUPON_PERCENTAGE}`;
  }
  return undefined;
}

/** Blank means no minimum. */
export function minOrderError(value: string): string | undefined {
  if (!value.trim() || parseRupeesToPaise(value) !== undefined) return undefined;
  return "Enter an amount in rupees, without commas";
}

/** Blank means unlimited. */
export function usageLimitError(value: string): string | undefined {
  if (!value.trim()) return undefined;
  const limit = Number(value);
  return Number.isInteger(limit) && limit >= 1 ? undefined : "Enter a whole number ≥ 1";
}

/** On an update a blank field is sent as null, which clears the saved value. */
export function couponUpdateLimits(fields: {
  maxUsesTotal: string;
  maxUsesPerUser: string;
  /** ISO date-time, or "" for no end date. */
  validUntil: string;
}) {
  const limit = (value: string) => (value.trim() ? Number(value) : null);
  return {
    maxUsesTotal: limit(fields.maxUsesTotal),
    maxUsesPerUser: limit(fields.maxUsesPerUser),
    validUntil: fields.validUntil || null,
  };
}
