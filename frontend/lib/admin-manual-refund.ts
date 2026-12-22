import { parseRupeesToPaise } from "@/lib/admin-product-pricing";

/** How the merchant paid the customer back (backend enum `ManualRefundMethod`). */
export const MANUAL_REFUND_METHODS = [
  { value: "UPI", label: "UPI", referenceHint: "UPI transaction ID" },
  { value: "BANK_TRANSFER", label: "Bank transfer", referenceHint: "Bank reference (UTR) number" },
  { value: "CASH", label: "Cash", referenceHint: "Receipt number" },
  { value: "OTHER", label: "Other", referenceHint: "Any proof of payment" },
] as const;

export type ManualRefundMethod = (typeof MANUAL_REFUND_METHODS)[number]["value"];

export interface ManualRefundPayload {
  amountPaise: number;
  method: ManualRefundMethod;
  reference: string;
}

export type ManualRefundResult =
  | { ok: true; payload: ManualRefundPayload }
  | { ok: false; errors: { amount?: string; reference?: string } };

/** Checks the form before it is sent. The backend enforces the same limits. */
export function buildManualRefund(
  form: { amount: string; method: ManualRefundMethod; reference: string },
  owed: { amountPaise: number; label: string },
): ManualRefundResult {
  const amountPaise = parseRupeesToPaise(form.amount);
  const reference = form.reference.trim();
  const errors: { amount?: string; reference?: string } = {};
  if (!amountPaise) {
    errors.amount = "Enter the amount you paid.";
  } else if (amountPaise > owed.amountPaise) {
    errors.amount = `Only ${owed.label} is owed on this order.`;
  }
  if (!reference) {
    errors.reference = "Enter a reference, so the payment can be traced later.";
  }
  if (!amountPaise || errors.amount || errors.reference) return { ok: false, errors };
  return { ok: true, payload: { amountPaise, method: form.method, reference } };
}
