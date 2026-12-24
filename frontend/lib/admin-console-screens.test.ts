import { act, createElement, type ComponentType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import AdminDashboardPage from "@/app/(admin)/admin/page";
import AdminReviewsPage from "@/app/(admin)/admin/reviews/page";
import SettingsLayout from "@/app/(admin)/admin/settings/layout";
import NotificationSettingsPage from "@/app/(admin)/admin/settings/notifications/page";
import { AdminAnalyticsPageContent } from "@/components/admin/AdminAnalyticsPanels";
import { AdminCategoriesList } from "@/components/admin/AdminCategoriesList";
import { AdminConsoleShell } from "@/components/admin/AdminConsoleShell";
import { AdminCouponsList } from "@/components/admin/AdminCouponsList";
import { AdminCustomersList } from "@/components/admin/AdminCustomersList";
import { AdminGalleryManager } from "@/components/admin/AdminGalleryManager";
import { AdminInventoryList } from "@/components/admin/AdminInventoryList";
import { AdminOrderFulfillmentPanel } from "@/components/admin/AdminOrderFulfillmentPanel";
import { AdminOrderStatusPanel } from "@/components/admin/AdminOrderStatusPanel";
import { AdminPaymentsList } from "@/components/admin/AdminPaymentsList";
import { AdminReturnsList } from "@/components/admin/AdminReturnsList";
import { AdminReviewsList } from "@/components/admin/AdminReviewsList";
import { AdminSearchPanel } from "@/components/admin/AdminSearchPanel";
import { AdminShipmentsList } from "@/components/admin/AdminShipmentsList";
import { AdminRouteGuard } from "@/components/auth/AdminRouteGuard";
import { ApiError } from "@/lib/api";
import { ADMIN_PERMISSIONS } from "@/lib/permissions";
import { useAuthStore } from "@/stores/auth";
import type { User } from "@/types/user";

const ALL_PERMISSIONS: string[] = Object.values(ADMIN_PERMISSIONS);
const state = vi.hoisted(() => ({
  api: vi.fn(),
  permissions: [] as string[] | undefined,
  path: "/admin",
  setRange: (() => undefined) as (range: { from: string; to: string }) => void,
  redirect: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => state.path,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("next/link", async () => {
  const React = await import("react");
  return { default: ({ children, ...props }: Record<string, unknown>) => React.createElement("a", props, children as never) };
});
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/hooks/use-authenticated-api", () => ({
  useAuthenticatedApi: () => state.api,
  useFileDownloader: () => ({ fetch: vi.fn() }),
}));
vi.mock("@/hooks/use-admin-data-refresh-effect", () => ({ useAdminDataRefreshEffect: () => undefined }));
vi.mock("@/contexts/admin-auth-context", () => ({
  AdminAuthProvider: ({ children }: { children: React.ReactNode }) => children,
  useAdminAuth: () => ({ status: "ready", accessToken: null, adminUser: { role: "ADMIN", permissions: state.permissions } }),
}));
vi.mock("@/contexts/admin-delivery-context", () => ({
  AdminDeliveryProvider: ({ children }: { children: React.ReactNode }) => children,
  useAdminDelivery: () => ({ showShipments: true, deliveryEnabled: true }),
}));
const registerExportHandler = vi.hoisted(() => () => () => undefined);
vi.mock("@/contexts/admin-shell-context", () => ({
  AdminShellProvider: ({ children }: { children: React.ReactNode }) => children,
  useAdminShell: () => ({ registerExportHandler }),
}));
vi.mock("@/lib/admin-auth-navigation", () => ({ redirectToAdminHome: state.redirect }));
vi.mock("@/components/admin/AdminPageHeader", () => ({
  AdminPageHeader: ({ onRangeChange }: { onRangeChange: typeof state.setRange }) => {
    state.setRange = onRangeChange;
    return null;
  },
}));
vi.mock("@/components/admin/AdminDashboardPanels", () => {
  const names = ["ActionQueue", "DashboardKpis", "SalesChart", "TopProducts", "SalesByCategory", "RecentOrders", "LowStock"];
  return Object.fromEntries(names.map((name) => [`Admin${name}Panel`, () => `[${name}]`]));
});
vi.mock("@/components/admin/NotificationsChannelPanel", () => ({ NotificationsChannelPanel: () => "[Store channels]" }));
vi.mock("@/components/admin/AdminMyOrderAlertsPanel", () => ({ AdminMyOrderAlertsPanel: () => "[My order alerts]" }));

const { HTMLElement: PageElement } = window as unknown as { HTMLElement: unknown };
Object.assign(globalThis, { HTMLElement: PageElement, Element: PageElement });
Object.assign(window, { setInterval, clearInterval, scrollTo: () => undefined, Element: PageElement });
Object.assign(document, { querySelector: () => null });

type PageNode = {
  nodeName: string;
  textContent: string;
  props: Record<string, unknown>;
  all: () => PageNode[];
};

async function open<P extends object>(component: ComponentType<P>, props: P) {
  let root: PageNode | null = null;
  const page = await mount(
    () =>
      createElement(
        "div",
        { ref: (node: unknown) => { if (node) root = node as PageNode; } },
        createElement(component, props),
      ),
    {},
  );
  const all = (name: string) => (root?.all() ?? []).filter((node) => node.nodeName === name);
  return {
    ...page,
    all,
    links: () => all("A").map((node) => String(node.props.href)),
    checkboxes: () => all("INPUT").filter((node) => node.props.type === "checkbox"),
  };
}

const list = (items: unknown[] = []) => ({ items, meta: { page: 1, limit: 20, total: items.length, totalPages: 1 } });
const requested = () => state.api.mock.calls.map(([path]) => String(path));
const range = { from: "2026-12-01", to: "2026-12-07" };

beforeEach(() => {
  state.api.mockReset().mockResolvedValue(list());
  state.redirect.mockReset();
  state.permissions = ALL_PERMISSIONS;
  state.path = "/admin";
});

describe("screens follow the admin's permissions", () => {
  it("dashboard shows only the panels whose data the admin may read", async () => {
    const full = await open(AdminDashboardPage, {});
    for (const name of ["ActionQueue", "DashboardKpis", "SalesChart", "TopProducts", "SalesByCategory", "RecentOrders", "LowStock"]) {
      expect(full.text()).toContain(`[${name}]`);
    }
    state.permissions = ["dashboard:read"];
    expect((await open(AdminDashboardPage, {})).text()).toBe("[ActionQueue][DashboardKpis][SalesChart][TopProducts]");
  });

  it("analytics leaves out the dashboard panels without dashboard:read", async () => {
    expect((await open(AdminAnalyticsPageContent, {})).text()).toContain("[DashboardKpis]");
    state.permissions = ["analytics:read"];
    const text = (await open(AdminAnalyticsPageContent, {})).text();
    expect(text).toContain("Revenue analytics");
    for (const name of ["DashboardKpis", "SalesChart", "TopProducts"]) expect(text).not.toContain(name);
  });

  it("settings lists only what the admin may open, and their own alerts always", async () => {
    state.path = "/admin/settings/notifications";
    const full = await open(SettingsLayout, { children: null });
    expect(full.links()).toContain("/admin/settings/store");
    expect((await open(NotificationSettingsPage, {})).text()).toBe("[My order alerts][Store channels]");

    state.permissions = [];
    const own = await open(SettingsLayout, { children: null });
    expect(own.links().filter((href) => href.startsWith("/admin/settings/"))).toEqual([
      "/admin/settings/notifications",
      "/admin/settings/notifications",
    ]);
    expect((await open(NotificationSettingsPage, {})).text()).toBe("[My order alerts]");
  });

  it("a screen the admin may not open leads to the first one they may", async () => {
    state.permissions = ["products:read"];
    expect((await open(AdminRouteGuard, { children: "Dashboard" })).text()).not.toContain("Dashboard");
    expect(state.redirect).toHaveBeenCalledWith("/admin/products");

    state.redirect.mockReset();
    state.path = "/admin/products";
    expect((await open(AdminRouteGuard, { children: "Products" })).text()).toBe("Products");
    expect(state.redirect).not.toHaveBeenCalled();
  });
});

describe("console frame", () => {
  it("asks for orders and shows their bell only with orders:read", async () => {
    const full = await open(AdminConsoleShell, { children: null });
    expect(requested().some((path) => path.startsWith("/admin/orders"))).toBe(true);
    expect(full.all("BUTTON").some((node) => node.props["aria-label"] === "Notifications")).toBe(true);
    await full.unmount();

    state.api.mockClear();
    state.permissions = ["products:read"];
    const limited = await open(AdminConsoleShell, { children: null });
    expect(requested()).toEqual([]);
    expect(limited.all("BUTTON").some((node) => node.props["aria-label"] === "Notifications")).toBe(false);
    expect(limited.links()).toContain("/admin/products");
    expect(limited.links()).not.toContain("/admin/orders");
    await limited.unmount();
  });
});

describe("Cancel order button", () => {
  const show = async (permissions: string[]) => {
    useAuthStore.setState({ user: { id: "a1", role: "ADMIN", permissions } as User });
    state.api.mockResolvedValue({ id: "o1", orderNumber: "ORD-1", status: "CONFIRMED", paymentMode: "COD", items: [], total: 100, shippingAddress: {} });
    return open(AdminOrderFulfillmentPanel, { initialOrderId: "o1", hideOrderPicker: true });
  };

  it("needs orders:refund, as its API route does", async () => {
    const without = await show(["orders:read", "orders:write"]);
    expect(without.text()).toContain("More actions");
    expect(without.hasButton("Cancel order")).toBe(false);
    expect((await show(["orders:read", "orders:refund"])).hasButton("Cancel order")).toBe(true);
  });
});

describe("console search", () => {
  const search = async (text: string) => {
    vi.useFakeTimers();
    try {
      const page = await open(AdminSearchPanel, { onClose: vi.fn() });
      const [input] = page.all("INPUT");
      await act(async () => (input.props.onChange as (event: unknown) => void)({ target: { value: text } }));
      await act(async () => vi.advanceTimersByTime(400));
      await settle();
      return page;
    } finally {
      vi.useRealTimers();
    }
  };

  it("sends Create Coupon to the coupons screen, where the form is", async () => {
    const page = await search("create coupon");
    expect(page.text()).toContain("Create Coupon");
    expect(page.links()).toContain("/admin/coupons");
    expect(page.links()).not.toContain("/admin/coupons/new");
  });

  it("offers and searches only what the admin may use", async () => {
    await search("asha");
    expect(requested()).toHaveLength(3);

    state.api.mockClear();
    state.permissions = ["orders:read", "products:read"];
    const page = await search("add");
    expect(requested().map((path) => path.split("?")[0])).toEqual(["/admin/orders", "/admin/products"]);
    expect(page.links()).not.toContain("/admin/products/new");
    expect((await search("customers")).links()).not.toContain("/admin/customers");
    expect((await search("products")).links()).toContain("/admin/products");
  });

  it("does not say there are no results when the search itself failed (E6-12)", async () => {
    const orders = { id: "o1", orderNumber: "ORD-77", customerName: "Asha", total: 100, status: "CONFIRMED" };
    state.api.mockRejectedValue(new Error("503"));
    const down = await search("ORD-77");
    expect(down.text()).toContain("Search is not available right now. Please try again.");
    expect(down.text()).not.toContain("No results");

    state.api.mockImplementation(async (path: string) => {
      if (path.startsWith("/admin/users")) throw new Error("503");
      return list(path.startsWith("/admin/orders") ? [orders] : []);
    });
    const partly = await search("ORD-77");
    expect(partly.links()).toContain("/admin/orders/o1");
    expect(partly.text()).toContain("Some results could not be loaded. Please try again.");

    state.api.mockResolvedValue(list());
    expect((await search("ORD-77")).text()).toContain("No results");
  });
});

describe("lists without controls that do nothing", () => {
  const person = { id: "u1", firstName: "Asha", lastName: "Rao", email: "asha@example.com", createdAt: "2026-12-02T00:00:00.000Z", totalOrders: 1, totalSpent: 100 };

  it("coupons have no select boxes", async () => {
    const coupon = { id: "c1", code: "SAVE", type: "PERCENTAGE_OFF", value: 10, isActive: true, status: "ACTIVE", usedCount: 0, validFrom: person.createdAt, createdAt: person.createdAt };
    state.api.mockResolvedValue(list([coupon]));
    const page = await open(AdminCouponsList, {});
    expect(page.text()).toContain("SAVE");
    expect(page.checkboxes().length).toBe(0);
  });

  it("reviews have no select boxes", async () => {
    state.api.mockResolvedValue(list([{ id: "r1", rating: 5, body: "Lovely", approved: true, productId: "product-1", author: person, createdAt: person.createdAt }]));
    const page = await open(AdminReviewsList, range);
    expect(page.text()).toContain("Lovely");
    expect(page.checkboxes().length).toBe(0);
  });

  it("customers have no select boxes, and one count of those who joined in the range", async () => {
    state.api.mockResolvedValue(list([person]));
    const page = await open(AdminCustomersList, range);
    expect(page.text()).toContain("asha@example.com");
    expect(page.checkboxes().length).toBe(0);
    expect(page.text()).toContain("New Customers");
    expect(page.text()).not.toContain("Total Customers");
    expect(page.text()).not.toContain("Repeat Customers");
  });

  it("names the published-reviews count for what it counts", async () => {
    const page = await open(AdminReviewsPage, {});
    expect(page.text()).toContain("Published Reviews");
    expect(page.text()).not.toContain("Positive Reviews");
  });
});

describe("analytics errors", () => {
  it("disappear once another date range loads", async () => {
    state.api.mockRejectedValue(new Error("offline"));
    const page = await open(AdminAnalyticsPageContent, {});
    const failed = page.text();
    state.api.mockResolvedValue({ points: [], steps: [], items: [], providers: [], channels: [], granularity: "day", totalShipments: 0 });
    await act(async () => state.setRange(range));
    await settle();
    const text = page.text();
    expect(failed).not.toContain("No funnel data yet");
    for (const empty of ["No funnel data yet", "No category data", "No shipments in this period", "No notification stats"]) {
      expect(text).toContain(empty);
    }
  });
});

describe("gallery upload the storage refuses (K6-2)", () => {
  it("names the reason", async () => {
    const refused = "Cloudflare R2 upload failed (InvalidAccessKeyId 403): bad key.";
    state.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (init?.method === "POST") throw new ApiError("INTERNAL_ERROR", refused, 422);
      return path.includes("settings") ? { galleryEnabled: true } : { items: [] };
    });
    const page = await open(AdminGalleryManager, {});
    const picker = page.all("INPUT").find((node) => node.props.type === "file")!;
    await act(async () => (picker.props.onChange as (event: unknown) => void)({ target: { files: [new File(["x"], "a.png")] } }));
    await settle();
    expect(page.text()).toContain(refused);
  });
});

