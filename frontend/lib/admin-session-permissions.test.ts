import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildUserFromAccessToken } from "@/lib/restore-auth-session";
import { resolveAdminUser } from "@/lib/resolve-admin-user";
import { useAuthStore } from "@/stores/auth";
import type { User } from "@/types/user";

function token(permissions?: string[]): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 900;
  return `${encode({ alg: "HS256" })}.${encode({ sub: "a1", role: "ADMIN", exp, permissions })}.sig`;
}

/** What GET /users/me answers: the profile, without permissions. */
const profile: User = {
  id: "a1",
  email: "asha@example.com",
  phone: "",
  firstName: "Asha",
  lastName: "Rao",
  role: "ADMIN",
  isVerified: true,
};

const current = () => useAuthStore.getState();

beforeEach(() => {
  vi.stubGlobal("window", undefined);
  current().clearSession();
});

describe("admin permissions in the session", () => {
  it("survive loading the profile from GET /users/me", () => {
    const accessToken = token(["orders:read"]);
    current().setSession(accessToken, buildUserFromAccessToken(accessToken) as User);
    current().setSession(accessToken, profile);

    expect(current().user).toMatchObject({ firstName: "Asha", permissions: ["orders:read"] });
    expect(current().permissions).toEqual(["orders:read"]);
    expect(resolveAdminUser(accessToken, current().user)?.permissions).toEqual(["orders:read"]);
  });

  it("follow the new token after a refresh", () => {
    current().setSession(token(["orders:read"]), profile);
    current().setAccessToken(token(["orders:read", "orders:refund"]));

    expect(current().user?.permissions).toEqual(["orders:read", "orders:refund"]);
    expect(current().user?.firstName).toBe("Asha");
    expect(current().permissions).toEqual(["orders:read", "orders:refund"]);
  });

  it("keep the same user object when a refresh changes nothing", () => {
    current().setSession(token(["orders:read"]), profile);
    const before = current().user;
    current().setAccessToken(token(["orders:read"]));
    expect(current().user).toBe(before);
  });

  it("stay unknown, not empty, when the token carries none", () => {
    expect(buildUserFromAccessToken(token())?.permissions).toBeUndefined();
    expect(buildUserFromAccessToken(token([]))?.permissions).toEqual([]);
  });
});
