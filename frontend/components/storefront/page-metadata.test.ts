import { existsSync } from "node:fs";
import path from "node:path";
import type { Metadata } from "next";
import { afterAll, afterEach, beforeEach, expect, describe, it, vi } from "vitest";

/** Theme test: the pages belong to each client and are not synced, and neither is this file. */
const { apiClient } = vi.hoisted(() => {
  // Read when the pages are loaded, as in a real build.
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example/");
  return { apiClient: vi.fn() };
});
vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), apiClient }));
// Nothing is rendered here, and React's development build is missing with NODE_ENV=production.
vi.mock("react/jsx-dev-runtime", () => ({ jsxDEV: () => null, Fragment: "fragment" }));
vi.mock("@/lib/fonts", () => ({ interFont: { variable: "" } }));
vi.mock("@/lib/storefront-settings", async (original) => ({
  ...(await original<typeof import("@/lib/storefront-settings")>()),
  getPublicStoreConfig: async () => ({ deliveryEnabled: true }),
}));

import { metadata as accountMetadata } from "@/app/(account)/layout";
import { metadata as authMetadata } from "@/app/(auth)/layout";
import { metadata as aboutMetadata } from "@/app/(storefront)/about/page";
import { metadata as cartMetadata } from "@/app/(storefront)/cart/page";
import { generateMetadata as categoryMetadata } from "@/app/(storefront)/categories/[slug]/page";
import { metadata as checkoutMetadata } from "@/app/(storefront)/checkout/page";
import { metadata as storefrontLayout } from "@/app/(storefront)/layout";
import { metadata as homeMetadata } from "@/app/(storefront)/page";
import { metadata as privacyMetadata } from "@/app/(storefront)/privacy/page";
import { generateMetadata as productMetadata } from "@/app/(storefront)/products/[slug]/page";
import { generateMetadata as listMetadata } from "@/app/(storefront)/products/page";
import { generateMetadata as returnsMetadata } from "@/app/(storefront)/returns/page";
import { generateMetadata as searchMetadata } from "@/app/(storefront)/search/page";
import { generateMetadata as shippingMetadata } from "@/app/(storefront)/shipping/page";
import { metadata as termsMetadata } from "@/app/(storefront)/terms/page";
import { metadata as rootMetadata } from "@/app/layout";
import { APP_NAME, SHARE_PICTURE_SRC, STOREFRONT_URL } from "@/lib/constants";
import { buildBreadcrumbJsonLd } from "@/lib/product-structured-data";

const SITE = "https://shop.example";
const query = (values: Record<string, string> = {}) => ({ searchParams: Promise.resolve(values) });
const inCategory = (values?: Record<string, string>, slug = "honey") => ({ params: Promise.resolve({ slug }), ...query(values) });
const product = (images: unknown[]) => ({ id: "p", name: "Honey", slug: "honey-500", variants: [], images });
const address = (metadata: Metadata) => metadata.alternates?.canonical;

beforeEach(() => {
  apiClient.mockImplementation(async (url: string) =>
    url === "/products/categories" ? [{ id: "c1", name: "Honey", slug: "honey" }] : product([]),
  );
});
afterEach(() => {
  vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example/");
  vi.stubEnv("NEXT_PUBLIC_IMAGE_CDN_URL", "");
});
afterAll(() => {
  vi.unstubAllEnvs();
});

