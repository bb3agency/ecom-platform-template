import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getAdminNavItems, getPermittedAdminNavItems } from "@/components/admin/admin-nav-config";
import {
  ADMIN_PERMISSIONS,
  canViewAdminPath,
  canViewAdminRoute,
  hasAdminPermission,
  type AdminRouteKey,
} from "@/lib/permissions";

const ALL_PERMISSIONS: string[] = Object.values(ADMIN_PERMISSIONS);
const admin = (permissions?: string[]) => ({ role: "ADMIN", permissions });
const hrefs = (user: Parameters<typeof getPermittedAdminNavItems>[0]) =>
  getPermittedAdminNavItems(user).map((item) => item.href);

const BACKEND = path.resolve(__dirname, "../../backend/src");
const readBackend = (file: string) => readFileSync(path.join(BACKEND, file), "utf8");

/** Permissions the API asks for on the first route registered with this path. */
function backendGuard(file: string, route: string): string[] {
  const source = readBackend(file);
  const at = source.indexOf(`'/api/v1/admin/${route}'`);
  if (at < 0) throw new Error(`${route} not found in ${file}`);
  const guard = /adminPermissionGuard\(([^)]*)\)/.exec(source.slice(at));
  return [...(guard?.[1] ?? "").matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

/** The API route each admin screen loads first. */
const SCREEN_ROUTES: Record<Exclude<AdminRouteKey, "mutations">, [file: string, route: string]> = {
  dashboard: ["modules/dashboard/dashboard.routes.ts", "dashboard/kpis"],
  analytics: ["modules/analytics/analytics.routes.ts", "analytics/revenue"],
  orders: ["modules/orders/orders.routes.ts", "orders"],
  returns: ["modules/orders/orders.routes.ts", "return-requests"],
  shipments: ["modules/orders/orders.routes.ts", "shipments"],
  payments: ["modules/orders/orders.routes.ts", "payments"],
  products: ["modules/products/products.routes.ts", "products"],
  categories: ["modules/products/products.routes.ts", "categories"],
  inventory: ["modules/inventory/inventory.routes.ts", "inventory"],
  customers: ["modules/users/users.routes.ts", "users"],
  reviews: ["modules/reviews/reviews.routes.ts", "reviews"],
  coupons: ["modules/coupons/coupons.routes.ts", "coupons"],
  gallery: ["modules/gallery/gallery.routes.ts", "gallery"],
  settings: ["modules/settings/settings.routes.ts", "settings/store"],
};

describe("admin permissions match the API", () => {
  it("knows the same permission names", () => {
    const list = /export const ADMIN_PERMISSIONS = \[([^\]]*)\]/.exec(
      readBackend("common/auth/admin-permissions.ts"),
    );
    const names = [...(list?.[1] ?? "").matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect([...ALL_PERMISSIONS].sort()).toEqual(names.sort());
  });

  it.each(Object.entries(SCREEN_ROUTES))("%s opens with exactly what its API route needs", (route, [file, api]) => {
    const needed = backendGuard(file, api);
    expect(needed.length).toBeGreaterThan(0);
    const opensWith = ALL_PERMISSIONS.filter((permission) =>
      canViewAdminRoute(admin([permission]), route as AdminRouteKey),
    );
    expect(opensWith.sort()).toEqual(needed.sort());
  });
});

describe("a merchant admin sees what their permissions allow", () => {
  it("hides controls the admin has no permission for", () => {
    const user = admin(["orders:read"]);
    expect(hasAdminPermission(user, ADMIN_PERMISSIONS.ordersRead)).toBe(true);
    expect(hasAdminPermission(user, ADMIN_PERMISSIONS.ordersRefund)).toBe(false);
    expect(hasAdminPermission(user, ADMIN_PERMISSIONS.productsWrite)).toBe(false);
    expect(hrefs(user)).toEqual(["/admin/orders", "/admin/returns", "/admin/settings/notifications"]);
    expect(canViewAdminPath(user, "/admin/orders/o1")).toBe(true);
    expect(canViewAdminPath(user, "/admin/products")).toBe(false);
  });

  it("shows every screen and control to an admin with every permission", () => {
    const user = admin(ALL_PERMISSIONS);
    expect(getPermittedAdminNavItems(user)).toEqual(getAdminNavItems());
    for (const permission of ALL_PERMISSIONS) expect(hasAdminPermission(user, permission)).toBe(true);
    for (const item of getAdminNavItems()) expect(canViewAdminPath(user, item.href)).toBe(true);
  });

  it("hides nothing while the permissions are not known", () => {
    expect(getPermittedAdminNavItems(admin(undefined))).toEqual(getAdminNavItems());
    expect(hasAdminPermission(admin(undefined), ADMIN_PERMISSIONS.ordersRefund)).toBe(true);
    expect(hasAdminPermission(null, ADMIN_PERMISSIONS.ordersRefund)).toBe(false);
    expect(hasAdminPermission({ role: "CUSTOMER" }, ADMIN_PERMISSIONS.ordersRefund)).toBe(false);
  });

  it("always has an allowed screen to land on", () => {
    for (const permissions of [[], ...ALL_PERMISSIONS.map((permission) => [permission])]) {
      const user = admin(permissions);
      const [landing] = getPermittedAdminNavItems(user);
      expect(canViewAdminPath(user, landing.href)).toBe(true);
    }
  });

  it("keeps the admin's own order alerts reachable, which need no permission", () => {
    expect(hrefs(admin([]))).toEqual(["/admin/settings/notifications"]);
    expect(canViewAdminPath(admin([]), "/admin/settings/notifications")).toBe(true);
    expect(canViewAdminPath(admin([]), "/admin/settings/store")).toBe(false);
  });
});
