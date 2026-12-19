export interface ProductImage {
  id: string;
  url: string;
  altText: string;
  sortOrder: number;
}

export interface ProductVariant {
  id: string;
  name: string;
  sku: string;
  price: number;
  compareAtPrice: number | null;
  isActive: boolean;
  /**
   * Reservation-aware per-variant availability (> 0 units buyable right now).
   * Exposed by the product-detail response. `mapProduct` fills this in with a
   * safe `true` when the backend omits it (older backend / list responses), so
   * a lagging backend degrades to the old product-level behaviour rather than
   * rendering every variant as sold out.
   */
  inStock: boolean;
  /** `inStock && availableQuantity <= lowStockThreshold`. Drives the "Only N left" urgency copy. */
  lowStock: boolean;
  /**
   * The exact buyable figure, exposed ONLY while `lowStock` is true — the backend
   * deliberately withholds full inventory levels otherwise. `null` means
   * "comfortably in stock": never render it as 0 and never render it as unknown,
   * just show no number.
   */
  availableQuantity: number | null;
}

export interface ProductCategory {
  id: string;
  name: string;
  slug: string;
  parentId?: string | null;
  imageUrl?: string | null;
}

export interface Product {
  id: string;
  name: string;
  slug: string;
  description: string;
  category: ProductCategory;
  rating: number;
  reviewCount: number;
  tags: string[];
  isFeatured: boolean;
  /**
   * Merchant-fulfilled local delivery ONLY — never handed to a courier, so this product can
   * only be delivered to pincodes on the store's local-delivery whitelist. A cart mixing these
   * with ordinary products is split into two orders at checkout.
   */
  isLocalDeliveryOnly?: boolean;
  isActive: boolean;
  images: ProductImage[];
  variants: ProductVariant[];
  inStock: boolean;
}
