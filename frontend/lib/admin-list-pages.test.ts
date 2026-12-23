import type { ComponentType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import { addressBar } from "./test/address-bar";
import AdminDashboardPage from "@/app/(admin)/admin/page";
import AdminCouponsPage from "@/app/(admin)/admin/coupons/page";
import AdminCustomersPage from "@/app/(admin)/admin/customers/page";
import AdminOrdersPage from "@/app/(admin)/admin/orders/page";
import AdminPaymentsPage from "@/app/(admin)/admin/payments/page";
import AdminReviewsPage from "@/app/(admin)/admin/reviews/page";
import AdminShipmentsPage from "@/app/(admin)/admin/shipments/page";
import { AdminAnalyticsPageContent } from "@/components/admin/AdminAnalyticsPanels";
import { allTimeRange, rangeToISO } from "@/components/admin/AdminDateRangePicker";
import { ADMIN_PERMISSIONS } from "@/lib/permissions";

const state = vi.hoisted(() => ({ api: vi.fn(), permissions: [] as string[] }));

vi.mock("next/navigation", async () => (await import("./test/address-bar")).navigation);
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/hooks/use-authenticated-api", () => ({
  useAuthenticatedApi: () => state.api,
  useFileDownloader: () => ({ fetch: vi.fn() }),
}));
vi.mock("@/hooks/use-admin-data-refresh-effect", () => ({ useAdminDataRefreshEffect: () => undefined }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ status: "ready", adminUser: { role: "ADMIN", permissions: state.permissions } }),
}));
vi.mock("@/contexts/admin-delivery-context", () => ({
  useAdminDelivery: () => ({ showShipments: true, deliveryEnabled: true }),
}));
vi.mock("@/contexts/admin-shell-context", () => {
  const shell = { registerExportHandler: () => () => undefined, triggerExport: () => undefined };
  return { useAdminShell: () => shell };
});
vi.mock("@/components/admin/AdminDashboardPanels", () => {
  const names = ["ActionQueue", "DashboardKpis", "SalesChart", "TopProducts", "SalesByCategory", "RecentOrders", "LowStock"];
  return Object.fromEntries(names.map((name) => [`Admin${name}Panel`, () => null]));
});

const { HTMLElement: PageElement } = window as unknown as { HTMLElement: unknown };
Object.assign(globalThis, { Element: PageElement });
Object.assign(window, { setInterval, clearInterval, Element: PageElement });

const requested = () => state.api.mock.calls.map(([path]) => decodeURIComponent(String(path)));

beforeEach(() => {
  state.permissions = Object.values(ADMIN_PERMISSIONS);
  state.api.mockReset().mockImplementation(async (path: string) =>
    path.includes("order-status-counts")
      ? { current: { total: 0, byStatus: {} } }
      : { items: [], meta: { page: 1, limit: 20, total: 0, totalPages: 1 } },
  );
  addressBar.open("/admin");
});

describe("Export button (JADM-12)", () => {
  const withExport: [string, ComponentType<object>][] = [
    ["orders", AdminOrdersPage],
    ["dashboard", AdminDashboardPage],
    ["analytics", AdminAnalyticsPageContent],
    ["coupons", AdminCouponsPage],
    ["payments", AdminPaymentsPage],
  ];
  it.each(withExport)("is on the %s page", async (_name, Page) => {
    expect((await mount(Page, {})).hasButton("Export CSV")).toBe(true);
  });

  it.each<[string, ComponentType<object>]>([
    ["customers", AdminCustomersPage],
    ["reviews", AdminReviewsPage],
    ["shipments", AdminShipmentsPage],
  ])("is not on the %s page, which has nothing to export", async (_name, Page) => {
    const page = await mount(Page, {});
    expect(page.text()).toMatch(/All time|\d{4} – /); // the date range stays
    expect(page.hasButton("Export CSV")).toBe(false);
  });

  it.each(withExport.slice(0, 3))("is not on the %s page for an admin who may not export", async (_name, Page) => {
    state.permissions = Object.values(ADMIN_PERMISSIONS).filter((permission) => !permission.endsWith(":export"));
    expect((await mount(Page, {})).hasButton("Export CSV")).toBe(false);
  });
});

describe("orders filtered to refunds still owed (JADM-16)", () => {
  const NOTHING_OWED = "Every refund has reached the customer";

  it("says only what the chosen dates show, and offers all time", async () => {
    addressBar.open("/admin/orders?refund=owed");
    const page = await mount(AdminOrdersPage, {});
    expect(page.text()).not.toContain(NOTHING_OWED);
    expect(page.text()).toContain("No refunds owed on orders placed");
    expect(page.text()).toContain("Older orders may still have one");

    state.api.mockClear();
    await page.click("Show all time");
    const { fromISO } = rangeToISO(allTimeRange().from, allTimeRange().to);
    expect(requested().some((path) => path.startsWith("/admin/orders?") && path.includes(`from=${fromISO}`))).toBe(true);
    expect(page.text()).toContain(NOTHING_OWED);
    expect(page.hasButton("Show all time")).toBe(false);
  });

  it("does not say nothing is owed when another filter narrows the list", async () => {
    addressBar.open("/admin/orders?refund=owed&status=DELIVERED&range=all");
    const page = await mount(AdminOrdersPage, {});
    expect(page.text()).not.toContain(NOTHING_OWED);
    expect(page.text()).toContain("No orders match these filters");
  });
});
