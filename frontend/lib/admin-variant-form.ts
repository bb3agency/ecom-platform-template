import type { AdminFieldErrors } from "@/lib/admin-form-validation";
import { buildPrimaryVariantPricePatch } from "@/lib/admin-product-pricing";
import { parseStockInteger } from "@/lib/inventory-status";

/** The numeric fields of a variant as typed. Blank means "not set". */
export interface VariantNumberInputs {
  pricePaise: string;
  compareAtPricePaise: string;
  weightGrams: string;
  packageLengthCm: string;
  packageWidthCm: string;
  packageHeightCm: string;
  /** Opening stock; only the create forms have it. */
  initialQuantity?: string;
}

export interface VariantNumbers {
  price: number;
  compareAtPrice: number | null;
  weight: number | null;
  packageLengthCm: number | null;
  packageWidthCm: number | null;
  packageHeightCm: number | null;
}

const MEASURES = [
  ["weightGrams", "Weight"],
  ["packageLengthCm", "Box length"],
  ["packageWidthCm", "Box width"],
  ["packageHeightCm", "Box height"],
] as const;

/**
 * Read the numbers of a variant form. A value that is filled in but cannot be read ("1,299")
 * is an error on its field; it is never treated as blank, which would clear the saved value.
 */
export function readVariantNumbers(
  form: VariantNumberInputs,
): { ok: true; values: VariantNumbers; quantity: number | null } | { ok: false; errors: AdminFieldErrors } {
  const errors: AdminFieldErrors = {};

  const prices = buildPrimaryVariantPricePatch(form.pricePaise, form.compareAtPricePaise);
  if (!prices.ok) errors[prices.field] = prices.message;

  const measures: Record<(typeof MEASURES)[number][0], number | null> = {
    weightGrams: null,
    packageLengthCm: null,
    packageWidthCm: null,
    packageHeightCm: null,
  };
  for (const [field, label] of MEASURES) {
    const raw = form[field].trim();
    // 0 is how older saves stored "not set".
    if (!raw || Number(raw) === 0) continue;
    const value = Math.floor(Number(raw));
    if (value >= 1) measures[field] = value;
    else errors[field] = `${label} must be a number of 1 or more, without commas.`;
  }

  let quantity: number | null = null;
  if (form.initialQuantity?.trim()) {
    const parsed = parseStockInteger(form.initialQuantity, { label: "Opening stock", min: 0 });
    if (parsed.ok) quantity = parsed.value;
    else errors.initialQuantity = parsed.message;
  }

  if (!prices.ok || Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    values: {
      price: prices.price,
      compareAtPrice: prices.compareAtPrice,
      weight: measures.weightGrams,
      packageLengthCm: measures.packageLengthCm,
      packageWidthCm: measures.packageWidthCm,
      packageHeightCm: measures.packageHeightCm,
    },
    quantity,
  };
}
