import { act, useEffect, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount as mountPage, settle } from "./test/mini-dom";
import { addressBar } from "./test/address-bar";
import AdminDashboardPage from "@/app/(admin)/admin/page";
import AdminCouponsPage from "@/app/(admin)/admin/coupons/page";
import AdminCustomersPage from "@/app/(admin)/admin/customers/page";
import AdminOrdersPage from "@/app/(admin)/admin/orders/page";
import AdminPaymentsPage from "@/app/(admin)/admin/payments/page";
import AdminProductsPage from "@/app/(admin)/admin/products/page";
import AdminReviewsPage from "@/app/(admin)/admin/reviews/page";
import AdminShipmentsPage from "@/app/(admin)/admin/shipments/page";
import { AdminAnalyticsPageContent } from "@/components/admin/AdminAnalyticsPanels";
import { AdminCouponAnalyticsPanel } from "@/components/admin/AdminCouponAnalyticsPanel";
import { AdminInventoryPageClient } from "@/components/admin/AdminInventoryPageClient";
import { AdminLowStockList } from "@/components/admin/AdminLowStockList";
import { AdminNotificationsPanel } from "@/components/admin/AdminNotificationsPanel";
import { AdminReturnsList } from "@/components/admin/AdminReturnsList";
import { AdminSearchPanel } from "@/components/admin/AdminSearchPanel";
import { AdminShipmentsList } from "@/components/admin/AdminShipmentsList";
import { useAdminList, type UseAdminListResult } from "@/hooks/use-admin-list";
import { allTimeRange, rangeToISO } from "@/components/admin/AdminDateRangePicker";
import type { AdminListFilterSpecs, AdminListQuery } from "@/lib/admin-list";
import { localDay } from "@/lib/local-day";
import { ADMIN_PERMISSIONS } from "@/lib/permissions";

const { api, links } = vi.hoisted(() => ({ api: vi.fn(), links: [] as string[] }));
vi.mock("next/navigation", async () => (await import("./test/address-bar")).navigation);
vi.mock("next/link", async () => {
  const { createElement } = await import("react");
  return {
    default: ({ children, href }: { children: React.ReactNode; href: string }) => {
      links.push(href);
      return createElement("a", null, children);
    },
  };
});
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/hooks/use-authenticated-api", () => ({
  useAuthenticatedApi: () => api,
  useFileDownloader: () => ({ fetch: vi.fn() }),
}));
vi.mock("@/hooks/use-admin-data-refresh-effect", () => ({ useAdminDataRefreshEffect: () => undefined }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({
    status: "ready",
    adminUser: { role: "ADMIN", permissions: Object.values(ADMIN_PERMISSIONS) },
  }),
}));
vi.mock("@/contexts/admin-delivery-context", () => ({
  useAdminDelivery: () => ({ showShipments: true, deliveryEnabled: true }),
}));
vi.mock("@/contexts/admin-shell-context", () => {
  const shell = { registerExportHandler: () => () => undefined, triggerExport: () => undefined };
  return { useAdminShell: () => shell };
});

const answer = (items: unknown[], total = items.length, limit = 20) => ({
  items,
  meta: { page: 1, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
});
/** Query strings requested from `path`; the limit=1 counts and the lists beside it are left out. */
const requested = (path: string) =>
  api.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith(`${path}?`) && !/limit=1(&|$)/.test(url))
    .map((url) => Object.fromEntries(new URLSearchParams(url.split("?")[1])));

const open: Array<() => Promise<void>> = [];
const mount: typeof mountPage = async (component, props) => {
  const page = await mountPage(component, props);
  open.push(page.unmount);
  return page;
};
afterEach(async () => {
  for (const unmount of open.splice(0)) await unmount();
});

/** Something that happens while a list is on screen, and what follows from it. */
const during = async (event: () => void) => {
  await act(async () => event());
  await settle();
};
/** A link, Back or Forward while the list is open. */
const go = (href: string) => during(() => addressBar.open(href));

