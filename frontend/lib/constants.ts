export const APP_NAME =
  process.env.NEXT_PUBLIC_STORE_NAME ?? "Acme Store";

/**
 * Per-client prefix for browser storage keys (cart, wishlist, …). Lives in the
 * design layer (this file is excluded from core sync) so the core store files
 * stay client-agnostic and never overwrite another client's keys on sync.
 */
export const STORAGE_PREFIX = "acme";

/** Canonical brand logo served from Next.js `public/` (do not store at repo root). */
export const BRAND_LOGO_SRC = "/images/logo.png";

/**
 * Picture of a shared link (WhatsApp, Facebook) on pages without a photo of their own. Only a file
 * that is in `public/`: set it to BRAND_LOGO_SRC once the shop's logo is there.
 */
export const SHARE_PICTURE_SRC: string | null = null;

/** Without the slash at the end that the setting may have: paths are added to it. */
export const STOREFRONT_URL = (
  process.env.NEXT_PUBLIC_STOREFRONT_URL ?? "http://localhost:3101"
).replace(/\/$/, "");

/** Endpoints that require idempotency-key on mutation */
export const IDEMPOTENT_MUTATION_PREFIXES = [
  "/orders",
  "/payments/initiate",
  "/payments/verify",
] as const;
