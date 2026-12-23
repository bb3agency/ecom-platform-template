import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import AdminLayout from "@/app/(admin)/admin/layout";
import AdminLoginPage from "@/app/(auth)/admin/login/page";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { ApiError } from "@/lib/api";
import { useAuthStore } from "@/stores/auth";
import type { User } from "@/types/user";

const state = vi.hoisted(() => ({ query: "", request: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(state.query),
}));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("@/components/auth/AdminGuestOnly", () => ({
  AdminGuestOnly: ({ children }: { children: unknown }) => children,
}));
vi.mock("@/components/auth/AdminLoginForm", () => ({ AdminLoginForm: () => null }));
vi.mock("@/components/auth/AdminRouteGuard", () => ({ AdminRouteGuard: ({ children }: { children: unknown }) => children }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiClient: state.request,
}));
vi.mock("@/lib/restore-auth-session", async (original) => ({
  ...(await original<typeof import("@/lib/restore-auth-session")>()),
  refreshAccessTokenOnce: state.refresh,
}));

const MESSAGE = "Changes you had not saved yet were not saved.";

describe("sign-in page", () => {
  it.each([
    ["next=%2Fadmin%2Fproducts%2Fp1&ended=1", true],
    ["next=%2Fadmin%2Fproducts%2Fp1", false],
    ["ended=Call%20this%20number", false],
  ])("for %j says that unsaved changes are gone: %s", async (query, shown) => {
    state.query = query;
    const page = await mount(AdminLoginPage, {});
    expect(page.text().includes(MESSAGE)).toBe(shown);
    expect(page.text()).not.toContain("Call this number");
  });
});

describe("a save refused because the session ended", () => {
  const assign = vi.fn();
  const refused = new ApiError("UNAUTHORISED", "Unauthorised", 401);

  beforeEach(() => {
    assign.mockClear();
    Object.assign(window.location, { pathname: "/admin/products/p1", assign });
    state.request.mockRejectedValue(refused);
    state.refresh.mockRejectedValue(refused);
  });

  async function save(token: string | null) {
    useAuthStore.setState({ accessToken: token, user: token ? ({ id: "a1", role: "ADMIN" } as User) : null });
    let api: ReturnType<typeof useAuthenticatedApi>;
    await mount(function Page() {
      api = useAuthenticatedApi();
      return null;
    }, {});
    await expect(api!("/admin/products/p1", { method: "PATCH" })).rejects.toBe(refused);
  }

  it("leads to the marked sign-in address", async () => {
    await save("token");
    expect(assign).toHaveBeenLastCalledWith("/admin/login?next=%2Fadmin%2Fproducts%2Fp1&ended=1");
  });
});

describe("a sign-in key that runs out while the admin works (W8-4)", () => {
  const keyFor = (seconds: number) =>
    `x.${btoa(JSON.stringify({ sub: "a1", role: "ADMIN", exp: Math.floor(Date.now() / 1000) + seconds }))}.x`;

  it("is renewed with the next request, and the page does not announce the end of the session", async () => {
    const old = keyFor(60);
    const renewed = keyFor(900);
    useAuthStore.setState({ accessToken: old, user: { id: "a1", role: "ADMIN" } as User });
    state.request.mockReset().mockImplementation(async (url: string, options: { accessToken?: string }) => {
      if (url === "/auth/refresh") return { accessToken: renewed };
      if (options.accessToken === old) throw new ApiError("TOKEN_EXPIRED", "Expired", 401);
      return "saved";
    });
    let api: ReturnType<typeof useAuthenticatedApi>;
    function Page() {
      api = useAuthenticatedApi();
      return null;
    }
    const page = await mount(AdminLayout, { children: createElement(Page) });
    expect(page.text()).toBe("");
    await act(async () => void (await expect(api("/admin/products/p1", { method: "PATCH" })).resolves.toBe("saved")));
    expect(state.request.mock.calls.filter(([url]) => url === "/auth/refresh")).toHaveLength(1);
    expect(useAuthStore.getState().accessToken).toBe(renewed);
    await page.unmount();
  });
});