beforeEach(() => {
  links.length = 0;
  api.mockReset().mockImplementation(async (path: string) =>
    path.includes("order-status-counts") ? { current: { total: 0, byStatus: {} } } : answer([]),
  );
  addressBar.open("/admin");
});

// ── The hook ────────────────────────────────────────────────────────────────

type ProbeFilters = { status: string; note: string };
const PROBE_FILTERS: AdminListFilterSpecs<ProbeFilters> = {
  status: { defaultValue: "", allowed: ["NEW", "DONE"] },
  note: { defaultValue: "", param: false },
};
let list: UseAdminListResult<string, ProbeFilters>;
const fetchPage = vi.fn();
const askFor = (query: AdminListQuery<ProbeFilters>) => fetchPage(query) as Promise<unknown>;
function ProbeList() {
  const shown = useAdminList<string, ProbeFilters>({ filters: PROBE_FILTERS, fetchPage: askFor, refreshScopes: "orders" });
  useEffect(() => {
    list = shown;
  });
  return null;
}
const asked = () =>
  fetchPage.mock.calls.map(([{ filters, page }]) => `${filters.status || "all"}/${filters.note}/${page}`);

describe("useAdminList and the address", () => {
  beforeEach(() => {
    fetchPage.mockReset().mockImplementation(async () => answer(["row"], 200));
  });

  it("starts from the address of the page being shown, not from the one before it", async () => {
    addressBar.open("/admin/orders?page=5&status=DONE");
    addressBar.render("/admin/probe?status=NEW"); // The bar still says orders, page 5.
    await mount(ProbeList, {});
    expect(asked()).toEqual(["NEW//1"]);
  });

  it("follows a link to the list that is already open, with one request", async () => {
    addressBar.open("/admin/probe?status=NEW&page=3");
    await mount(ProbeList, {});
    fetchPage.mockClear();
    await go("/admin/probe?status=DONE");
    expect(asked()).toEqual(["DONE//1"]);
    await go("/admin/probe");
    expect(asked()).toEqual(["DONE//1", "all//1"]);
    expect(addressBar.writes).toEqual([]);
  });

  it("asks once and writes the address once for a filter change", async () => {
    addressBar.open("/admin/probe?page=3&range=all");
    await mount(ProbeList, {});
    fetchPage.mockClear();
    await during(() => list.setFilter("status", "NEW"));
    expect(asked()).toEqual(["NEW//1"]);
    expect(addressBar.writes).toEqual(["/admin/probe?range=all&status=NEW"]);
    await during(() => list.setPage(2));
    expect(asked()).toEqual(["NEW//1", "NEW//2"]);
    expect(addressBar.href).toBe("/admin/probe?range=all&status=NEW&page=2");
  });

  it("keeps the last of two changes made before the address has caught up", async () => {
    await mount(ProbeList, {});
    fetchPage.mockClear();
    await during(() => {
      list.setFilter("status", "NEW");
      list.setPage(4);
      list.setFilter("status", "DONE");
    });
    expect(asked()).toEqual(["DONE//1"]);
    expect(list.filters.status).toBe("DONE");
    // The address the list wrote in between is still a link like any other.
    await go("/admin/probe?status=NEW");
    expect(list.filters.status).toBe("NEW");
  });

  it("returns to page 1 in the same request for a filter that is not in the address", async () => {
    addressBar.open("/admin/probe?page=3");
    await mount(ProbeList, {});
    fetchPage.mockClear();
    await during(() => list.setFilter("note", "rice"));
    expect(asked()).toEqual(["all/rice/1"]);
    expect(addressBar.href).toBe("/admin/probe");
    await go("/admin/probe?status=NEW");
    expect(asked()).toEqual(["all/rice/1", "NEW/rice/1"]);
  });

  it("goes to the last page with rows when its page has become empty (P6-3)", async () => {
    addressBar.open("/admin/probe?page=2");
    fetchPage.mockImplementation(async ({ page }: AdminListQuery<ProbeFilters>) => answer(page > 1 ? [] : ["row"], 20));
    await mount(ProbeList, {});
    expect(asked()).toEqual(["all//2", "all//1"]);
    expect(list.items).toEqual(["row"]);
    expect(list.page).toBe(1);
    // Not written to the address: the admin may already be on the way to another page (F7-1).
    expect(addressBar.writes).toEqual([]);
    await during(() => list.setFilter("status", "NEW"));
    expect(asked().at(-1)).toBe("NEW//1");
    expect(addressBar.href).toBe("/admin/probe?status=NEW");
  });

  it("leaves the address of the next page alone when its last answer finds its page empty (F7-1)", async () => {
    addressBar.open("/admin/probe?page=14");
    let send: (rows: unknown) => void = () => undefined;
    fetchPage.mockImplementationOnce(() => new Promise((resolve) => (send = resolve)));
    await mount(ProbeList, {});
    addressBar.leaveFor("/admin/products");
    await during(() => send(answer([], 260)));
    expect(addressBar.writes).toEqual([]);
    expect(addressBar.href).toBe("/admin/products");
  });

  it("does not write a filter into the address of another page (F7-1)", async () => {
    addressBar.open("/admin/probe?page=2");
    await mount(ProbeList, {});
    addressBar.leaveFor("/admin/products");
    await during(() => list.setFilter("status", "NEW"));
    expect(addressBar.writes).toEqual([]);
    expect(addressBar.href).toBe("/admin/products");
  });
});

