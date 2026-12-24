import type { Metadata } from "next";
import { APP_NAME, SHARE_PICTURE_SRC } from "@/lib/constants";
import { absoluteUrl, getSiteUrl, isProductionIndexableSite } from "@/lib/seo";

/** False while the shop has no public address yet: then nothing that names one is printed. */
function hasPublicAddress(): boolean {
  return getSiteUrl() !== "" && isProductionIndexableSite();
}

/**
 * The main address of a page for search engines. Set it on the page itself, never on a layout:
 * every page below would name the same address. Pages with noindex get none.
 */
export function mainAddress(path: string): Metadata["alternates"] {
  return hasPublicAddress() ? { canonical: new URL(absoluteUrl(path)).href } : undefined;
}

/** A later page of a list is a page of its own; its order and page size are not part of the address. */
export function listPath(path: string, page: string | undefined): string {
  const number = Number(page);
  return Number.isInteger(number) && number > 1 ? `${path}?page=${number}` : path;
}

function httpsHostOf(address: string | undefined): string | null {
  try {
    const { protocol, hostname } = new URL(address?.trim() ?? "");
    return protocol === "https:" ? hostname : null;
  } catch {
    return null;
  }
}

/** Through the image optimizer: a phone app drops a file of some MB. */
function smallPicture(src: string): string {
  return absoluteUrl(`/_next/image?url=${encodeURIComponent(src)}&w=1200&q=75`);
}

/**
 * The picture of a shared link to a page with a photo of its own. The optimizer takes photos from
 * the picture CDN and the shop itself (next.config.ts); one from elsewhere is named as it is.
 */
export function photoPicture(photo: { url: string; altText: string }): Array<{ url: string; alt: string }> | undefined {
  if (!hasPublicAddress()) return undefined;
  const host = httpsHostOf(photo.url);
  const cdnHost = httpsHostOf(process.env.NEXT_PUBLIC_IMAGE_CDN_URL);
  const isResized = host !== null && (!cdnHost || host === cdnHost || host === httpsHostOf(getSiteUrl()));
  return [{ url: isResized ? smallPicture(photo.url) : photo.url, alt: photo.altText }];
}

/**
 * What a shared link shows. A page that sets its own `openGraph` replaces all of it, so spread
 * this there.
 */
export const OPEN_GRAPH = {
  type: "website" as const,
  locale: "en_IN",
  siteName: APP_NAME,
  images:
    SHARE_PICTURE_SRC && hasPublicAddress()
      ? [{ url: smallPicture(SHARE_PICTURE_SRC), alt: APP_NAME }]
      : undefined,
};
