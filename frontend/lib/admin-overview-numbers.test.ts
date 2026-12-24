import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import AdminCouponsPage from "@/app/(admin)/admin/coupons/page";
import AdminPaymentsPage from "@/app/(admin)/admin/payments/page";
import { AdminNotificationsPanel } from "@/components/admin/AdminNotificationsPanel";
import { AdminShipmentsList } from "@/components/admin/AdminShipmentsList";
import { ADMIN_PERMISSIONS } from "@/lib/permissions";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/admin",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", async () => {
  const { createElement } = await import("react");
  return { default: ({ children }: { children: React.ReactNode }) => createElement("a", null, children) };
});
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/hooks/use-authenticated-api", () => ({
  useAuthenticatedApi: () => api,
  useFileDownloader: () => ({ fetch: vi.fn() }),
}));
vi.mock("@/hooks/use-admin-data-refresh-effect", () => ({ useAdminDataRefreshEffect: () => undefined }));
vi.mock("@/contexts/admin-auth-context", () => {
  const adminUser = { role: "ADMIN", permissions: [] as string[] };
  return { useAdminAuth: () => ({ status: "ready", adminUser }), adminUser };
});
vi.mock("@/contexts/admin-delivery-context", () => ({
  useAdminDelivery: () => ({ showShipments: true, deliveryEnabled: true }),
}));
vi.mock("@/contexts/admin-shell-context", () => {
  const shell = { registerExportHandler: () => () => undefined, triggerExport: () => undefined };
  return { useAdminShell: () => shell };
});

const { HTMLElement: PageElement } = window as unknown as { HTMLElement: unknown };
Object.assign(globalThis, { Element: PageElement });
Object.assign(window, { setInterval, clearInterval, Element: PageElement });

const list = (items: object[], total = items.length) => ({
  items,
  meta: { page: 1, limit: 20, total, totalPages: 1 },
});

beforeEach(async () => {
  const { adminUser } = (await import("@/contexts/admin-auth-context")) as unknown as {
    adminUser: { permissions: string[] };
  };
  adminUser.permissions = Object.values(ADMIN_PERMISSIONS);
  api.mockReset().mockResolvedValue(list([]));
});

/** The class names of the card figure that reads exactly this. */
function classOf(page: Awaited<ReturnType<typeof mount>>, text: string): string {
  let top = page.button("Export CSV").parentNode!;
  while (top.parentNode) top = top.parentNode;
  const node = top.all().find((child) => child.textContent === text && String(child.props.className).includes("font-heading"));
  if (!node) throw new Error(`Not on the page: ${text}`);
  return String(node.props.className);
}

describe("overview cards (JADM-22)", () => {
  it("shows the whole amount on the payments page", async () => {
    api.mockImplementation(async (url: string) =>
      url.startsWith("/admin/payments?") && url.includes("status=CAPTURED")
        ? list([{ id: "p", amount: 4907300, status: "CAPTURED", refundedAmountPaise: 0, createdAt: "2026-12-02T00:00:00.000Z" }])
        : list([]),
    );
    const page = await mount(AdminPaymentsPage, {});
    expect(classOf(page, "₹49,073.00")).not.toContain("truncate");
  });

  it("shows the whole amount on the coupons page", async () => {
    api.mockImplementation(async (url: string) =>
      url.startsWith("/admin/coupons/analytics")
        ? list([{ id: "c", code: "A", usesCount: 3, totalDiscountPaise: 204500 }])
        : list([]),
    );
    const page = await mount(AdminCouponsPage, {});
    expect(classOf(page, "₹2,045")).not.toContain("truncate");
  });

  it("shows no comparison text without a number on the shipments cards", async () => {
    const page = await mount(AdminShipmentsList, { from: "2026-12-01", to: "2026-12-07" });
    expect(page.text()).toContain("Total Deliveries");
    expect(page.text()).not.toContain("vs prev");
  });
});

describe("bell panel", () => {
  const orders = Array.from({ length: 8 }, (_, i) => ({
    id: `o${i}`,
    orderNumber: `ORD-${i}`,
    status: "CONFIRMED",
    customerName: "Asha",
    total: 100,
    createdAt: "2026-12-02T00:00:00.000Z",
  }));

  it.each([
    [49, "49"],
    [250, "99+"],
  ])("counts all %i orders like the bell, not the 8 it lists", async (total, shown) => {
    api.mockImplementation(async (url: string) => (url.includes("status=CONFIRMED") ? list(orders, total) : list([])));
    const page = await mount(AdminNotificationsPanel, { onClose: () => undefined });
    expect(page.button("Pending Orders").textContent).toBe(`Pending Orders${shown}`);
  });
});