// ── The pages ───────────────────────────────────────────────────────────────

describe("date range in the address", () => {
  const allTime = () => rangeToISO(allTimeRange().from, allTimeRange().to).fromISO;

  it("opens a dashboard link with its filter and all time while the bar still shows the dashboard", async () => {
    addressBar.render("/admin/orders?refund=owed&range=all");
    await mount(AdminOrdersPage, {});
    expect(requested("/admin/orders")).toEqual([expect.objectContaining({ refund: "owed", page: "1", from: allTime() })]);
  });

  it("is kept with the page number for Back", async () => {
    addressBar.open("/admin/orders?page=3");
    const page = await mount(AdminOrdersPage, {});
    api.mockClear();
    await page.click(" – ");
    await page.click("All time");
    expect(requested("/admin/orders")).toEqual([expect.objectContaining({ page: "1", from: allTime() })]);
    expect(addressBar.href).toBe("/admin/orders?range=all");

    api.mockClear();
    await go("/admin/orders?range=2026-11-01..2026-11-30&page=2");
    const november = rangeToISO("2026-11-01", "2026-11-30");
    expect(requested("/admin/orders")).toEqual([
      expect.objectContaining({ page: "2", from: november.fromISO, to: november.toISO }),
    ]);
  });

  describe("on the next day (W8-2)", () => {
    beforeEach(() => void vi.useFakeTimers({ now: new Date("2026-12-23T10:00:00"), toFake: ["Date", "setInterval", "clearInterval"] }));
    afterEach(() => void vi.useRealTimers());
    /** First and last day of the last list request. */
    const days = () => {
      const { from, to } = requested("/admin/orders").at(-1)!;
      return `${localDay(new Date(from!))}..${localDay(new Date(to!))}`;
    };
    const pick = async (page: Awaited<ReturnType<typeof mount>>, label: string) => {
      await page.click(" – ");
      await page.click(label);
    };

    it.each([
      ["Today", "last-1", "2026-12-23..2026-12-23", "2026-12-24..2026-12-24"],
      ["Last 30 days", "last-30", "2026-11-24..2026-12-23", "2026-11-25..2026-12-24"],
      ["Last 90 days", "last-90", "2026-09-25..2026-12-23", "2026-09-26..2026-12-24"],
    ])("%s still ends today after a refresh", async (label, name, before, after) => {
      addressBar.open("/admin/orders");
      const page = await mount(AdminOrdersPage, {});
      await pick(page, label);
      expect(days()).toBe(before);
      expect(addressBar.href).toBe(`/admin/orders?range=${name}`);
      await page.unmount();

      vi.setSystemTime(new Date("2026-12-24T09:00:00"));
      await mount(AdminOrdersPage, {});
      expect(days()).toBe(after);
    });

    it.each(["", "?range=last-7"])("a list left open overnight goes on with the new day (%j)", async (search) => {
      addressBar.open(`/admin/orders${search}`);
      await mount(AdminOrdersPage, {});
      expect(days()).toBe("2026-12-17..2026-12-23");
      vi.setSystemTime(new Date("2026-12-24T00:00:30"));
      await during(() => vi.advanceTimersByTime(60_000));
      expect(days()).toBe("2026-12-18..2026-12-24");
    });

    it("dates picked by hand stay as they are, also when they equal a quick range today", async () => {
      addressBar.open("/admin/orders?page=2");
      const page = await mount(AdminOrdersPage, {});
      await page.click(" – ");
      await page.type("From", "2026-12-17");
      await page.type("To", "2026-12-23");
      await page.click("Apply");
      expect(addressBar.href).toBe("/admin/orders?range=2026-12-17..2026-12-23");
      vi.setSystemTime(new Date("2026-12-24T09:00:00"));
      await during(() => vi.advanceTimersByTime(60_000));
      expect(days()).toBe("2026-12-17..2026-12-23");
      await page.unmount();
      await mount(AdminOrdersPage, {});
      expect(days()).toBe("2026-12-17..2026-12-23");
    });

    it("the page's own range is not written into the address", async () => {
      addressBar.open("/admin/orders?range=last-30");
      await pick(await mount(AdminOrdersPage, {}), "Last 7 days");
      expect(addressBar.href).toBe("/admin/orders");
      addressBar.open("/admin/customers?range=last-30");
      await pick(await mount(AdminCustomersPage, {}), "All time");
      expect(addressBar.href).toBe("/admin/customers");
    });
  });

  it.each(["last-31", "last-", "2026-02-30..2026-03-01", "2026-03-02..2026-03-01", "x..y", ""])("ignores %j", async (range) => {
    addressBar.open(`/admin/customers?range=${range}`);
    expect((await mount(AdminCustomersPage, {})).hasButton("All time")).toBe(true);
  });

  it("reaches the payments list and its own date boxes in one request", async () => {
    addressBar.open("/admin/payments?page=2&status=FAILED");
    const page = await mount(AdminPaymentsPage, {});
    api.mockClear();
    await go("/admin/payments?status=FAILED&range=2026-11-01..2026-11-30");
    const asks = () => requested("/admin/payments").filter(({ limit }) => limit === "50");
    expect(asks()).toHaveLength(1);
    expect(page.field("From").props.value).toBe("2026-11-01");
    api.mockClear();
    await page.type("From", "2026-11-10");
    expect(asks()).toEqual([expect.objectContaining({ status: "FAILED", from: rangeToISO("2026-11-10", "").fromISO })]);
  });
});