describe("gallery photo date", () => {
  it("is saved when the field is left, not while the year is typed", async () => {
    const image = { id: "g1", imageUrl: "/a.jpg", altText: "Shop", caption: null, isActive: true, capturedAt: null, sortOrder: 0 };
    state.api.mockImplementation(async (path: string, init?: { method?: string }) =>
      init?.method === "PATCH" ? image : path.includes("settings") ? { galleryEnabled: true } : { items: [image] },
    );
    const page = await open(AdminGalleryManager, {});
    const saved = () => state.api.mock.calls.filter(([, init]) => init?.method === "PATCH");
    const date = () => page.all("INPUT").find((node) => node.props.type === "date")!;
    const send = async (event: "onChange" | "onBlur", value: string, badInput = false) => {
      const handler = date().props[event] as ((event: unknown) => void) | undefined;
      await act(async () => handler?.({ target: { value, validity: { badInput } } }));
      await settle();
    };

    for (const value of ["0002-05-14", "0020-05-14", "0202-05-14", "2026-05-14"]) await send("onChange", value);
    expect(saved()).toEqual([]);
    await send("onBlur", "", true);
    expect(saved()).toEqual([]);
    await send("onBlur", "2026-05-14");
    expect(saved()).toHaveLength(1);
    expect(saved()[0][0]).toBe("/admin/gallery/g1");
    expect(JSON.parse(String(saved()[0][1].body)).capturedAt).toBe(new Date("2026-05-14T12:00:00").toISOString());
  });
});

