import { parseAccessTokenClaims } from "@/lib/jwt-utils";
import type { User } from "@/types/user";

/** Merchant admin permission tokens — must match backend admin-permissions.ts */
export const ADMIN_PERMISSIONS = {
  ordersRead: "orders:read",
  ordersWrite: "orders:write",
  ordersExport: "orders:export",
  ordersRefund: "orders:refund",
  ordersNotify: "orders:notify",
  productsRead: "products:read",
  productsWrite: "products:write",
  categoriesRead: "categories:read",
  categoriesWrite: "categories:write",
  inventoryRead: "inventory:read",
  inventoryWrite: "inventory:write",
  usersRead: "users:read",
  usersWrite: "users:write",
  settingsRead: "settings:read",
  settingsWrite: "settings:write",
  shipmentsRead: "shipments:read",
  paymentsRead: "payments:read",
  reviewsRead: "reviews:read",
  reviewsModerate: "reviews:moderate",
  couponsRead: "coupons:read",
  couponsWrite: "coupons:write",
  dashboardRead: "dashboard:read",
  analyticsRead: "analytics:read",
  analyticsExport: "analytics:export",
  analyticsReplay: "analytics:replay",
} as const;

export function isAdminUser(user: {
  role?: string;
  permissions?: string[];
} | null): boolean {
  if (!user) return false;
  if (user.role === "ADMIN") return true;
  const perms = user.permissions ?? [];
  return perms.some(
    (p) =>
      p.startsWith("orders:") ||
      p.startsWith("products:") ||
      p.startsWith("categories:") ||
      p.startsWith("inventory:") ||
      p.startsWith("users:") ||
      p.startsWith("settings:") ||
      p.startsWith("shipments:") ||
      p.startsWith("payments:") ||
      p.startsWith("reviews:") ||
      p.startsWith("coupons:") ||
      p.startsWith("analytics:"),
  );
}

export function canAccessAdmin(user: {
  role?: string;
  permissions?: string[];
} | null): boolean {
  return isAdminUser(user);
}

type PermissionHolder = { role?: string; permissions?: string[] } | null;

/**
 * Whether to offer a control. The API checks every request again.
 * An admin whose permissions are not known yet (no list at all) is offered everything, so a slow
 * or older session never hides the console; an empty list means no permissions.
 */
export function hasAdminPermission(user: PermissionHolder, permission: string): boolean {
  if (!user) return false;
  if (!user.permissions) return user.role === "ADMIN";
  return user.permissions.includes("*") || user.permissions.includes(permission);
}

/**
 * The user with the permissions of this access token, which is where the API reads them from.
 * GET /users/me does not return them. Returns the same object when nothing changes.
 */
export function withTokenPermissions(user: User, accessToken: string): User {
  const permissions = parseAccessTokenClaims(accessToken)?.permissions;
  if (!Array.isArray(permissions)) return user;
  const current = user.permissions;
  if (current?.length === permissions.length && permissions.every((p) => current.includes(p))) {
    return user;
  }
  return { ...user, permissions };
}

export type AdminRouteKey =
  | "dashboard"
  | "analytics"
  | "orders"
  | "products"
  | "categories"
  | "inventory"
  | "customers"
  | "returns"
  | "shipments"
  | "payments"
  | "reviews"
  | "coupons"
  | "mutations"
  | "gallery"
  | "settings";

/** What the API needs for the first request of each screen. Any one of them opens it. */
const ROUTE_PERMISSIONS: Record<AdminRouteKey, readonly string[]> = {
  dashboard: [ADMIN_PERMISSIONS.dashboardRead],
  analytics: [ADMIN_PERMISSIONS.analyticsRead],
  orders: [ADMIN_PERMISSIONS.ordersRead],
  returns: [ADMIN_PERMISSIONS.ordersRead],
  mutations: [ADMIN_PERMISSIONS.ordersWrite],
  shipments: [ADMIN_PERMISSIONS.shipmentsRead],
  payments: [ADMIN_PERMISSIONS.paymentsRead],
  products: [ADMIN_PERMISSIONS.productsRead],
  categories: [ADMIN_PERMISSIONS.categoriesRead, ADMIN_PERMISSIONS.productsRead],
  inventory: [ADMIN_PERMISSIONS.inventoryRead],
  customers: [ADMIN_PERMISSIONS.usersRead],
  reviews: [ADMIN_PERMISSIONS.reviewsRead],
  coupons: [ADMIN_PERMISSIONS.couponsRead],
  gallery: [ADMIN_PERMISSIONS.settingsRead],
  settings: [ADMIN_PERMISSIONS.settingsRead],
};

export function canViewAdminRoute(user: PermissionHolder, route: AdminRouteKey): boolean {
  return ROUTE_PERMISSIONS[route].some((permission) => hasAdminPermission(user, permission));
}

/** Holds the signed-in admin's own order alerts, which every admin may change. */
export const ADMIN_ORDER_ALERTS_PATH = "/admin/settings/notifications";

export function resolveAdminRouteFromPathname(pathname: string): AdminRouteKey | null {
  if (pathname === "/admin" || pathname === "/admin/") {
    return "dashboard";
  }
  if (pathname.startsWith("/admin/orders")) {
    return "orders";
  }
  if (pathname.startsWith("/admin/shipments")) {
    return "shipments";
  }
  if (pathname.startsWith("/admin/payments")) {
    return "payments";
  }
  if (pathname.startsWith("/admin/catalog-write") || pathname.startsWith("/admin/products")) {
    return "products";
  }
  if (pathname.startsWith("/admin/categories")) {
    return "categories";
  }
  if (pathname.startsWith("/admin/inventory")) {
    return "inventory";
  }
  if (pathname.startsWith("/admin/customers")) {
    return "customers";
  }
  if (pathname.startsWith("/admin/returns")) {
    return "returns";
  }
  if (pathname.startsWith("/admin/reviews")) {
    return "reviews";
  }
  if (pathname.startsWith("/admin/coupons")) {
    return "coupons";
  }
  if (pathname.startsWith("/admin/mutations")) {
    return "mutations";
  }
  if (pathname.startsWith("/admin/gallery")) {
    return "gallery";
  }
  if (pathname.startsWith("/admin/analytics")) {
    return "analytics";
  }
  if (pathname.startsWith("/admin/settings")) {
    return "settings";
  }
  return null;
}

export function canViewAdminPath(user: PermissionHolder, pathname: string): boolean {
  const route = resolveAdminRouteFromPathname(pathname);
  if (!route || pathname.startsWith(ADMIN_ORDER_ALERTS_PATH)) {
    return canAccessAdmin(user);
  }
  return canViewAdminRoute(user, route);
}