describe("“View all” links (P6-2)", () => {
  it.each<[string, ComponentType<object>, string, string]>([
    ["orders", AdminOrdersPage, "/admin/orders", "Search orders by number, customer, phone or AWB"],
    ["products", AdminProductsPage, "/admin/products", "Search products by name or SKU"],
    ["customers", AdminCustomersPage, "/admin/users", "Search customers"],
  ])("search the %s list, and the box shows for what", async (name, Page, path, box) => {
    addressBar.open(`/admin/${name}?search=Asha`);
    const page = await mount(Page, {});
    expect(requested(path)).toEqual([expect.objectContaining({ search: "Asha" })]);
    expect(page.field(box).props.value).toBe("Asha");
    // The same link again, for something else, with the list already open.
    await go(`/admin/${name}?search=Ravi`);
    expect(requested(path).at(-1)).toMatchObject({ search: "Ravi" });
    expect(page.field(box).props.value).toBe("Ravi");
  });

  it("leave the box to the admin: letters typed while a search starts stay, and are searched next", async () => {
    vi.useFakeTimers();
    try {
      addressBar.open("/admin/orders?search=Asha&page=2");
      const page = await mount(AdminOrdersPage, {});
      const box = "Search orders by number, customer, phone or AWB";
      const type = (value: string) => (page.field(box).props.onChange as (event: unknown) => void)({ target: { value } });
      await during(() => type("Ra"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
        type("Rav");
      });
      await settle();
      expect(page.field(box).props.value).toBe("Rav");
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(requested("/admin/orders").map(({ search, page: n }) => `${search}/${n}`)).toEqual(["Asha/2", "Ra/1", "Rav/1"]);
      expect(addressBar.href).toBe("/admin/orders?search=Rav");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stay without the letters typed just before Back (F7-1)", async () => {
    vi.useFakeTimers();
    try {
      addressBar.open("/admin/orders");
      const page = await mount(AdminOrdersPage, {});
      await page.type("Search orders by number, customer, phone or AWB", "abc");
      addressBar.leaveFor("/admin/products");
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(addressBar.writes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("are not called off by a search that was still waiting: it starts at the press, not after the click", async () => {
    vi.useFakeTimers();
    const pressed: Array<() => void> = [];
    const listen = vi.spyOn(document, "addEventListener").mockImplementation(((type: string, run: () => void) => {
      if (type === "pointerdown") pressed.push(run);
    }) as typeof document.addEventListener);
    try {
      addressBar.open("/admin/orders");
      const page = await mount(AdminOrdersPage, {});
      await page.type("Search orders by number, customer, phone or AWB", "Te");
      await during(() => pressed.at(-1)!());
      expect(addressBar.writes).toEqual(["/admin/orders?search=Te"]);
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(addressBar.writes).toHaveLength(1);
    } finally {
      listen.mockRestore();
      vi.useRealTimers();
    }
  });

  it("lead to every order, not only those of the last week", async () => {
    api.mockImplementation(async (path: string) => {
      if (path.startsWith("/admin/orders")) return answer([{ id: "o1", orderNumber: "ORD-1", customerName: "Asha", total: 100, status: "CONFIRMED", createdAt: "2026-12-01T10:00:00Z" }]);
      if (path.startsWith("/admin/products")) return answer([{ id: "p1", name: "Asha rice", images: [], variants: [], category: { name: "Rice" }, isActive: false }]);
      return answer([]);
    });
    const search = await mount(AdminSearchPanel, { onClose: () => undefined });
    vi.useFakeTimers();
    const box = search.field("Search orders, products, customers, or go to a page…");
    await during(() => (box.props.onChange as (event: unknown) => void)({ target: { value: " Asha " } }));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    vi.useRealTimers();
    await settle();
    expect(links).toContain("/admin/orders?search=Asha&range=all");
    expect(links).toContain("/admin/products?search=Asha&status=all");

    links.length = 0;
    await mount(AdminNotificationsPanel, { onClose: () => undefined });
    expect(links).toContain("/admin/orders?status=CONFIRMED&deliveryEnabled=true&range=all");
  });
});

describe("a filter that is alone in the address", () => {
  it.each<[string, ComponentType<object>, string, string, string]>([
    ["returns", AdminReturnsList, "/admin/return-requests", "status", "REQUESTED"],
    ["inventory", AdminInventoryPageClient, "/admin/inventory", "stock", "out"],
  ])("is applied by a dashboard link and by a link on the open %s page", async (name, List, path, param, value) => {
    addressBar.render(`/admin/${name}?${param}=${value}`);
    await mount(List, {});
    expect(requested(path)).toEqual([expect.objectContaining({ [param]: value })]);
    await go(`/admin/${name}`);
    expect(requested(path).at(-1)).not.toHaveProperty(param);
  });
});

describe("a page that has become empty (P6-3)", () => {
  it.each<[string, ComponentType<never>, string]>([
    ["inventory", AdminInventoryPageClient as ComponentType<never>, "/admin/inventory"],
    ["low stock", AdminLowStockList as ComponentType<never>, "/admin/inventory/low-stock"],
    ["returns", AdminReturnsList as ComponentType<never>, "/admin/return-requests"],
    ["shipments", AdminShipmentsList as ComponentType<never>, "/admin/shipments"],
    ["coupon analytics", AdminCouponAnalyticsPanel as ComponentType<never>, "/admin/coupons/analytics"],
  ])("gives way to the last page with rows (%s)", async (_name, List, path) => {
    let total = 21;
    const row = {
      id: "r1", variantId: "v1", quantity: 1, lowStockThreshold: 5, status: "REQUESTED", createdAt: "2026-12-01T10:00:00Z",
      couponId: "c1", code: "X", usesCount: 1, totalDiscountPaise: 1, orderNumber: "ORD-1", orderId: "o1",
      variant: { name: "500 g", sku: "S1", product: { id: "p1", name: "Rice" } }, provider: "DELHIVERY",
    };
    api.mockImplementation(async (url: string) => {
      const { limit = "20", page = "1" } = Object.fromEntries(new URLSearchParams(url.split("?")[1]));
      if (!url.startsWith(`${path}?`)) return answer([]);
      return answer(Number(page) > 1 && total === 20 ? [] : [row], total, Number(limit) === 1 ? 1 : 20);
    });
    const page = await mount(List, { from: "2026-12-01", to: "2026-12-23" } as never);
    total = 20; // The only row of page 2 goes while the admin is on their way there.
    await page.click("Next page");
    expect(requested(path).map((query) => query.page)).toEqual(["1", "2", "1"]);
  });
});

describe("two date ranges, the first answered last (P6-4)", () => {
  const wide = rangeToISO(allTimeRange().from, allTimeRange().to).fromISO;
  const numbers = (n: number, path: string) => ({
    ...answer(path.startsWith("/admin/coupons/analytics") ? [{ couponId: "c", code: "X", usesCount: n, totalDiscountPaise: n }] : [], n),
    revenuePaise: n * 100, ordersCount: n, averageOrderValuePaise: n * 100, customersCount: n, // dashboard
    granularity: "day", points: [{ bucket: `bucket-${n}`, ordersCount: n, revenuePaise: n * 100 }], // analytics
    averageRating: n > 100 ? 1 : 5, totalApproved: n, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: n }, // reviews
  });

  it.each<[string, ComponentType<object>]>([
    ["dashboard", AdminDashboardPage],
    ["analytics", AdminAnalyticsPageContent],
    ["payments", AdminPaymentsPage],
    ["coupons", AdminCouponsPage],
    ["reviews", AdminReviewsPage],
    ["customers", AdminCustomersPage],
    ["shipments", AdminShipmentsPage],
  ])("leaves the numbers of the second on the %s page", async (_name, Page) => {
    const late: Array<() => void> = [];
    api.mockImplementation((path: string) =>
      new URLSearchParams(path.split("?")[1]).get("from") === wide
        ? new Promise((resolve) => late.push(() => resolve(numbers(999, path))))
        : Promise.resolve(numbers(5, path)),
    );
    const page = await mount(Page, {});
    const pick = async (label: string) => {
      await page.click(page.hasButton(" – ") ? " – " : "All time"); // The button that shows the range.
      await page.click(label);
    };
    if (page.hasButton("All time")) await pick("Today"); // Pages that start with all time.
    await pick("All time");
    expect(late.length).toBeGreaterThan(0);
    await pick("Today");
    const shown = page.text();
    expect(shown).toContain("5");
    while (late.length > 0) await during(() => late.splice(0).forEach((send) => send()));
    expect(page.text()).toBe(shown);
  });
});
