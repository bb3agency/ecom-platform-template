import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import type { Product, ProductVariant } from "@/types/product";

/**
 * Theme files (pages, header, cart, product page) belong to each client, so these tests live in
 * the theme too and are not synced. Shared engine tests are in lib/.
 */
const { state, apiClient, logoutSession, replace } = vi.hoisted(() => ({
  state: {
    auth: {} as Record<string, unknown>,
    cart: {} as Record<string, unknown>,
    wishlist: {} as Record<string, unknown>,
    returnsEnabled: true,
  },
  apiClient: vi.fn(),
  logoutSession: vi.fn(async () => undefined),
  replace: vi.fn(),
}));

function fakeStore(read: () => Record<string, unknown>) {
  return Object.assign((select: (s: unknown) => unknown) => select(read()), { getState: read });
}
vi.mock("@/stores/auth", () => ({ useAuthStore: fakeStore(() => state.auth) }));
vi.mock("@/stores/cart", () => ({ useCartStore: fakeStore(() => state.cart) }));
vi.mock("@/stores/wishlist", () => ({ useWishlistStore: fakeStore(() => state.wishlist) }));
vi.mock("@/components/providers/StoreConfigProvider", async () => {
  const { parsePublicStoreConfig } = await import("@/lib/storefront-settings");
  const config = parsePublicStoreConfig({ deliveryEnabled: true, isCodEnabled: true, minOrderValuePaise: 0 });
  return { useStoreConfig: () => ({ ...config, returnsEnabled: state.returnsEnabled }), useRefreshStoreConfig: () => async () => config };
});
vi.mock("@/lib/auth-api", () => ({ logoutSession }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  usePathname: () => "/products",
  useRouter: () => ({ push: vi.fn(), replace }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiClient,
}));

import { metadata as aboutMetadata } from "@/app/(storefront)/about/page";
import CategoryProductsPage, { generateMetadata as categoryMetadata } from "@/app/(storefront)/categories/[slug]/page";
import { metadata as homeMetadata } from "@/app/(storefront)/page";
import { metadata as privacyMetadata } from "@/app/(storefront)/privacy/page";
import ProductDetailPage, { generateMetadata } from "@/app/(storefront)/products/[slug]/page";
import ProductsPage from "@/app/(storefront)/products/page";
import { generateMetadata as returnsMetadata } from "@/app/(storefront)/returns/page";
import { generateMetadata as shippingMetadata } from "@/app/(storefront)/shipping/page";
import { metadata as termsMetadata } from "@/app/(storefront)/terms/page";
import { CartWorkspace } from "@/components/cart/CartWorkspace";
import { AccountNav } from "@/components/layout/AccountNav";
import { MainNav } from "@/components/layout/MainNav";
import { MobileNav } from "@/components/layout/MobileNav";
import { ProductGallery } from "@/components/product/ProductGallery";
import { ProductVariantSelector } from "@/components/product/ProductVariantSelector";
import { StickyAddToCartBar } from "@/components/product/StickyAddToCartBar";
import { NewsletterForm } from "@/components/shared/NewsletterForm";
import { APP_NAME } from "@/lib/constants";

const NOT_FOUND = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };
const params = Promise.resolve({ slug: "honey" });
const down = new ApiError("INTERNAL_ERROR", "x", 503);
const missing = new ApiError("NOT_FOUND", "x", 404);

beforeEach(() => {
  vi.clearAllMocks();
  state.auth = {
    accessToken: "token",
    storefrontSessionStatus: "authenticated",
    user: { firstName: "Asha", lastName: "Rao", email: "asha@example.com" },
    logoutLocalSession: vi.fn(),
  };
  state.cart = { cart: null, items: [], isServerSynced: true, setCart: vi.fn(), clearCart: vi.fn() };
  state.wishlist = { items: new Set(["p1"]), clear: vi.fn() };
});

