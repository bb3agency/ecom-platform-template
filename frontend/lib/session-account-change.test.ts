import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount as mountPage, settle } from "./test/mini-dom";
import "./test/browser-storage";
import { ApiError, type ApiClientOptions } from "@/lib/api";
import type { User } from "@/types/user";

const mocks = vi.hoisted(() => ({
  refreshAccessToken: vi.fn(),
  getCurrentUser: vi.fn(),
  mergeCart: vi.fn(async () => undefined),
  apiClient: vi.fn(),
  assign: vi.fn(),
  replace: vi.fn(),
}));
vi.mock("@/lib/auth-api", () => ({ refreshAccessToken: mocks.refreshAccessToken }));
vi.mock("@/lib/users-api", () => ({ getCurrentUser: mocks.getCurrentUser }));
vi.mock("@/lib/post-auth-cart-merge", () => ({ mergeGuestCartAfterAuth: mocks.mergeCart }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiClient: mocks.apiClient,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.replace }),
  usePathname: () => "/dashboard",
}));

import { AccountGuard } from "@/components/auth/AccountGuard";
import { useAdminSessionRestore } from "@/hooks/use-admin-session-restore";
import { resetAuthSessionRestoreState } from "@/hooks/use-auth-session-restore";
import { createFileDownloader } from "@/lib/authenticated-download";
import { storefrontApiClient } from "@/lib/storefront-api-client";
import { useAuthStore } from "@/stores/auth";

const LIFETIME_S = 900;
/** A token as the server signs it: with the server's clock, whatever this device thinks. */
function token(sub: string, role = "CUSTOMER", serverNowMs = Date.now(), jti = ""): string {
  const iat = Math.floor(serverNowMs / 1000);
  const claims = { sub, role, iat, exp: iat + LIFETIME_S, jti };
  return `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
}
const profile = (id: string, firstName: string, role = "CUSTOMER"): User => ({
  id,
  email: `${id}@example.com`,
  phone: null,
  firstName,
  lastName: null,
  isVerified: true,
  role,
});
const state = () => useAuthStore.getState();
const refreshed = () => mocks.refreshAccessToken.mock.calls.length;

const open: Array<() => Promise<void>> = [];
async function mount(page: Parameters<typeof mountPage>[0]) {
  const mounted = await mountPage(page, {});
  open.push(mounted.unmount);
  return mounted;
}
afterEach(async () => {
  for (const unmount of open.splice(0)) await unmount();
  vi.restoreAllMocks();
});

const rendered = vi.fn();
const Name = () => {
  rendered();
  return createElement("p", null, `Hello ${useAuthStore((s) => s.user?.firstName) ?? "?"}`);
};
const Account = () => createElement(AccountGuard, null as never, createElement(Name) as ReactNode);
const Admin = () => {
  rendered();
  return createElement("p", null, `admin ${useAdminSessionRestore().status}`);
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.mergeCart.mockResolvedValue(undefined);
  Object.assign(window.location, { pathname: "/admin/orders", assign: mocks.assign });
  resetAuthSessionRestoreState();
  useAuthStore.setState({ accessToken: null, user: null, permissions: [], storefrontSessionStatus: "checking" });
});

describe("a device whose clock is wrong", () => {
  const clockAhead = (ms: number) => {
    const real = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => real() + ms);
  };

  it.each([
    ["admin", Admin, "admin ready", "ADMIN"],
    ["customer", Account, "Hello Asha", "CUSTOMER"],
  ])("signs the %s in once with a clock 20 minutes ahead", async (_name, page, expected, role) => {
    const serverNow = Date.now();
    clockAhead(20 * 60_000);
    // A second refresh would mean the first token was thrown away.
    mocks.refreshAccessToken
      .mockResolvedValueOnce({ accessToken: token("u1", role, serverNow) })
      .mockRejectedValue(new ApiError("UNAUTHORISED", "used", 401));
    mocks.getCurrentUser.mockResolvedValue(profile("u1", "Asha", role));
    const shown = await mount(page);
    await settle();
    await settle();
    expect(shown.text()).toBe(expected);
    expect(refreshed()).toBe(1);
    expect(rendered.mock.calls.length).toBeLessThan(10);
  });
});

describe("a refresh that returns the token of another sign-in", () => {
  it("drops the shown customer and loads the new one", async () => {
    mocks.getCurrentUser.mockResolvedValue(profile("y", "Yamini"));
    state().setSession(token("x"), profile("x", "Xavier"));
    const page = await mount(Account);
    expect(page.text()).toBe("Hello Xavier");

    mocks.refreshAccessToken.mockResolvedValue({ accessToken: token("y") });
    await act(async () => state().setAccessToken(token("y")));
    expect(state().user?.firstName).not.toBe("Xavier");
    await settle();
    expect(page.text()).toBe("Hello Yamini");
    expect(state().storefrontSessionStatus).toBe("authenticated");
  });

  it("keeps the customer when it is the same account", () => {
    state().setSession(token("x"), profile("x", "Xavier"));
    const { user, sessionRestoreNonce } = state();
    state().setAccessToken(token("x", "CUSTOMER", Date.now(), "2"));
    expect(state()).toMatchObject({ user, sessionRestoreNonce });
  });

  it("does not repeat the refused request for the other account", async () => {
    state().setSession(token("x"), profile("x", "Xavier"));
    const mine = state().accessToken!;
    mocks.apiClient.mockImplementation(async (_path: string, options: ApiClientOptions) => {
      if (options.accessToken === mine) throw new ApiError("TOKEN_EXPIRED", "expired", 401);
      return "done for the other account";
    });
    mocks.refreshAccessToken.mockResolvedValue({ accessToken: token("y") });

    const order = () => storefrontApiClient("/orders", { method: "POST", accessToken: mine });
    await expect(order()).rejects.toMatchObject({ status: 401 });
    // The page still holds the old token when the store already has the new one.
    await expect(order()).rejects.toMatchObject({ status: 401 });
    expect(mocks.apiClient).toHaveBeenCalledTimes(2);
    expect(state().accessToken).toBe(token("y"));
  });

  it("does not download a file for the other account", async () => {
    const mine = token("x");
    const send = vi.fn(async () =>
      Response.json({ error: { code: "TOKEN_EXPIRED", message: "expired" } }, { status: 401 }),
    );
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "http://localhost/api/v1");
    vi.stubGlobal("fetch", send);
    mocks.refreshAccessToken.mockResolvedValue({ accessToken: token("y") });
    const files = createFileDownloader({ getAccessToken: () => mine, setAccessToken: vi.fn(), onAuthFailure: vi.fn() });
    await expect(files.fetch("/orders/1/invoice.pdf", "failed")).rejects.toMatchObject({ status: 401 });
    expect(send).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("ends the admin console when the token is a customer's", async () => {
    state().setSession(token("a", "ADMIN"), { ...profile("a", "Asha", "ADMIN"), permissions: ["orders:read"] });
    const page = await mount(Admin);
    expect(page.text()).toBe("admin ready");

    mocks.refreshAccessToken.mockResolvedValue({ accessToken: token("c") });
    await act(async () => state().setAccessToken(token("c")));
    await settle();
    expect(state()).toMatchObject({ user: null, permissions: [], accessToken: null });
    expect(page.text()).toBe("admin failed");
    expect(mocks.assign).toHaveBeenCalledWith("/admin/login?next=%2Fadmin%2Forders");
  });
});
