import type { Product } from "@/types/product";
import { storefrontApiClient } from "@/lib/storefront-api-client";
import { useWishlistStore } from "@/stores/wishlist";

export interface WishlistItem {
  id: string;
  createdAt: string;
  // The list endpoint returns the full card-ready product (image, variants,
  // rating, stock) so the /wishlist page can render the standard ProductCard.
  product: Product;
}

/** Counts a change while it runs, including its repeat after a renewed sign-in. */
async function countedSave<T>(save: () => Promise<T>): Promise<T> {
  useWishlistStore.getState().startSave();
  try {
    return await save();
  } finally {
    useWishlistStore.getState().endSave();
  }
}

/** add-to-wishlist returns only enough to confirm the toggle (id-driven client state). */
export interface WishlistItemSummary {
  id: string;
  createdAt: string;
  product: Pick<Product, "id" | "name" | "slug" | "description" | "isFeatured">;
}

export interface WishlistListResponse {
  items: WishlistItem[];
  meta: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export async function getWishlist(
  accessToken: string,
  query?: { page?: number; limit?: number },
): Promise<WishlistListResponse> {
  const params = new URLSearchParams();
  if (query?.page) params.set("page", String(query.page));
  if (query?.limit) params.set("limit", String(query.limit));
  const qs = params.toString();
  return storefrontApiClient<WishlistListResponse>(`/wishlist${qs ? `?${qs}` : ""}`, {
    method: "GET",
    accessToken,
  });
}

export async function addToWishlist(
  productId: string,
  accessToken: string,
): Promise<WishlistItemSummary> {
  return countedSave(() =>
    storefrontApiClient<WishlistItemSummary>("/wishlist/items", {
      method: "POST",
      accessToken,
      body: JSON.stringify({ productId }),
    }),
  );
}

export async function removeFromWishlist(
  productId: string,
  accessToken: string,
): Promise<{ message: string }> {
  return countedSave(() =>
    storefrontApiClient<{ message: string }>(`/wishlist/items/${productId}`, {
      method: "DELETE",
      accessToken,
    }),
  );
}