describe("gallery boxes while one of them saves (JADM-15)", () => {
  const image = { id: "g1", imageUrl: "/a.jpg", altText: "Shop", caption: "Old", isActive: true, capturedAt: null, sortOrder: 0 };

  it("stay open for typing, and two saves of one picture both stay in the list", async () => {
    const answers: (() => void)[] = [];
    state.api.mockImplementation((path: string, init?: { method?: string; body?: string }) =>
      init?.method === "PATCH"
        ? // Each answer is the picture as that request alone left it.
          new Promise((resolve) => answers.push(() => resolve({ ...image, ...(JSON.parse(init.body!) as object) })))
        : Promise.resolve(path.includes("settings") ? { galleryEnabled: true } : { items: [image] }),
    );
    const page = await open(AdminGalleryManager, {});
    const saved = () => state.api.mock.calls.filter(([, init]) => init?.method === "PATCH").map(([, init]) => JSON.parse(init.body));
    const leave = async (label: string, value: string) => {
      const box = page.field(label);
      expect(box.props.disabled).toBe(false);
      await act(async () => (box.props.onBlur as (event: unknown) => void)({ target: { value } }));
      await settle();
    };

    await leave("Caption", "New caption");
    await leave("Alt text", "New alt");
    expect(saved()).toEqual([{ caption: "New caption" }, { altText: "New alt" }]);

    await act(async () => answers.forEach((answer) => answer()));
    await settle();
    expect(page.field("Caption").props.defaultValue).toBe("New caption");
    expect(page.field("Alt text").props.defaultValue).toBe("New alt");
  });
});

