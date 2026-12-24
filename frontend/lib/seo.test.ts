import { afterEach, describe, expect, it, vi } from "vitest";
import robots from "@/app/robots";
import {
  absoluteUrl,
  getSiteUrl,
  isNoIndexPath,
  isProductionIndexableSite,
} from "@/lib/seo";

describe("seo", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("builds absolute URLs from storefront origin", () => {
    vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://raghavaorganics.com/");
    expect(getSiteUrl()).toBe("https://raghavaorganics.com");
    expect(absoluteUrl("/products/foo")).toBe(
      "https://raghavaorganics.com/products/foo",
    );
  });

  it("flags sensitive routes for noindex", () => {
    expect(isNoIndexPath("/admin/orders")).toBe(true);
    expect(isNoIndexPath("/ops/config")).toBe(true);
    expect(isNoIndexPath("/checkout/payment")).toBe(true);
    expect(isNoIndexPath("/products/organic-honey")).toBe(false);
  });

  it("blocks indexing on localhost even in production mode", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "http://localhost:3101");
    expect(isProductionIndexableSite()).toBe(false);
  });

  it("allows indexing on production storefront host", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://raghavaorganics.com");
    expect(isProductionIndexableSite()).toBe(true);
  });

  /** RFC 9309, as Google reads it: the longest matching rule counts, and of two equally long ones `allow`. */
  function mayFetch(path: string): boolean {
    const { rules } = robots();
    const rule = Array.isArray(rules) ? rules[0] : rules;
    const longest = (paths: string | string[] | undefined) =>
      Math.max(-1, ...[paths ?? []].flat().filter((prefix) => path.startsWith(prefix)).map((prefix) => prefix.length));
    return longest(rule?.allow) >= longest(rule?.disallow);
  }

  it("lets search engines load the public pictures, and nothing else of the API (F9-2)", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example");
    for (const folder of ["products", "categories", "gallery"]) {
      expect(mayFetch(`/api/v1/media/${folder}/1/photo.jpg`), folder).toBe(true);
    }
    expect(mayFetch("/_next/image?url=x&w=1200&q=75")).toBe(true);
    expect(mayFetch("/products/honey")).toBe(true);
    for (const path of ["/api/v1/orders/1/invoice.pdf", "/api/v1/products", "/api/v1/media", "/api", "/admin", "/orders/1", "/cart"]) {
      expect(mayFetch(path), path).toBe(false);
    }

    vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "http://localhost:3101");
    expect(mayFetch("/api/v1/media/products/1/photo.jpg")).toBe(false);
  });
});
