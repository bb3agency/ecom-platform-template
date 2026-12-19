import { STOREFRONT_URL } from "@/lib/constants";
import { isBuyableVariant } from "@/lib/product-variant-stock";
import type { Product } from "@/types/product";

const IN_STOCK = "https://schema.org/InStock";
const OUT_OF_STOCK = "https://schema.org/OutOfStock";

interface BuildProductJsonLdInput {
  product: Product;
  productUrl: string;
  imageUrls: string[];
  /** Reservation-aware product availability — see `isProductBuyable`. */
  buyable: boolean;
}

/**
 * JSON-LD `Product` for the PDP. One `Offer` per variant so each size advertises its own
 * price AND its own availability: a 4-pack product with only the 1 kg in stock must not
 * tell Google that every size is `InStock`. Prices are paise in the API and schema.org
 * wants major units, so this is the one place they are divided by 100.
 */
export function buildProductJsonLd({
  product,
  productUrl,
  imageUrls,
  buyable,
}: BuildProductJsonLdInput): Record<string, unknown> {
  const offers = product.variants
    .filter((variant) => variant.isActive)
    .map((variant) => ({
      "@type": "Offer",
      sku: variant.sku || undefined,
      name: variant.name || undefined,
      url: `${productUrl}?variant=${encodeURIComponent(variant.id)}`,
      price: (variant.price / 100).toFixed(2),
      priceCurrency: "INR",
      availability: isBuyableVariant(variant) ? IN_STOCK : OUT_OF_STOCK,
    }));

  const jsonLd: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: product.name,
    description: product.description || undefined,
    sku: product.variants[0]?.sku || undefined,
    url: productUrl,
    category: product.category.name || undefined,
    image: imageUrls.length > 0 ? imageUrls : undefined,
  };

  if (offers.length > 1) {
    const prices = offers.map((offer) => Number(offer.price));
    jsonLd.offers = {
      "@type": "AggregateOffer",
      priceCurrency: "INR",
      lowPrice: Math.min(...prices).toFixed(2),
      highPrice: Math.max(...prices).toFixed(2),
      offerCount: offers.length,
      // Mirrors the storefront gate: the product is buyable when at least one variant is.
      availability: buyable ? IN_STOCK : OUT_OF_STOCK,
      offers,
    };
  } else if (offers.length === 1) {
    jsonLd.offers = offers[0];
  }

  if (product.reviewCount > 0 && product.rating > 0) {
    jsonLd.aggregateRating = {
      "@type": "AggregateRating",
      ratingValue: product.rating.toFixed(1),
      reviewCount: product.reviewCount,
    };
  }

  return jsonLd;
}

/** JSON-LD `BreadcrumbList` matching the visible PDP breadcrumb trail. */
export function buildBreadcrumbJsonLd(
  product: Product,
  productUrl: string,
): Record<string, unknown> {
  const trail: Array<{ name: string; url: string }> = [
    { name: "Home", url: STOREFRONT_URL },
    { name: "Shop", url: `${STOREFRONT_URL}/products` },
  ];
  if (product.category.slug) {
    trail.push({
      name: product.category.name,
      url: `${STOREFRONT_URL}/categories/${product.category.slug}`,
    });
  }
  trail.push({ name: product.name, url: productUrl });

  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: trail.map((entry, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: entry.name,
      item: entry.url,
    })),
  };
}