describe("empty and failed lists", () => {
  it.each([
    ["reviews", AdminReviewsList, "?approved=true", "No reviews match", "awaiting moderation"],
    ["reviews to moderate", AdminReviewsList, "?approved=false", "No reviews awaiting moderation", "No reviews match"],
    ["reviews without a filter", AdminReviewsList, "", "No reviews in this period", "awaiting moderation"],
    ["inactive categories", AdminCategoriesList, "?status=inactive", "No categories match", "Create your first category"],
  ])("says what was looked for (%s)", async (_name, component, search, says, not) => {
    window.location.search = search;
    try {
      const page = await open(component as ComponentType<object>, range);
      expect(page.text()).toContain(says);
      expect(page.text()).not.toContain(not);
    } finally {
      window.location.search = "";
    }
  });

  it("says what was looked for (categories by name)", async () => {
    const page = await open(AdminCategoriesList, {});
    expect(page.text()).toContain("Create your first category");
    await page.type("Search categories…", "zzz");
    await act(async () => (page.all("FORM")[0]!.props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined }));
    await settle();
    expect(page.text()).toContain("No categories match");
  });

  it.each([
    ["categories", AdminCategoriesList, "No categories"],
    ["inventory", AdminInventoryList, "No inventory rows"],
    ["gallery", AdminGalleryManager, "No media uploaded"],
    ["returns", AdminReturnsList, "No return requests"],
    ["customers", AdminCustomersList, "No customers"],
    ["payments", AdminPaymentsList, "No payments"],
    ["shipments", AdminShipmentsList, "No shipments"],
  ])("offers another try instead of calling the list empty (%s)", async (_name, component, emptyText) => {
    state.api.mockRejectedValue(new TypeError("Failed to fetch"));
    const page = await open(component as ComponentType<object>, range);
    expect(page.text()).toContain("We could not reach the server");
    expect(page.text()).not.toContain(emptyText);
    state.api.mockResolvedValue(list());
    await page.click("Try again");
    expect(page.hasButton("Try again")).toBe(false);
  });

  it("does not offer to load again when an upload to an empty gallery failed", async () => {
    state.api.mockImplementation(async (_path: string, init?: { method?: string }) => {
      if (init?.method === "POST") throw new TypeError("Failed to fetch");
      return list();
    });
    const page = await open(AdminGalleryManager, {});
    const input = page.all("INPUT").find((node) => node.props.type === "file")!;
    await act(async () => (input.props.onChange as (event: unknown) => void)({ target: { files: [new File(["x"], "x.png")] } }));
    await settle();
    expect(page.text()).toContain("We could not reach the server");
    expect(page.hasButton("Try again")).toBe(false);
    expect(page.text()).toContain("No media uploaded");
  });
});

