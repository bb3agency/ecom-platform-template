import { apiClient } from "@/lib/api";
import type { AuthenticatedApiClient } from "@/lib/authenticated-api";
import { createIdempotencyKey } from "@/lib/idempotency";

export interface GalleryImage {
  id: string;
  imageUrl: string;
  caption: string | null;
  altText: string;
  sortOrder: number;
  isActive: boolean;
  /** Merchant-entered date the photo was taken (ISO); null when never set. */
  capturedAt: string | null;
  /**
   * Date the storefront timeline groups by — `capturedAt` when set, otherwise the
   * upload date. Always present and already applied to the server's ordering, so
   * clients must not re-derive the fallback.
   */
  timelineDate: string;
  /**
   * Intrinsic pixel size, captured from the image header at upload. Drives the
   * timeline's aspect-preserving justified rows; null on images uploaded before
   * this existed, where the layout falls back to 4:3.
   */
  width: number | null;
  height: number | null;
}

export interface PublicGalleryResponse {
  enabled: boolean;
  items: GalleryImage[];
}

/** Public storefront gallery (GET /gallery). Returns { enabled:false, items:[] } when the merchant has it off. */
export async function fetchPublicGallery(): Promise<PublicGalleryResponse> {
  return apiClient<PublicGalleryResponse>("/gallery", { method: "GET" });
}

/** Admin — all gallery images (active + hidden), ordered. */
export async function fetchAdminGallery(api: AuthenticatedApiClient): Promise<GalleryImage[]> {
  const res = await api<{ items: GalleryImage[] }>("/admin/gallery", {
    method: "GET",
  });
  return res.items;
}

/** Admin — upload a new image (multipart) with optional caption + alt text. */
export async function uploadGalleryImage(
  api: AuthenticatedApiClient,
  file: File,
  options: { caption?: string; altText?: string; capturedAt?: string } = {},
): Promise<GalleryImage> {
  const form = new FormData();
  form.append("file", file);
  if (options.caption !== undefined) form.append("caption", options.caption);
  if (options.altText !== undefined) form.append("altText", options.altText);
  if (options.capturedAt) form.append("capturedAt", options.capturedAt);

  return api<GalleryImage>("/admin/gallery", {
    method: "POST",
    idempotencyKey: createIdempotencyKey(),
    body: form,
  });
}

export async function updateGalleryImage(
  api: AuthenticatedApiClient,
  id: string,
  patch: {
    caption?: string | null;
    altText?: string;
    isActive?: boolean;
    sortOrder?: number;
    /** ISO date the photo was taken; null clears it (timeline falls back to upload date). */
    capturedAt?: string | null;
  },
): Promise<GalleryImage> {
  return api<GalleryImage>(`/admin/gallery/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function deleteGalleryImage(
  api: AuthenticatedApiClient,
  id: string,
): Promise<{ message: string }> {
  return api<{ message: string }>(`/admin/gallery/${id}`, {
    method: "DELETE",
  });
}

/** Persist a new display order — `orderedIds` is the full list in the desired order. */
export async function reorderGallery(
  api: AuthenticatedApiClient,
  orderedIds: string[],
): Promise<GalleryImage[]> {
  const res = await api<{ items: GalleryImage[] }>("/admin/gallery/reorder", {
    method: "PATCH",
    body: JSON.stringify({ orderedIds }),
  });
  return res.items;
}

/** Read the storefront gallery on/off toggle (StoreSettings.galleryEnabled, via the COD settings endpoint). */
export async function fetchGalleryEnabled(api: AuthenticatedApiClient): Promise<boolean> {
  const res = await api<{ galleryEnabled: boolean }>("/admin/settings/cod", {
    method: "GET",
  });
  return res.galleryEnabled;
}

/** Toggle the storefront gallery on/off. */
export async function setGalleryEnabled(
  api: AuthenticatedApiClient,
  enabled: boolean,
): Promise<boolean> {
  const res = await api<{ galleryEnabled: boolean }>("/admin/settings/cod", {
    method: "PATCH",
    body: JSON.stringify({ galleryEnabled: enabled }),
  });
  return res.galleryEnabled;
}