describe("product page", () => {
  it("answers not found only when the product does not exist", async () => {
    apiClient.mockRejectedValue(missing);
    await expect(ProductDetailPage({ params })).rejects.toMatchObject(NOT_FOUND);
    await expect(generateMetadata({ params })).resolves.toEqual({ title: "Product not found" });

    apiClient.mockRejectedValue(down);
    await expect(ProductDetailPage({ params })).rejects.toBe(down);
    await expect(generateMetadata({ params })).resolves.not.toEqual({ title: "Product not found" });
  });
});

describe("product page without a photo", () => {
  it("uses the shop placeholder in the purchase bar and lists no image for search engines", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    apiClient.mockResolvedValue({
      id: "p1",
      name: "Honey",
      slug: "honey",
      images: [{ id: "i1", url: "" }],
      variants: [{ id: "v1", name: "500g", sku: "H", price: 1000, isActive: true, inStock: true }],
    });
    const page = await ProductDetailPage({ params });
    const selector = findElement(page, (element) => "productImageSrc" in element.props);
    expect(selector?.props.productImageSrc).toBe("/images/product-placeholder.svg");
    const jsonLd = findElement(page, (element) => element.props.id === "product-jsonld");
    expect(JSON.stringify(jsonLd?.props.data)).not.toContain("next.svg");
    expect(JSON.stringify(await generateMetadata({ params }))).not.toContain("next.svg");
    vi.unstubAllGlobals();
  });
});

describe("product lists", () => {
  const productsPage = async () =>
    renderToStaticMarkup(await ProductsPage({ searchParams: Promise.resolve({}) }));
  const categoryPage = () => CategoryProductsPage({ params, searchParams: Promise.resolve({}) });
  const empty = { items: [], meta: { page: 1, limit: 12, total: 0, totalPages: 0 } };

  it("say so when products could not be loaded", async () => {
    apiClient.mockRejectedValue(down);
    expect(await productsPage()).toContain("We could not load our products");
    expect(renderToStaticMarkup(await categoryPage())).toContain("We could not load our products");
  });

  it("never mention the admin console to shoppers", async () => {
    apiClient.mockImplementation(async (path: string) =>
      path === "/products/categories" ? [{ id: "c1", name: "Honey", slug: "honey" }] : empty,
    );
    expect(await productsPage()).not.toMatch(/admin/i);
    expect(renderToStaticMarkup(await categoryPage())).not.toMatch(/admin/i);
  });

  it("answer not found for a category that does not exist", async () => {
    apiClient.mockImplementation(async (path: string) => (path === "/products/categories" ? [] : empty));
    await expect(categoryPage()).rejects.toMatchObject(NOT_FOUND);
  });
});

describe("category page", () => {
  const categories = [{ id: "c1", name: "JSTO Honey & Oils", slug: "honey" }];

  it("uses the category's own name, and the address only when that is unknown", async () => {
    apiClient.mockImplementation(async (path: string) =>
      path === "/products/categories" ? categories : { items: [], meta: { page: 1, limit: 12, total: 0, totalPages: 0 } },
    );
    const html = renderToStaticMarkup(await CategoryProductsPage({ params, searchParams: Promise.resolve({}) }));
    expect(html).toMatch(/<h1[^>]*>JSTO Honey &amp; Oils<\/h1>/);
    expect((await categoryMetadata({ params, searchParams: Promise.resolve({}) })).title).toContain("JSTO Honey & Oils");

    apiClient.mockRejectedValue(down);
    expect((await categoryMetadata({ params, searchParams: Promise.resolve({}) })).title).toMatch(/^Honey/);
  });
});

describe("a category whose older address has a space", () => {
  it("opens under its own name", async () => {
    apiClient.mockImplementation(async (path: string) =>
      path === "/products/categories"
        ? [{ id: "c1", name: "Odd Cat", slug: "x odd cat" }]
        : { items: [], meta: { page: 1, limit: 12, total: 0, totalPages: 0 } },
    );
    const odd = { params: Promise.resolve({ slug: "x%20odd%20cat" }), searchParams: Promise.resolve({}) };
    expect(renderToStaticMarkup(await CategoryProductsPage(odd))).toMatch(/<h1[^>]*>Odd Cat<\/h1>/);
  });
});