describe("a long word without spaces (B5-4)", () => {
  it("can break in a review, so the buttons of every row stay in view", async () => {
    const body = "x".repeat(300);
    state.api.mockResolvedValue(list([{ id: "r1", rating: 5, body, approved: false, productId: "p1", author: { firstName: "Asha", lastName: "Rao" }, createdAt: "2026-12-02T00:00:00.000Z" }]));
    const page = await open(AdminReviewsList, range);
    const texts = () => page.all("P").filter((node) => node.textContent === body).map((node) => String(node.props.className));
    expect(texts()).toHaveLength(2);
    expect(texts().every((className) => className.includes("wrap-anywhere"))).toBe(true);
  });
});

describe("a long review (JADM-13)", () => {
  it("can be read in full before it is approved", async () => {
    const review = {
      id: "r1", rating: 1, body: `First line\n${"word ".repeat(300)}the end`, approved: false,
      productId: "product-1", author: { firstName: "Asha", lastName: "Rao" }, createdAt: "2026-12-02T00:00:00.000Z",
    };
    state.api.mockResolvedValue(list([review]));
    const page = await open(AdminReviewsList, range);
    const clamped = () => page.all("P").some((node) => node.textContent === review.body && /line-clamp/.test(String(node.props.className)));
    expect(clamped()).toBe(true);
    expect(page.button("Read full review").props["aria-expanded"]).toBe(false);

    await page.click("Read full review");
    expect(clamped()).toBe(false);
    expect(page.text()).toContain("the end");
    expect(page.button("Show less").props["aria-expanded"]).toBe(true);

    await page.click("Show less");
    expect(clamped()).toBe(true);
  });
});

