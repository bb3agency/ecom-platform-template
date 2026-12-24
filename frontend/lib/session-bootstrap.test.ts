import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthSessionRestoreResult } from "@/lib/restore-auth-session";
import type { User } from "@/types/user";

const restore = vi.hoisted(() => vi.fn<() => Promise<AuthSessionRestoreResult>>());
vi.mock("@/lib/restore-auth-session", async (original) => ({
  ...(await original<typeof import("@/lib/restore-auth-session")>()),
  restoreAuthSessionFromCookie: restore,
}));
vi.mock("@/lib/post-auth-cart-merge", () => ({ mergeGuestCartAfterAuth: vi.fn(async () => undefined) }));

import { bootstrapStorefrontSessionOnce } from "@/hooks/use-session-bootstrap";
import { useAuthStore } from "@/stores/auth";

const user: User = {
  id: "customer-1",
  email: "c@example.com",
  phone: null,
  firstName: "C",
  lastName: null,
  isVerified: true,
  role: "CUSTOMER",
};
const token = (secondsLeft: number) => {
  const claims = { sub: user.id, role: "CUSTOMER", exp: Math.floor(Date.now() / 1000) + secondsLeft };
  return `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
};
const noAnswer = { ok: false, reason: "timeout" } as const;
const state = () => useAuthStore.getState();

describe("storefront session bootstrap", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    restore.mockReset();
    useAuthStore.setState({ accessToken: null, user: null, permissions: [], storefrontSessionStatus: "checking" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("tries again after a refused or timed-out refresh instead of signing the customer out", async () => {
    restore.mockResolvedValueOnce(noAnswer).mockResolvedValueOnce({ ok: true, accessToken: token(900), user });
    const done = bootstrapStorefrontSessionOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(state().storefrontSessionStatus).toBe("checking");

    await vi.advanceTimersByTimeAsync(2_000);
    await done;
    expect(state()).toMatchObject({ storefrontSessionStatus: "authenticated", user: { id: user.id } });
  });

  it("keeps the customer in memory and keeps trying while there is no answer", async () => {
    restore.mockResolvedValue(noAnswer);
    useAuthStore.setState({ accessToken: token(-60), user });
    const done = bootstrapStorefrontSessionOnce();
    await vi.advanceTimersByTimeAsync(200_000);
    await done;

    expect(restore).toHaveBeenCalledTimes(5);
    expect(state()).toMatchObject({ storefrontSessionStatus: "authenticated", user: { id: user.id } });
  });

  it("shows a visitor as a guest after the second try, without waiting for the rest", async () => {
    restore.mockResolvedValue(noAnswer);
    const done = bootstrapStorefrontSessionOnce();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(state().storefrontSessionStatus).toBe("guest");
    await vi.advanceTimersByTimeAsync(200_000);
    await done;
  });

  it("leaves a sign-in made between tries alone", async () => {
    restore.mockResolvedValue(noAnswer);
    const done = bootstrapStorefrontSessionOnce();
    await vi.advanceTimersByTimeAsync(2_000);
    state().setSession(token(900), user);
    await vi.advanceTimersByTimeAsync(200_000);
    await done;

    expect(restore).toHaveBeenCalledTimes(2);
    expect(state().storefrontSessionStatus).toBe("authenticated");
  });

  it("stops after a sign-out", async () => {
    restore.mockResolvedValue(noAnswer);
    const done = bootstrapStorefrontSessionOnce();
    await vi.advanceTimersByTimeAsync(2_000);
    state().logoutLocalSession();
    await vi.advanceTimersByTimeAsync(200_000);
    await done;

    expect(restore).toHaveBeenCalledTimes(2);
    expect(state().storefrontSessionStatus).toBe("guest");
  });

  it("signs out when the server says the session has ended", async () => {
    restore.mockResolvedValue({ ok: false, reason: "unauthorised" });
    useAuthStore.setState({ accessToken: token(-60), user });
    await bootstrapStorefrontSessionOnce();
    expect(state()).toMatchObject({ accessToken: null, user: null, storefrontSessionStatus: "guest" });
  });

  it("the account area waits for the retry before asking to sign in", () => {
    const guard = readFileSync(path.resolve(__dirname, "../components/auth/AccountGuard.tsx"), "utf8");
    expect(guard).toContain("useSessionBootstrap()");
    expect(guard).toMatch(/status === "failed" && storefrontSessionStatus === "checking"/);
  });
});
