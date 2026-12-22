import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { config, proxy } from "@/proxy";

/**
 * The /ops basic-auth gate lives in `proxy.ts`, so a request the matcher skips is a
 * request the gate never sees. Clients choose their own headers.
 */
const matches = (path: string, headers: Record<string, string> = {}) =>
  unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: `https://shop.test${path}`, headers });

describe("/ops basic-auth gate", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each<Record<string, string>>([
    { purpose: "prefetch" },
    { "next-router-prefetch": "1" },
  ])("cannot be skipped by sending %o", (headers) => {
    for (const path of ["/ops", "/ops/login", "/ops/config"]) {
      expect(matches(path, headers), path).toBe(true);
    }
  });

  it("refuses a prefetch-looking request without credentials", async () => {
    vi.stubEnv("OPS_UI_BASIC_AUTH_USERNAME", "test-user");
    vi.stubEnv("OPS_UI_BASIC_AUTH_PASSWORD", "test-pass");
    const response = await proxy(
      new NextRequest("https://shop.test/ops/config", { headers: { purpose: "prefetch" } }),
    );
    expect(response.status).toBe(401);
  });

  it("still skips storefront prefetches and static assets", () => {
    expect(matches("/products", { purpose: "prefetch" })).toBe(false);
    expect(matches("/_next/static/chunk.js")).toBe(false);
    expect(matches("/products")).toBe(true);
  });
});