const order = (fields: object) =>
  ({ id: "o1", orderNumber: "ORD-1", status: "CONFIRMED", paymentMode: "COD", items: [], total: 100, createdAt: "2026-12-02T00:00:00.000Z", ...fields }) as never;

describe("order moves and the promise of a message (JSHP-9)", () => {
  const PROMISE = "The customer will be notified.";

  it.each([
    ["processing", { isLocalDelivery: true }, "Mark as processing", false],
    ["payment failed", { status: "PENDING_PAYMENT", paymentMode: "PREPAID" }, "Mark payment failed", false],
    ["out for delivery", { isLocalDelivery: true, status: "PROCESSING" }, "Mark out for delivery", true],
    ["delivered", { isLocalDelivery: true, status: "OUT_FOR_DELIVERY" }, "Mark as delivered", true],
  ])("%s", async (_name, fields, button, promised) => {
    state.api.mockResolvedValue({ timeline: [] });
    const page = await open(AdminOrderStatusPanel, { order: order(fields) });
    await page.click(button);
    expect(page.hasButton("Confirm")).toBe(true);
    expect(page.text().includes(PROMISE)).toBe(promised);
  });
});

describe("order progress offers what fits the order (JADM-21)", () => {
  const show = (fields: object) => {
    state.api.mockResolvedValue({ timeline: [] });
    return open(AdminOrderStatusPanel, { order: order(fields) });
  };

  it.each([
    ["nothing was paid", { paymentMode: "COD", payment: { status: "CREATED" } }, false],
    ["there is no payment", { paymentMode: "COD", payment: null }, false],
    ["the payment came in", { paymentMode: "PREPAID", payment: { status: "CAPTURED" } }, true],
    ["part of it went back", { paymentMode: "COD", payment: { status: "PARTIALLY_REFUNDED" } }, true],
  ])("Mark as refunded when %s", async (_name, fields, offered) => {
    const page = await show({ status: "CONFIRMED", ...fields });
    expect(page.hasButton("Mark as refunded")).toBe(offered);
  });

  it("points a parcel on its way, but not a delivered one, to Check courier", async () => {
    const shipment = { id: "s1", awb: "A1", provider: "DELHIVERY", status: "IN_TRANSIT" };
    expect((await show({ status: "SHIPPED", shipment })).text()).toContain("Use “Check courier”");
    expect((await show({ status: "DELIVERED", shipment })).text()).not.toContain("Check courier");
  });
});
