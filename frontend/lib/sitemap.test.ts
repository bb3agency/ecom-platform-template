import { afterEach, describe, expect, it, vi } from "vitest";
import sitemap from "@/app/sitemap";
import { fetchStorefrontProducts } from "@/lib/storefront-products";

vi.mock("@/lib/storefront-products", () => ({ fetchStorefrontProducts: vi.fn() }));
vi.mock("@/lib/categories", () => ({ getStoreCategories: vi.fn(async () => []) }));

describe("sitemap", () => {
  afterEach(() => vi.unstubAllEnvs());

  function productsUnavailable() {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example");
    vi.mocked(fetchStorefrontProducts).mockResolvedValue({
      products: [],
      meta: null,
      failure: "unavailable",
    });
  }

  it("fails instead of publishing a sitemap without products when the API is down", async () => {
    productsUnavailable();
    await expect(sitemap()).rejects.toThrow();
  });

  it("does not stop a build when the API is down", async () => {
    productsUnavailable();
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    await expect(sitemap()).resolves.not.toHaveLength(0);
  });
});