describe("a page number after the last page", () => {
  it("does not claim that there are no products", async () => {
    apiClient.mockImplementation(async (path: string) =>
      path === "/products/categories"
        ? [{ id: "c1", name: "Honey", slug: "honey" }]
        : { items: [], meta: { page: 99, limit: 12, total: 69, totalPages: 6 } },
    );
    const searchParams = Promise.resolve({ page: "99" });
    for (const page of [await ProductsPage({ searchParams }), await CategoryProductsPage({ params, searchParams })]) {
      const html = renderToStaticMarkup(page);
      expect(html).toContain("There are no products on this page");
      expect(html).not.toMatch(/No products (here|in this category) yet|No products found/);
    }
  });
});

describe("page titles", () => {
  const resolved = (title: unknown) =>
    typeof title === "string" ? `${title} | ${APP_NAME}` : (title as { absolute: string }).absolute;

  it("carry the shop's name once", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    const pages = [homeMetadata, aboutMetadata, privacyMetadata, termsMetadata, await returnsMetadata(), await shippingMetadata()];
    for (const { title } of pages) expect(resolved(title).split(APP_NAME)).toHaveLength(2);
    vi.unstubAllGlobals();
  });

  it("differ between the account pages", async () => {
    const layouts = await Promise.all([
      import("@/app/(account)/dashboard/layout"),
      import("@/app/(account)/orders/layout"),
      import("@/app/(account)/addresses/layout"),
      import("@/app/(account)/settings/layout"),
    ]);
    const titles = layouts.map(({ metadata }) => metadata.title);
    expect(titles.every(Boolean)).toBe(true);
    expect(new Set(titles).size).toBe(4);
  });
});

describe("cart page", () => {
  it("always has an alert region for errors", () => {
    const line = { id: "i1", variantId: "v1", quantity: 1, priceSnapshot: 1000, product: { name: "Honey" }, variant: { name: "500g", price: 1000 } };
    state.cart = {
      ...state.cart,
      items: [line],
      cart: { items: [line], subtotal: 1000, discountAmount: 0, total: 1000 },
    };
    expect(renderToStaticMarkup(createElement(CartWorkspace))).toContain('role="alert"');
  });
});

describe("the Easy Returns badge (C6-10)", () => {
  const line = { id: "l1", variantId: "v1", quantity: 1, priceSnapshot: 1000, variant: { id: "v1", name: "500g", product: { name: "Honey", slug: "honey" } } };

  it.each([true, false])("is on the cart and product pages only while the store takes returns (%s)", async (returnsEnabled) => {
    state.returnsEnabled = returnsEnabled;
    state.cart = { ...state.cart, items: [line], cart: { items: [line], subtotal: 1000, discountAmount: 0, total: 1000 } };
    const cartPage = renderToStaticMarkup(createElement(CartWorkspace));
    expect(cartPage).toContain("Fast Delivery");
    expect(cartPage.includes("Easy Returns")).toBe(returnsEnabled);

    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "http://localhost:3000/api/v1");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ deliveryEnabled: true, returnsEnabled })));
    apiClient.mockResolvedValue({
      id: "p1",
      name: "Honey",
      slug: "honey",
      images: [],
      variants: [{ id: "v1", name: "500g", sku: "H", price: 1000, isActive: true, inStock: true }],
    });
    const page = await ProductDetailPage({ params });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const badge = (text: string) => findElement(page, ({ type, props }) => type === "span" && props.children === text);
    expect(badge("Free Delivery")).toBeDefined();
    expect(badge("Easy Returns") !== undefined).toBe(returnsEnabled);
  });
});

