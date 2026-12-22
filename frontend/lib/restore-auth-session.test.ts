import { beforeEach, describe, expect, it, vi } from "vitest";

const refreshAccessToken = vi.fn();
vi.mock("@/lib/auth-api", () => ({ refreshAccessToken: () => refreshAccessToken() }));

import { ApiError } from "@/lib/api";
import { resetAuthSessionRestoreCache, restoreAuthSessionFromCookie } from "@/lib/restore-auth-session";

describe("restoreAuthSessionFromCookie failure reasons", () => {
  beforeEach(() => {
    refreshAccessToken.mockReset();
    resetAuthSessionRestoreCache();
  });

  it.each([
    ["request timeout", new ApiError("REQUEST_TIMEOUT", "Request timed out", 408)],
    ["rate limit", new ApiError("RATE_LIMIT_EXCEEDED", "slow down", 429)],
    ["bad gateway", new ApiError("UNKNOWN_ERROR", "Request failed", 502)],
    ["offline", new TypeError("Failed to fetch")],
  ])("reports a %s as a soft timeout, not as signed out", async (_label, error) => {
    refreshAccessToken.mockRejectedValue(error);
    await expect(restoreAuthSessionFromCookie()).resolves.toEqual({ ok: false, reason: "timeout" });
  });

  it("reports a rejected refresh cookie as unauthorised", async () => {
    refreshAccessToken.mockRejectedValue(new ApiError("UNAUTHORISED", "Invalid refresh token", 401));
    await expect(restoreAuthSessionFromCookie()).resolves.toEqual({ ok: false, reason: "unauthorised" });
  });
});
