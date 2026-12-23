import { ApiError, apiClient } from "@/lib/api";
import { mapProductListResponse } from "@/lib/product-adapters";
import { normalizeStorefrontSearchQuery } from "@/lib/storefront-search";
import type { Product } from "@/types/product";

export type StorefrontProductSort =
  | "newest"
  | "popularity"
  | "price_asc"
  | "price_desc";

export interface StorefrontProductsMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface StorefrontProductsResult {
  products: Product[];
  meta: StorefrontProductsMeta | null;
  /**
   * Set when `products` is empty because there is no list to show, not because the shop has
   * nothing in it: `not-found` (no such category) or `unavailable` (the API did not answer).
   */
  failure?: "not-found" | "unavailable";
}

export interface FetchStorefrontProductsOptions {
  page?: number;
  limit?: number;
  sort?: StorefrontProductSort;
  search?: string;
  category?: string;
  /** When false, lists all active products (including out-of-stock). Default false for storefront browse. */
  inStock?: boolean;
  /** Only products the merchant marked as featured. */
  featured?: boolean;
}

const DEFAULT_META: StorefrontProductsMeta = {
  page: 1,
  limit: 20,
  total: 0,
  totalPages: 0,
};

function extractMeta(payload: unknown): StorefrontProductsMeta | null {
  if (!payload || typeof payload !== "object") return null;
  const meta = (payload as { meta?: unknown }).meta;
  if (!meta || typeof meta !== "object") return null;
  const row = meta as Record<string, unknown>;
  if (
    typeof row.page === "number" &&
    typeof row.limit === "number" &&
    typeof row.total === "number" &&
    typeof row.totalPages === "number"
  ) {
    return {
      page: row.page,
      limit: row.limit,
      total: row.total,
      totalPages: row.totalPages,
    };
  }
  return null;
}

/**
 * True when a lookup by slug failed because nothing has that slug (a 400 means the slug itself
 * was refused). A timeout, rate limit or 5xx says nothing about the item, so it answers false.
 */
export function isMissingResourceError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.status === 400);
}

function failedList(error: unknown): StorefrontProductsResult {
  return {
    products: [],
    meta: DEFAULT_META,
    failure: isMissingResourceError(error) ? "not-found" : "unavailable",
  };
}

/** The slug behind a page's `params.slug`, which Next.js passes on as it is written in the address. */
export function decodeSlug(param: string): string {
  try {
    return decodeURIComponent(param);
  } catch {
    return param;
  }
}

/** The API answers an unknown category with an empty list, so look the slug up. */
async function isKnownCategory(categorySlug: string): Promise<boolean> {
  try {
    const categories = await apiClient<unknown>("/products/categories");
    return (
      !Array.isArray(categories) ||
      categories.some((category) => (category as { slug?: unknown } | null)?.slug === categorySlug)
    );
  } catch {
    return true; // Not known to be missing.
  }
}

/**
 * Fetches active catalog products from the public API (`isActive: true` on backend).
 * Uses `inStock=false` by default so newly added admin products appear even before stock is set.
 */
export async function fetchStorefrontProducts(
  options: FetchStorefrontProductsOptions = {},
): Promise<StorefrontProductsResult> {
  const {
    page = 1,
    limit = 20,
    sort = "newest",
    search,
    category,
    inStock = false,
    featured = false,
  } = options;

  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    sort,
    inStock: String(inStock),
  });
  const normalizedSearch = search
    ? normalizeStorefrontSearchQuery(search)
    : "";
  if (normalizedSearch) params.set("search", normalizedSearch);
  if (category?.trim()) params.set("category", category.trim());
  if (featured) params.set("featured", "true");

  try {
    const payload = await apiClient<unknown>(`/products?${params.toString()}`);
    return {
      products: mapProductListResponse(payload),
      meta: extractMeta(payload) ?? DEFAULT_META,
    };
  } catch (error) {
    return failedList(error);
  }
}

export async function fetchStorefrontCategoryProducts(
  slugParam: string,
  options: Omit<FetchStorefrontProductsOptions, "category"> = {},
): Promise<StorefrontProductsResult> {
  const {
    page = 1,
    limit = 20,
    sort = "newest",
    inStock = false,
  } = options;
  const categorySlug = decodeSlug(slugParam);

  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    sort,
    inStock: String(inStock),
  });

  try {
    const payload = await apiClient<unknown>(
      `/products/categories/${encodeURIComponent(categorySlug)}/products?${params.toString()}`,
    );
    const products = mapProductListResponse(payload);
    const meta = extractMeta(payload) ?? DEFAULT_META;
    if (products.length === 0 && meta.total === 0 && !(await isKnownCategory(categorySlug))) {
      return { products, meta, failure: "not-found" };
    }
    return { products, meta };
  } catch (error) {
    return failedList(error);
  }
}

/** Featured first, then fill with other active products. */
export function prioritizeFeaturedProducts(products: Product[], limit: number): Product[] {
  const featured = products.filter((p) => p.isFeatured);
  const rest = products.filter((p) => !p.isFeatured);
  return [...featured, ...rest].slice(0, limit);
}

/** Every featured product up to `limit`, however old, topped up with the newest ones. */
export async function fetchFeaturedStorefrontProducts(limit: number): Promise<Product[]> {
  const [featured, newest] = await Promise.all([
    fetchStorefrontProducts({ limit, featured: true }),
    fetchStorefrontProducts({ limit }),
  ]);
  const featuredIds = new Set(featured.products.map((product) => product.id));
  return prioritizeFeaturedProducts(
    [...featured.products, ...newest.products.filter((product) => !featuredIds.has(product.id))],
    limit,
  );
}
