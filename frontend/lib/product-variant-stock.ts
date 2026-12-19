import type { Product, ProductVariant } from "@/types/product";

/**
 * Hard ceiling on a single add-to-cart quantity when the exact buyable figure is
 * unknown (`availableQuantity === null`, i.e. the variant is comfortably in stock).
 * Mirrors the old hard-coded PDP stepper ceiling.
 */
export const MAX_ADDABLE_QUANTITY_WHEN_UNKNOWN = 10;

/** A variant a customer can actually select and buy right now. */
export function isBuyableVariant(variant: ProductVariant | undefined): boolean {
  return Boolean(variant?.isActive && variant.inStock);
}

/**
 * The variant a product surface should preselect: the caller's preferred one when it
 * is buyable, otherwise the first buyable variant, otherwise the preferred one anyway
 * (so the price/CTA area still renders, just gated as sold out).
 */
export function resolveBuyableVariant(
  variants: ProductVariant[],
  preferred: ProductVariant | undefined,
): ProductVariant | undefined {
  if (isBuyableVariant(preferred)) return preferred;
  return variants.find(isBuyableVariant) ?? preferred;
}

/**
 * Highest quantity of `variant` that may be offered in one add-to-cart.
 * Clamped to the exact figure while it is known (low stock), else to the
 * generic ceiling. Always at least 1 so the stepper never collapses.
 */
export function maxAddableQuantity(variant: ProductVariant | undefined): number {
  if (!isBuyableVariant(variant)) return 0;
  const exact = variant?.availableQuantity;
  if (typeof exact === "number" && exact > 0) {
    return Math.min(exact, MAX_ADDABLE_QUANTITY_WHEN_UNKNOWN);
  }
  return MAX_ADDABLE_QUANTITY_WHEN_UNKNOWN;
}

/**
 * Product-level availability for cards and structured data. Prefers the explicit
 * reservation-aware product flag, but a product whose every variant reports
 * sold out is sold out regardless (defensive against a stale product flag).
 */
export function isProductBuyable(product: Product): boolean {
  if (!product.inStock) return false;
  // No variants at all: nothing to cross-check, trust the product flag.
  if (product.variants.length === 0) return true;
  return product.variants.some(isBuyableVariant);
}
