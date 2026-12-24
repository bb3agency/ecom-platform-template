import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import { addressBar } from "./test/address-bar";
import { AdminCouponsList } from "@/components/admin/AdminCouponsList";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("next/navigation", async () => (await import("./test/address-bar")).navigation);
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => api }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ adminUser: { role: "ADMIN", permissions: ["coupons:read", "coupons:write"] } }),
}));

const coupon = {
  id: "c1", code: "SAVE10", type: "PERCENTAGE_OFF", value: 10, minOrderPaise: 0, maxUsesTotal: null, maxUsesPerUser: null,
  usesCount: 0, isActive: true, validFrom: "2026-12-01T00:00:00.000Z", validUntil: null, status: "active",
};
const list = (items: object[]) => ({ items, meta: { page: 1, limit: 50, total: items.length, totalPages: 1 } });

beforeEach(() => {
  addressBar.open("/admin/coupons");
  api.mockReset();
});

describe("cloning a coupon (B5-7)", () => {
  it("repeats the same request when the first answer was lost, and starts a new one for another code", async () => {
    let lost = true;
    api.mockImplementation(async (_url: string, init?: { method?: string }) => {
      if (init?.method === "POST" && lost) throw new TypeError("Failed to fetch");
      return list([coupon]);
    });
    const page = await mount(AdminCouponsList, {});
    await page.click("Clone coupon");
    await page.type("SAVE10-COPY", "COPY1");
    await page.clickInRow("COPY1", "Clone");
    await page.clickInRow("COPY1", "Clone");
    await page.type("SAVE10-COPY", "COPY2");
    lost = false;
    await page.clickInRow("COPY2", "Clone");
    const keys = api.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => init.idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});

describe("an empty or failed coupon list", () => {
  it("does not say there are no coupons when a search finds none", async () => {
    api.mockResolvedValue(list([]));
    const page = await mount(AdminCouponsList, {});
    expect(page.text()).toContain("No coupons created");
    await page.type("Search coupons by code...", "NOPE");
    expect(page.text()).toContain("No coupons match");
    expect(page.text()).not.toContain("No coupons created");
  });

  it("offers another try when the list could not be loaded", async () => {
    api.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    api.mockResolvedValue(list([coupon]));
    const page = await mount(AdminCouponsList, {});
    await page.click("Try again");
    expect(page.text()).toContain("SAVE10");
    expect(page.hasButton("Try again")).toBe(false);
  });
});

it("shows a coupon that has not started as Scheduled, and can list only those", async () => {
  addressBar.open("/admin/coupons?status=scheduled");
  api.mockResolvedValue({
    items: [
      {
        id: "c1",
        code: "SOON10",
        type: "PERCENTAGE_OFF",
        value: 10,
        minOrderPaise: 0,
        maxUsesTotal: null,
        maxUsesPerUser: null,
        usesCount: 0,
        isActive: true,
        validFrom: "2027-01-01T00:00:00.000Z",
        validUntil: null,
        status: "scheduled",
      },
    ],
    meta: { page: 1, limit: 50, total: 1, totalPages: 1 },
  });
  const page = await mount(AdminCouponsList, {});
  // Once in the filter, once as the badge of the row.
  expect(page.text().split("Scheduled")).toHaveLength(3);
  expect(api.mock.calls.map(([url]) => url as string).some((url) => url.includes("status=scheduled"))).toBe(true);
});