describe("header account menu", () => {
  it("has a trigger that can be focused, and opens while focus is inside it", () => {
    const html = renderToStaticMarkup(createElement(MainNav));
    expect(html).toMatch(/<a[^>]*href="\/dashboard"[^>]*>(?:(?!<\/a>).)*My Account/);
    expect(html).toContain("group-focus-within:visible");

    state.auth = { accessToken: null, storefrontSessionStatus: "guest", user: null };
    expect(renderToStaticMarkup(createElement(MainNav))).toMatch(
      /<a[^>]*href="\/login\?redirect=%2Fproducts"[^>]*>(?:(?!<\/a>).)*Sign In \/ Register/,
    );
  });
});

describe("mobile menu", () => {
  it("is inert while closed", () => {
    expect(renderToStaticMarkup(createElement(MobileNav))).toMatch(/<div[^>]*role="dialog"[^>]*inert=""/);
  });

  it("throws no shadow onto the page while closed", () => {
    expect(renderToStaticMarkup(createElement(MobileNav))).not.toContain("shadow-2xl");
  });
});

/** First element in the tree that matches; components inside it are not rendered. */
function findElement(
  node: ReactNode,
  match: (element: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, match);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  return match(node) ? node : findElement(node.props.children as ReactNode, match);
}

describe("account menu sign out", () => {
  it("clears the cart and wishlist kept in this browser", async () => {
    const button = findElement(AccountNav(), (element) => element.type === "button");
    (button?.props.onClick as () => void)();
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/login"));
    expect(state.wishlist.clear).toHaveBeenCalledOnce();
    expect(state.cart.clearCart).toHaveBeenCalledOnce();
  });
});

describe("product gallery", () => {
  it("shows the shop placeholder when there is no photo", () => {
    for (const images of [[], [{ url: "", altText: "Honey" }], [{ url: "/next.svg", altText: "Honey" }]]) {
      const html = renderToStaticMarkup(createElement(ProductGallery, { images, productName: "Honey" }));
      expect(html).toContain("product-placeholder.svg");
      expect(html).not.toContain("next.svg");
    }
  });
});

describe("product page purchase controls", () => {
  const variant = {
    id: "v1",
    name: "500g",
    sku: "H-500",
    price: 1000,
    isActive: true,
    inStock: true,
    lowStock: false,
    availableQuantity: null,
  };

  it("keeps the hidden sticky bar out of the tab order", () => {
    const html = renderToStaticMarkup(
      createElement(StickyAddToCartBar, {
        productName: "Honey",
        productImage: "/images/product-placeholder.svg",
        imageAlt: "Honey",
        price: 1000,
        variantId: "v1",
        inStock: true,
      }),
    );
    expect(html).toMatch(/^<div[^>]*inert=""/);
  });

  // In a column `flex-1` means a height of 0 to start from, which wins over `h-12`.
  it("keeps the full height of controls that are stacked on phones", () => {
    const product = { name: "Honey", variants: [variant as ProductVariant] } as Product;
    const selector = renderToStaticMarkup(
      createElement(ProductVariantSelector, { product, defaultVariant: variant as ProductVariant, productImageSrc: "/x.svg", productImageAlt: "Honey" }),
    );
    const buttons = /id="pdp-atc-anchor"(.*?)<\/div>/.exec(selector)?.[1] ?? "";
    expect(buttons.match(/<button/g)).toHaveLength(2);
    for (const html of [buttons, renderToStaticMarkup(createElement(NewsletterForm))]) {
      expect(html).toMatch(/\bh-1[12]\b/);
      expect(html).toMatch(/[" ]sm:flex-1[" ]/);
      expect(html).not.toMatch(/[" ]flex-1[" ]/);
    }
  });

  it("calls the quantity limit what it is: a limit per add, not per order", () => {
    // The hint appears at the limit, so render with a limit of one.
    const one = { ...variant, availableQuantity: 1 } as ProductVariant;
    const product = { name: "Honey", variants: [one] } as Product;
    const html = renderToStaticMarkup(
      createElement(ProductVariantSelector, {
        product,
        defaultVariant: one,
        productImageSrc: "/images/product-placeholder.svg",
        productImageAlt: "Honey",
      }),
    );
    expect(html).toContain("Maximum 1 at a time.");
  });
});
