import { ApiError } from "@/lib/api";
import type { AdminProductImage } from "@/lib/admin-api";
import type { AuthenticatedApiClient } from "@/lib/authenticated-api";
import { createIdempotencyKey } from "@/lib/idempotency";

/**
 * Uploads go through the authenticated client, not a raw `fetch` with the token captured at
 * render time: a page left open past the token's 15 minutes could not upload anything. The
 * client repeats the request once after a refresh with the same key, so nothing is stored twice.
 */
export async function uploadAdminProductImages(
  api: AuthenticatedApiClient,
  productId: string,
  files: File[],
  options: { altText: string; sortOrder: number },
): Promise<AdminProductImage[]> {
  if (files.length === 0) {
    throw new ApiError("VALIDATION_ERROR", "Select at least one image file.", 400);
  }

  const form = new FormData();
  for (const file of files) {
    form.append("file", file);
  }
  form.append("altText", options.altText);
  form.append("sortOrder", String(options.sortOrder));

  // One file answers with the image itself, several with a list.
  const saved = await api<AdminProductImage | { items: AdminProductImage[] }>(
    `/admin/products/${productId}/images/upload`,
    { method: "POST", idempotencyKey: createIdempotencyKey(), body: form },
  );
  return "items" in saved ? saved.items : [saved];
}

/** Upload the single optional category image (replaces any existing one). Returns the updated category's imageUrl. */
export async function uploadAdminCategoryImage(
  api: AuthenticatedApiClient,
  categoryId: string,
  file: File,
): Promise<string> {
  const form = new FormData();
  form.append("file", file);

  const category = await api<{ imageUrl?: string | null }>(
    `/admin/categories/${categoryId}/image/upload`,
    { method: "POST", idempotencyKey: createIdempotencyKey(), body: form },
  );
  return category.imageUrl ?? "";
}
