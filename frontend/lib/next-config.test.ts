import type { NextConfig } from "next";
import { afterEach, describe, expect, it, vi } from "vitest";

const CDN = "https://cdn.shop.test";
const SHOP = "https://shop.test";

/** next.config.ts as Next.js reads it with these settings. */
async function loadConfig(env: Record<string, string>): Promise<NextConfig> {
  vi.resetModules();
  const settings = {
    NODE_ENV: "production",
    NEXT_PUBLIC_API_BASE_URL: `${SHOP}/api/v1`,
    INTERNAL_API_BASE_URL: "http://127.0.0.1:3001/api/v1",
    NEXT_PUBLIC_STOREFRONT_URL: SHOP,
    NEXT_PUBLIC_RAZORPAY_KEY_ID: "rzp_test_x",
    NEXT_PUBLIC_IMAGE_CDN_URL: CDN,
    ...env,
  };
  for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
  return (await import("@/next.config")).default;
}

async function pictureHosts(env: Record<string, string> = {}): Promise<string[]> {
  const patterns = (await loadConfig(env)).images?.remotePatterns ?? [];
  return patterns.map((pattern) => `${pattern.protocol}://${pattern.hostname}`);
}

describe("next.config.ts", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("resizes pictures of the picture CDN and of the shop itself", async () => {
    expect(await pictureHosts()).toEqual([CDN, SHOP]);
    expect(await pictureHosts({ NEXT_PUBLIC_IMAGE_CDN_URL: ` ${CDN}/ ` })).toEqual([CDN, SHOP]);
    expect(await pictureHosts({ NEXT_PUBLIC_IMAGE_CDN_URL: SHOP })).toEqual([SHOP]);
  });

  it("accepts every https host while no https picture CDN is set", async () => {
    for (const cdn of ["", "http://localhost:3101", "cdn.shop.test"]) {
      expect(await pictureHosts({ NEXT_PUBLIC_IMAGE_CDN_URL: cdn })).toEqual(["https://**"]);
    }
  });

  it("takes pictures over http from this machine under development only", async () => {
    expect(await pictureHosts({ NODE_ENV: "development" })).toEqual(
      expect.arrayContaining(["http://localhost", "http://127.0.0.1"]),
    );
  });

  it("resizes photos of up to 64 megapixels", async () => {
    const { experimental } = await loadConfig({});
    expect(experimental?.imgOptMaxInputPixels).toBe(64_000_000);
    // The large cameras of phones, 48 and 50 megapixels.
    expect(experimental?.imgOptMaxInputPixels).toBeGreaterThan(8192 * 6144);
  });

  it("does not let the development server write a second rules file for agents", async () => {
    const { agentRules, experimental } = await loadConfig({ NODE_ENV: "development" });
    expect(agentRules).toBe(false);
    expect(experimental?.agentUpgrade).toBe(false);
  });

  it("passes on the API path", async () => {
    const config = await loadConfig({});
    expect(config.experimental?.caseSensitiveRoutes).toBe(true);
    expect(await config.rewrites?.()).toEqual([
      {
        source: "/api/v1/:path*",
        missing: [{ type: "header", key: "x-nextjs-data" }],
        destination: "http://127.0.0.1:3001/api/v1/:path*",
      },
    ]);
  });
});
