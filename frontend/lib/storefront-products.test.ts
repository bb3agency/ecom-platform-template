import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";

const { apiClient } = vi.hoisted(() => ({ apiClient: vi.fn() }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiClient,
}));

import {
  fetchFeaturedStorefrontProducts,
  fetchStorefrontCategoryProducts,
  fetchStorefrontProducts,
  isMissingResourceError,
} from "@/lib/storefront-products";

const emptyList = { items: [], meta: { page: 1, limit: 12, total: 0, totalPages: 0 } };
const product = (id: string, isFeatured = false) => ({ id, name: id, slug: id, isFeatured });
const list = (...items: unknown[]) => ({
  items,
  meta: { page: 1, limit: 8, total: items.length, totalPages: 1 },
});

beforeEach(() => {
  apiClient.mockReset();
});

describe("product lists when the API cannot answer", () => {
  it("says the list is unavailable instead of passing it off as an empty shop", async () => {
    for (const error of [new ApiError("INTERNAL_ERROR", "x", 503), new TypeError("Failed to fetch")]) {
      apiClient.mockRejectedValue(error);
      await expect(fetchStorefrontProducts()).resolves.toMatchObject({
        products: [],
        failure: "unavailable",
      });
      await expect(fetchStorefrontCategoryProducts("fruits")).resolves.toMatchObject({
        products: [],
        failure: "unavailable",
      });
    }
  });

  it("reports no failure for a list that is really empty", async () => {
    apiClient.mockResolvedValue(emptyList);
    expect((await fetchStorefrontProducts()).failure).toBeUndefined();
  });
});

describe("category that does not exist", () => {
  const answer = (categories: () => unknown) =>
    apiClient.mockImplementation(async (path: string) =>
      path === "/products/categories" ? categories() : emptyList,
    );

  it("is reported as not found, although the API answers with an empty list", async () => {
    answer(() => [{ id: "c1", name: "Fruits", slug: "fruits" }]);
    expect((await fetchStorefrontCategoryProducts("no-such-category")).failure).toBe("not-found");
    expect((await fetchStorefrontCategoryProducts("fruits")).failure).toBeUndefined();
  });

  it("is not assumed when the category list cannot be read", async () => {
    answer(() => {
      throw new ApiError("INTERNAL_ERROR", "x", 500);
    });
    expect((await fetchStorefrontCategoryProducts("fruits")).failure).toBeUndefined();
  });
});

describe("an older category address with a space, other letters or a percent sign", () => {
  it.each([
    ["a%20b", "a b"],
    ["x-%E0%A4%AE%E0%A4%B8%E0%A4%BE%E0%A4%B2%E0%A5%87", "x-मसाले"],
    ["100%", "100%"],
  ])("%s is asked for once encoded, and known", async (param, slug) => {
    apiClient.mockImplementation(async (path: string) =>
      path === "/products/categories" ? [{ id: "c1", name: "Odd", slug }] : emptyList,
    );
    expect((await fetchStorefrontCategoryProducts(param)).failure).toBeUndefined();
    expect(apiClient.mock.calls[0]![0]).toMatch(`/products/categories/${encodeURIComponent(slug)}/products?`);
  });
});

describe("isMissingResourceError", () => {
  it("is true only when the API says the item does not exist", () => {
    expect(isMissingResourceError(new ApiError("NOT_FOUND", "x", 404))).toBe(true);
    // The slug is the only input, so a refused slug cannot belong to a product.
    expect(isMissingResourceError(new ApiError("VALIDATION_ERROR", "x", 400))).toBe(true);
    for (const status of [408, 429, 500, 503]) {
      expect(isMissingResourceError(new ApiError("X", "x", status))).toBe(false);
    }
    expect(isMissingResourceError(new TypeError("Failed to fetch"))).toBe(false);
  });
});

describe("fetchFeaturedStorefrontProducts", () => {
  const newest = Array.from({ length: 8 }, (_, i) => product(`new-${i}`));

  it("puts a featured product first even when eight newer products exist", async () => {
    apiClient.mockImplementation(async (path: string) =>
      path.includes("featured=true") ? list(product("old-featured", true)) : list(...newest),
    );
    const ids = (await fetchFeaturedStorefrontProducts(8)).map((p) => p.id);
    expect(ids).toEqual(["old-featured", "new-0", "new-1", "new-2", "new-3", "new-4", "new-5", "new-6"]);
  });

  it("lists a product that is both featured and new once", async () => {
    apiClient.mockImplementation(async (path: string) =>
      path.includes("featured=true") ? list(product("new-0", true)) : list(product("new-0", true), product("new-1")),
    );
    expect((await fetchFeaturedStorefrontProducts(8)).map((p) => p.id)).toEqual(["new-0", "new-1"]);
  });

  it("still shows the newest products when the featured list fails", async () => {
    apiClient.mockImplementation(async (path: string) => {
      if (path.includes("featured=true")) throw new ApiError("INTERNAL_ERROR", "x", 500);
      return list(...newest);
    });
    expect(await fetchFeaturedStorefrontProducts(8)).toHaveLength(8);
  });
});
