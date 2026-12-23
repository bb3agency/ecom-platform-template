"use client";

import { useEffect, useMemo, useState } from "react";
import { Minus, Plus, ShoppingCart, Zap } from "lucide-react";
import { AddToCartButton } from "@/components/cart/AddToCartButton";
import { PriceDisplay } from "@/components/shared/PriceDisplay";
import { StickyAddToCartBar } from "@/components/product/StickyAddToCartBar";
import {
  isBuyableVariant,
  maxAddableQuantity,
  resolveBuyableVariant,
} from "@/lib/product-variant-stock";
import { cn } from "@/lib/utils";
import type { Product, ProductVariant } from "@/types/product";

interface ProductVariantSelectorProps {
  product: Product;
  defaultVariant: ProductVariant;
  /** Thumb shown in the sticky bar — the PDP already applied its placeholder fallback. */
  productImageSrc: string;
  productImageAlt: string;
}

export function ProductVariantSelector({
  product,
  defaultVariant,
  productImageSrc,
  productImageAlt,
}: ProductVariantSelectorProps) {
  // Prefer a variant the customer can actually buy: a product whose default size is
  // sold out but whose 1kg is in stock should land on the 1kg, not on a dead CTA.
  const [selectedVariant, setSelectedVariant] = useState<ProductVariant>(
    () => resolveBuyableVariant(product.variants, defaultVariant) ?? defaultVariant,
  );
  const [quantity, setQuantity] = useState(1);

  // `?variant=<id>` deep-links (e.g. from order history) preselect that variant. Read from
  // window on mount — NOT useSearchParams — so the statically-rendered PDP needs no Suspense
  // boundary and stays fully ISR-cacheable. An explicit deep-link wins even when that variant
  // is sold out: the CTA below is gated, so the customer sees the truth about what they asked for.
  useEffect(() => {
    const requestedId = new URLSearchParams(window.location.search).get("variant");
    if (!requestedId) return;
    const requested = product.variants.find((v) => v.id === requestedId);
    if (requested) setSelectedVariant(requested);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hasDiscount =
    typeof selectedVariant?.compareAtPrice === "number" &&
    selectedVariant.compareAtPrice > selectedVariant.price;

  const canBuySelected = isBuyableVariant(selectedVariant);
  const maxQuantity = useMemo(
    () => maxAddableQuantity(selectedVariant),
    [selectedVariant],
  );
  // Never let the displayed number exceed what can actually be bought — switching from a
  // deep-stocked size to one with 2 left must pull the stepper back down with it.
  const effectiveQuantity = canBuySelected
    ? Math.min(Math.max(quantity, 1), Math.max(maxQuantity, 1))
    : 1;
  const lowStockCount =
    canBuySelected && selectedVariant.lowStock
      ? selectedVariant.availableQuantity
      : null;
  const hasOtherBuyableVariant = product.variants.some(isBuyableVariant);

  const handleSelect = (variant: ProductVariant) => {
    setSelectedVariant(variant);
    setQuantity((current) =>
      Math.min(current, Math.max(maxAddableQuantity(variant), 1)),
    );
  };

  return (
    <div className="flex flex-col gap-4 sm:gap-6">
      {/* Price */}
      <div className="flex flex-wrap items-center gap-3 sm:gap-4">
        <div className="text-2xl">
          <PriceDisplay
            pricePaise={selectedVariant?.price ?? 0}
            originalPricePaise={
              hasDiscount
                ? (selectedVariant?.compareAtPrice ?? undefined)
                : undefined
            }
          />
        </div>
        {hasDiscount && selectedVariant?.compareAtPrice && (
          <span className="rounded-full bg-[#ec6e55] px-3 py-1 text-xs font-bold uppercase tracking-wider text-white">
            Save{" "}
            {Math.round(
              (1 - selectedVariant.price / selectedVariant.compareAtPrice) *
                100,
            )}
            %
          </span>
        )}
      </div>

      {/* Variants */}
      {product.variants.length > 1 && (
        <div className="flex flex-col gap-3 pt-2">
          <p className="text-xs font-bold uppercase tracking-wider text-[#23403d]">
            Select Size
          </p>
          <div
            className="flex flex-wrap gap-2 sm:gap-3"
            role="group"
            aria-label="Select size"
          >
            {product.variants.map((v) => {
              const buyable = isBuyableVariant(v);
              const selected = v.id === selectedVariant?.id;
              return (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => handleSelect(v)}
                  disabled={!buyable}
                  aria-disabled={!buyable}
                  aria-pressed={selected}
                  aria-label={buyable ? v.name : `${v.name} — sold out`}
                  className={cn(
                    "flex min-h-11 flex-col items-center justify-center rounded-full border-2 px-4 py-1.5 text-xs font-bold transition-all focus-visible:ring-2 focus-visible:ring-[#23403d]/40 sm:px-5 sm:py-2 sm:text-sm",
                    !buyable
                      ? "cursor-not-allowed border-dashed border-[#d9d9d9] bg-[#f5f5f5] text-[#9a9a9a]"
                      : selected
                        ? "border-[#23403d] bg-[#23403d] text-white"
                        : "border-[#efe8e4] text-[#767676] hover:border-[#23403d] hover:text-[#23403d]",
                  )}
                >
                  {/* Sold out is signalled three ways — strikethrough, a text label and the
                      dashed/greyed treatment — so it never depends on colour alone. */}
                  <span className={cn(!buyable && "line-through")}>{v.name}</span>
                  {!buyable ? (
                    <span className="text-[9px] font-extrabold uppercase tracking-wider">
                      Sold out
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Low-stock urgency — rendered only with a real figure from the backend.
          `availableQuantity === null` means "comfortably in stock": show no number. */}
      {lowStockCount !== null ? (
        <p
          role="status"
          className="w-fit rounded-full bg-[#fdf1ec] px-3 py-1.5 text-xs font-bold text-[#c0462c]"
        >
          Only {lowStockCount} left in stock
        </p>
      ) : null}

      {/* Quantity — bounded by what the selected variant can actually supply */}
      {canBuySelected ? (
        <div className="flex flex-col gap-2">
          <p className="text-xs font-bold uppercase tracking-wider text-[#23403d]">
            Quantity
          </p>
          <div className="flex h-12 w-fit items-center rounded-full border border-[#efe8e4] bg-[#faf8f5] px-1">
            <button
              type="button"
              onClick={() => setQuantity(Math.max(1, effectiveQuantity - 1))}
              disabled={effectiveQuantity <= 1}
              aria-label="Decrease quantity"
              className="flex size-10 items-center justify-center rounded-full text-[#555] transition-all hover:bg-white hover:text-[#23403d] disabled:opacity-30"
            >
              <Minus className="size-4" aria-hidden />
            </button>
            <span
              aria-live="polite"
              className="w-10 text-center text-sm font-bold text-[#23403d]"
            >
              {effectiveQuantity}
            </span>
            <button
              type="button"
              onClick={() =>
                setQuantity(Math.min(maxQuantity, effectiveQuantity + 1))
              }
              disabled={effectiveQuantity >= maxQuantity}
              aria-label="Increase quantity"
              className="flex size-10 items-center justify-center rounded-full text-[#555] transition-all hover:bg-white hover:text-[#23403d] disabled:opacity-30"
            >
              <Plus className="size-4" aria-hidden />
            </button>
          </div>
          {effectiveQuantity >= maxQuantity ? (
            <p className="text-xs font-semibold text-[#767676]">
              {lowStockCount !== null
                ? "That is all we have of this size right now."
                : `Maximum ${maxQuantity} at a time.`}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* CTAs — id used by StickyAddToCartBar IntersectionObserver.
          Gated on the SELECTED variant, not the product: product-level `inStock` only
          means "at least one variant is buyable". */}
      {canBuySelected ? (
        <div
          id="pdp-atc-anchor"
          className="flex flex-col gap-3 pt-2 sm:flex-row sm:gap-4"
        >
          <AddToCartButton
            variantId={selectedVariant.id}
            quantity={effectiveQuantity}
            className="flex h-12 items-center justify-center gap-2 rounded-full bg-[#eff5ee] px-6 text-sm font-bold text-[#23403d] shadow-sm transition-colors hover:bg-[#c5dac2] disabled:opacity-60 sm:h-14 sm:flex-1"
            label="Add to cart"
            icon={<ShoppingCart className="size-4 shrink-0" aria-hidden />}
          />
          <AddToCartButton
            variantId={selectedVariant.id}
            quantity={effectiveQuantity}
            className="flex h-12 items-center justify-center gap-2 rounded-full bg-[#23403d] px-6 text-sm font-bold text-white shadow-sm transition-colors hover:bg-[#ec6e55] disabled:opacity-60 sm:h-14 sm:flex-1"
            label="Buy now"
            icon={<Zap className="size-4 shrink-0" aria-hidden />}
            redirectTo="/checkout"
          />
        </div>
      ) : (
        <div id="pdp-atc-anchor" className="pt-2">
          <p className="rounded-full bg-[#faf3ef] py-4 text-center text-sm font-bold text-[#767676]">
            {product.variants.length > 1 && selectedVariant
              ? `${selectedVariant.name} is sold out`
              : "Currently out of stock"}
          </p>
          {hasOtherBuyableVariant ? (
            <p className="mt-2 text-center text-xs font-semibold text-[#767676]">
              Pick another size above — some are still available.
            </p>
          ) : null}
        </div>
      )}

      {/* The sticky mobile CTA lives here, not on the page, so it always reflects the
          variant and quantity the customer actually selected. */}
      {selectedVariant ? (
        <StickyAddToCartBar
          productName={product.name}
          productImage={productImageSrc}
          imageAlt={productImageAlt}
          price={selectedVariant.price}
          compareAtPrice={
            hasDiscount ? (selectedVariant.compareAtPrice ?? undefined) : undefined
          }
          variantId={selectedVariant.id}
          quantity={effectiveQuantity}
          inStock={canBuySelected}
        />
      ) : null}
    </div>
  );
}
