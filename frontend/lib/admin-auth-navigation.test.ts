import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  redirectToAdminHome,
  redirectToAdminLogin,
  redirectToAdminLoginIfNeeded,
  safeAdminNextPath,
} from "@/lib/admin-auth-navigation";

describe("admin-auth-navigation", () => {
  const assign = vi.fn();

  beforeEach(() => {
    assign.mockClear();
    vi.stubGlobal("window", {
      location: { assign, pathname: "/admin/orders", search: "?status=CONFIRMED" },
    } as unknown as Window);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("redirects to admin login, remembering the page to come back to", () => {
    redirectToAdminLogin();
    expect(assign).toHaveBeenCalledWith(`/admin/login?next=${encodeURIComponent("/admin/orders?status=CONFIRMED")}`);
  });

  it("omits next when leaving the dashboard itself", () => {
    vi.stubGlobal("window", { location: { assign, pathname: "/admin", search: "" } } as unknown as Window);
    redirectToAdminLogin();
    expect(assign).toHaveBeenCalledWith("/admin/login");
  });

  it("redirects to admin home", () => {
    redirectToAdminHome();
    expect(assign).toHaveBeenCalledWith("/admin");
  });

  it("skips redirect when already on admin login", () => {
    vi.stubGlobal("window", {
      location: { assign, pathname: "/admin/login" },
    } as unknown as Window);
    redirectToAdminLoginIfNeeded();
    expect(assign).not.toHaveBeenCalled();
  });

  it("redirects from protected admin routes", () => {
    redirectToAdminLoginIfNeeded();
    expect(assign).toHaveBeenCalledWith(`/admin/login?next=${encodeURIComponent("/admin/orders?status=CONFIRMED")}`);
  });
});

describe("safeAdminNextPath", () => {
  it("returns to the admin page you were on", () => {
    expect(safeAdminNextPath("/admin/orders/abc-123")).toBe("/admin/orders/abc-123");
    expect(safeAdminNextPath("/admin/orders?status=CONFIRMED&range=all")).toBe("/admin/orders?status=CONFIRMED&range=all");
  });

  it("falls back to the dashboard for empty, auth or non-admin paths", () => {
    expect(safeAdminNextPath(null)).toBe("/admin");
    expect(safeAdminNextPath("/admin/login")).toBe("/admin");
    expect(safeAdminNextPath("/admin/setup?token=x")).toBe("/admin");
    expect(safeAdminNextPath("/account/orders")).toBe("/admin");
    expect(safeAdminNextPath("/administrator")).toBe("/admin");
  });

  it("never allows an open redirect", () => {
    expect(safeAdminNextPath("https://evil.example/admin")).toBe("/admin");
    expect(safeAdminNextPath("//evil.example/admin")).toBe("/admin");
    expect(safeAdminNextPath("/admin\..\evil")).toBe("/admin");
    expect(safeAdminNextPath("/admin/orders\u0000")).toBe("/admin");
  });
});

describe("sign-in after the session ended", () => {
  const assign = vi.fn();
  const search = () => new URL(String(assign.mock.lastCall![0]), "http://localhost").searchParams;

  beforeEach(() => {
    vi.resetModules(); // each case is a page of its own
    assign.mockClear();
    vi.stubGlobal("window", { location: { assign, pathname: "/admin/products/p1", search: "" } } as unknown as Window);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is marked, also when the session restore redirects again", async () => {
    const nav = await import("@/lib/admin-auth-navigation");
    nav.redirectToAdminLogin({ sessionEnded: true });
    nav.redirectToAdminLoginIfNeeded();
    expect(assign).toHaveBeenCalledTimes(2);
    expect(nav.isSessionEndedSignIn(search())).toBe(true);
    expect(search().get("next")).toBe("/admin/products/p1");
  });

  it("is not marked after signing out, whatever fails afterwards", async () => {
    const nav = await import("@/lib/admin-auth-navigation");
    nav.redirectToAdminLogin();
    nav.redirectToAdminLogin({ sessionEnded: true });
    expect(nav.isSessionEndedSignIn(search())).toBe(false);
  });

  it("is not marked when a page is opened without a session", async () => {
    const nav = await import("@/lib/admin-auth-navigation");
    nav.redirectToAdminLoginIfNeeded();
    expect(nav.isSessionEndedSignIn(search())).toBe(false);
  });
});
