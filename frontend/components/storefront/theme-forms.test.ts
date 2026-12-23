import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "@/lib/test/mini-dom";
import "@/lib/test/browser-storage";

/** Forms of the theme. Not synced, like the pages. */
vi.mock("@/lib/users-api", () => ({ getMyAddresses: async () => [] }));
const reviews = vi.hoisted(() => vi.fn());
vi.mock("@/lib/reviews-api", () => ({ getProductReviews: reviews }));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/lib/use-safe-router", () => ({ useSafeRouter: () => ({ push: vi.fn(), isReady: true }) }));
vi.mock("@/hooks/use-storefront-search", () => ({
  useStorefrontSearch: () => ({ results: null, loading: false, showPanel: false }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("next/link", () => ({ default: () => null }));

import AccountAddressesPage from "@/app/(account)/addresses/page";
import AccountSettingsPage from "@/app/(account)/settings/page";
import { ProductReviewsSection } from "@/components/product/ProductReviewsSection";
import { SearchInput } from "@/components/shared/SearchInput";
import { StorefrontSearchDropdown } from "@/components/shared/StorefrontSearchDropdown";
import { useAuthStore } from "@/stores/auth";

/** Form validation takes longer than the promise turns that mini-dom waits for. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
const open: Array<() => Promise<void>> = [];
async function show(component: Parameters<typeof mount>[0]) {
  const page = await mount(component, {});
  open.push(page.unmount);
  await settle();
  return {
    ...page,
    press: async (text: string) => {
      await page.click(text);
      await settle();
    },
    /** The error text a screen reader gives with the field, if the field is marked as wrong. */
    errorOf: (label: string) => {
      const input = page.field(label);
      if (input.props["aria-invalid"] !== true) return null;
      let top = input;
      while (top.parentNode) top = top.parentNode;
      return top.all().find((node) => node.props.id === input.props["aria-describedby"])?.textContent ?? null;
    },
  };
}

beforeEach(() => {
  useAuthStore.setState({
    accessToken: "token",
    storefrontSessionStatus: "authenticated",
    user: { id: "u1", email: null, phone: null, firstName: "", lastName: "", isVerified: true },
  });
});
afterEach(async () => {
  for (const unmount of open.splice(0)) await unmount();
});

describe("a form sent before the page's script has loaded", () => {
  it.each([
    ["app/(account)/addresses/page.tsx", 1],
    ["app/(account)/settings/page.tsx", 3],
    ["components/shared/NewsletterForm.tsx", 1],
  ])("%s keeps the values out of the address", (file, count) => {
    const source = readFileSync(path.resolve(__dirname, "../..", file), "utf8");
    expect(source.match(/<form\b/g)).toHaveLength(count);
    expect(source.match(/<form\s+method="post"/g) ?? []).toHaveLength(count);
  });

  it("the search still finds what was typed", () => {
    const html = renderToStaticMarkup(createElement(SearchInput, { defaultValue: "honey" }));
    expect(html).toMatch(/<form[^>]* action="\/search"/);
    expect(html).toMatch(/<input[^>]* name="q"/);
    expect(html).not.toContain('method="post"');
  });
});

describe("what a screen reader is told about a wrong field", () => {
  it("on the address form", async () => {
    const page = await show(AccountAddressesPage);
    await page.press("Add Address");
    expect(page.errorOf("Full Name")).toBeNull();
    await page.press("Save Address");
    for (const label of ["Full Name", "Phone", "Address Line 1", "City", "State", "Pincode"]) {
      expect(page.errorOf(label), label).toBeTruthy();
    }
    expect(page.errorOf("Address Line 2")).toBeNull();
  });

  it("on the settings page", async () => {
    const page = await show(AccountSettingsPage);
    await page.press("Save Profile");
    await page.press("Add Email");
    await page.press("Add Number");
    for (const label of ["First Name", "Email Address", "Mobile Number"]) expect(page.errorOf(label), label).toBeTruthy();
  });
});

describe("search suggestions", () => {
  const show = (failed: boolean) =>
    renderToStaticMarkup(
      createElement(StorefrontSearchDropdown, {
        query: "honey",
        loading: false,
        results: { products: [], categories: [], productTotal: 0, ...(failed ? { failed } : {}) },
      }),
    );

  it("say so when the search itself failed (E6-12)", () => {
    expect(show(true)).toContain("Search is not available right now. Please try again.");
    expect(show(true)).not.toContain("No products or categories found");
    expect(show(false)).toContain("No products or categories found");
  });
});

describe("product reviews", () => {
  const review = { id: "r1", rating: 5, body: "Good", images: [], createdAt: "2026-12-01T00:00:00.000Z", author: { firstName: "Asha", lastName: "" } };
  const load = async (total: number) => {
    reviews.mockResolvedValue({ items: [review], meta: { page: 1, limit: 12, total, totalPages: total } });
    const page = await mount(ProductReviewsSection, { productSlug: "honey" });
    open.push(page.unmount);
    return page.text();
  };

  it("say how many of them are shown, only when some are left out (K6-6)", async () => {
    expect(await load(40)).toContain("Showing the latest 1 of 40 reviews");
    expect(await load(1)).not.toContain("Showing the latest");
  });
});
