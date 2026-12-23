import { expect, it, vi } from "vitest";

/** Theme test: the page belongs to each client and is not synced, and neither is this file. */
const apiClient = vi.hoisted(() => vi.fn());

// The real `cache` keeps an answer only while Next.js serves a request; this one always does.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  cache: <T,>(read: (key: string) => T) => {
    const kept = new Map<string, T>();
    return (key: string) => {
      if (!kept.has(key)) kept.set(key, read(key));
      return kept.get(key);
    };
  },
}));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiClient,
}));

import ProductDetailPage, { generateMetadata } from "@/app/(storefront)/products/[slug]/page";

it("reads the product once for the title and the page together (P8-2)", async () => {
  apiClient.mockImplementation(async (path: string) =>
    path === "/products/honey" ? { id: "p", name: "Honey", slug: "honey", variants: [], images: [] } : {},
  );
  const params = Promise.resolve({ slug: "honey" });

  expect(await generateMetadata({ params })).toMatchObject({ title: "Honey" });
  await ProductDetailPage({ params });

  expect(apiClient.mock.calls.filter(([path]) => path === "/products/honey")).toHaveLength(1);
});
