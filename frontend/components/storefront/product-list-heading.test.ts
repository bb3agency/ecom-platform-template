import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

/** Theme test: the page belongs to each client and is not synced, and neither is this file. */
const { apiClient } = vi.hoisted(() => ({ apiClient: vi.fn() }));
vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), apiClient }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/products",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import ProductsPage from "@/app/(storefront)/products/page";

const empty = { items: [], meta: { page: 1, limit: 16, total: 0, totalPages: 0 } };
const heading = async () =>
  renderToStaticMarkup(await ProductsPage({ searchParams: Promise.resolve({ category: "cold-oils" }) })).match(/<h1[^>]*>(.*?)<\/h1>/)![1];

it("names a filtered list as the merchant named the category, and after the address only when that is unknown (B8-8)", async () => {
  apiClient.mockImplementation(async (url: string) =>
    url === "/products/categories" ? [{ id: "c1", name: "Oils, Cold Pressed", slug: "cold-oils" }] : empty,
  );
  expect(await heading()).toBe("Oils, Cold Pressed");

  apiClient.mockImplementation(async () => empty);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(await heading()).toBe("cold oils");
});