describe("the main address of a page (B8-6)", () => {
  it("is its own on the home page and the text pages", async () => {
    const pages: Record<string, Metadata> = {
      "/": homeMetadata,
      "/about": aboutMetadata,
      "/privacy": privacyMetadata,
      "/terms": termsMetadata,
      "/returns": await returnsMetadata(),
      "/shipping": await shippingMetadata(),
    };
    for (const [path, metadata] of Object.entries(pages)) expect(address(metadata)).toBe(`${SITE}${path}`);
  });

  it("of a product leaves out the chosen size", async () => {
    // The page does not read ?variant=, so every size has this one.
    expect(address(await productMetadata(inCategory({}, "HONEY-500")))).toBe(`${SITE}/products/honey-500`);
  });

  it("in the product data has no second slash when the setting ends with one (W9)", () => {
    expect(STOREFRONT_URL).toBe(SITE);
    expect(JSON.stringify(buildBreadcrumbJsonLd({ ...product([]), category: { slug: "honey" } } as never, `${SITE}/p`))).toContain(
      `"${SITE}/products"`,
    );
  });

  it("of a list leaves out order and page size, and a later page keeps its own", async () => {
    expect(address(await listMetadata(query()))).toBe(`${SITE}/products`);
    expect(address(await listMetadata(query({ sort: "price_asc", limit: "48", page: "1" })))).toBe(`${SITE}/products`);
    expect(address(await listMetadata(query({ sort: "newest", limit: "16", page: "2" })))).toBe(`${SITE}/products?page=2`);
    expect(address(await listMetadata(query({ page: "x" })))).toBe(`${SITE}/products`);
    expect(address(await categoryMetadata(inCategory()))).toBe(`${SITE}/categories/honey`);
    expect(address(await categoryMetadata(inCategory({ sort: "price_asc", page: "3" })))).toBe(`${SITE}/categories/honey?page=3`);
  });

  it("of the list filtered by category is the page of that category", async () => {
    expect(address(await listMetadata(query({ sort: "newest", q: "", category: "honey" })))).toBe(`${SITE}/categories/honey`);
    expect(address(await listMetadata(query({ category: "gone" })))).toBeUndefined();
    expect(address(await categoryMetadata(inCategory({}, "gone")))).toBeUndefined();
  });

  it("is missing where search engines should not list the page", async () => {
    const found = [await searchMetadata(query({ q: "x" })), await listMetadata(query({ q: "x", category: "honey" }))];
    for (const page of [...found, accountMetadata, authMetadata, checkoutMetadata]) {
      expect(page.robots).toMatchObject({ index: false });
      expect(address(page)).toBeUndefined();
    }
    // Below these layouts are pages that would take over their address.
    for (const metadata of [cartMetadata, rootMetadata, storefrontLayout]) expect(metadata).not.toHaveProperty("alternates");
  });

  it.each(["http://localhost:3101", ""])("is missing while the shop has no public address (%j)", async (url) => {
    vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", url);
    expect(address(await productMetadata(inCategory()))).toBeUndefined();
    expect(address(await listMetadata(query()))).toBeUndefined();
    vi.resetModules();
    const layout = await import("@/app/(storefront)/layout");
    expect(layout.metadata.openGraph).toMatchObject({ type: "website" });
    expect(layout.metadata.openGraph.images).toBeUndefined();
  });
});

describe("the picture of a shared link (B8-6)", () => {
  it("is left out while the shop has none: the template has no logo of its own", () => {
    expect(SHARE_PICTURE_SRC === null || existsSync(path.join(__dirname, "../../public", SHARE_PICTURE_SRC))).toBe(true);
    if (SHARE_PICTURE_SRC === null) expect(storefrontLayout.openGraph.images).toBeUndefined();
  });

  /** Uploads are up to 5 MB as they are; a phone app drops such a picture. */
  const small = (url: string) => `${SITE}/_next/image?url=${encodeURIComponent(url)}&w=1200&q=75`;
  const productPicture = async (url: string) => {
    apiClient.mockResolvedValue(product([{ url, altText: "Jar" }]));
    return (await productMetadata(inCategory())).openGraph;
  };
  const UPLOAD = "/api/v1/media/products/p/honey.jpg";

  it("is the product's own photo where there is one, made small (F9-2)", async () => {
    expect(await productPicture("https://cdn.example/honey.jpg")).toMatchObject({
      siteName: APP_NAME,
      images: [{ url: small("https://cdn.example/honey.jpg"), alt: "Jar" }],
    });
    expect((await productPicture(UPLOAD))?.images).toEqual([{ url: small(SITE + UPLOAD), alt: "Jar" }]);
  });

  it("is made small only where the shop resizes pictures from: the picture CDN and the shop itself (F9-2)", async () => {
    vi.stubEnv("NEXT_PUBLIC_IMAGE_CDN_URL", "https://cdn.example/");
    expect((await productPicture(UPLOAD))?.images).toEqual([{ url: small(`https://cdn.example${UPLOAD}`), alt: "Jar" }]);
    expect((await productPicture(SITE + UPLOAD))?.images).toEqual([{ url: small(SITE + UPLOAD), alt: "Jar" }]);
    for (const url of ["https://elsewhere.example/a.jpg", "http://cdn.example/a.jpg"]) {
      expect((await productPicture(url))?.images).toEqual([{ url, alt: "Jar" }]);
    }
  });

  it.each(["http://localhost:3101", ""])("is left out of a product while the shop has no public address (%j, F9-2)", async (url) => {
    vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", url);
    expect((await productPicture(UPLOAD))?.images).toBeUndefined();
  });

  it("is the shop's own where there is no photo", async () => {
    apiClient.mockResolvedValue(product([]));
    const shop = storefrontLayout.openGraph.images;
    expect((await productMetadata(inCategory())).openGraph?.images).toEqual(shop);
    expect((homeMetadata).openGraph?.images).toEqual(shop);
  });
});
