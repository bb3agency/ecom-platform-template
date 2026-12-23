import type { NextConfig } from "next";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateProductionEnv } from "./lib/config-validation";

// Fail fast on missing required production env vars before the server starts
validateProductionEnv();

/** Keep Turbopack scoped to `frontend/` (avoids watching the whole monorepo). */
const frontendRoot = path.dirname(fileURLToPath(import.meta.url));

function readEnvLocalValue(key: string): string | undefined {
  const envPath = path.join(frontendRoot, ".env.local");
  if (!fs.existsSync(envPath)) {
    return undefined;
  }
  const content = fs.readFileSync(envPath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const match = trimmed.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match?.[1] === key && match[2]) {
      return match[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  return undefined;
}

function parseDevOriginHost(entry: string): string | null {
  const trimmed = entry.trim();
  if (!trimmed) {
    return null;
  }
  try {
    if (trimmed.includes("://")) {
      return new URL(trimmed).hostname;
    }
  } catch {
    // fall through — treat as bare hostname / IP
  }
  return trimmed.split(":")[0] ?? null;
}

/** Upstream Fastify API for `/api/v1/*` rewrites (cookie auth requires same-site browser calls). */
const backendProxyOrigin = (
  process.env.BACKEND_PROXY_URL ??
  process.env.INTERNAL_API_BASE_URL?.replace(/\/api\/v1\/?$/, "") ??
  "http://127.0.0.1:3000"
).replace(/\/$/, "");

/**
 * LAN/mobile dev hosts for `next dev` (HMR + `/_next/*`).
 * Must include every IP/hostname you open on phone — e.g. both 192.168.1.4 and .38
 * if DHCP changes. Comma-separate in ALLOWED_DEV_ORIGINS (.env.local).
 */
function getAllowedDevOrigins(): string[] {
  const origins = new Set<string>(["localhost", "127.0.0.1"]);

  const raw =
    process.env.ALLOWED_DEV_ORIGINS?.trim() ??
    readEnvLocalValue("ALLOWED_DEV_ORIGINS")?.trim() ??
    "";

  for (const entry of raw.split(",")) {
    const host = parseDevOriginHost(entry);
    if (host) {
      origins.add(host);
    }
  }

  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const iface of interfaces ?? []) {
      if (iface.family === "IPv4" && !iface.internal) {
        origins.add(iface.address);
      }
    }
  }

  return [...origins];
}

const allowedDevOrigins = getAllowedDevOrigins();

const isProd = process.env.NODE_ENV === "production";

function httpsHostOf(address: string | undefined): string | null {
  try {
    const { protocol, hostname } = new URL(address?.trim() ?? "");
    return protocol === "https:" ? hostname : null;
  } catch {
    return null;
  }
}

/**
 * The https hosts `next/image` resizes pictures from: the picture CDN and the shop itself.
 * A picture from any other host needs `unoptimized`. Without an https
 * NEXT_PUBLIC_IMAGE_CDN_URL every https host is accepted. Read when the shop starts.
 */
function getPictureHosts(): string[] {
  const cdnHost = httpsHostOf(process.env.NEXT_PUBLIC_IMAGE_CDN_URL);
  if (!cdnHost) {
    return ["**"];
  }
  const shopHost = httpsHostOf(process.env.NEXT_PUBLIC_STOREFRONT_URL);
  return shopHost ? [...new Set([cdnHost, shopHost])] : [cdnHost];
}

/**
 * Non-CSP security headers, applied to every route.
 *
 * The Content-Security-Policy is NOT here: it carries a fresh nonce per request
 * so `script-src` needs no `'unsafe-inline'`, which a static header cannot
 * express. It is built in `proxy.ts` via `lib/csp.ts` — add third-party origins
 * there, not here.
 */
function buildSecurityHeaders(): Array<{ key: string; value: string }> {
  return [
    // No Content-Security-Policy here — see the note above. Two CSP headers on
    // one response are intersected by the browser into a policy neither layer
    // intended.
    // Prevent clickjacking
    { key: "X-Frame-Options", value: "DENY" },
    // Prevent MIME-type sniffing
    { key: "X-Content-Type-Options", value: "nosniff" },
    // Control referrer information
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    // Limit browser feature access
    {
      key: "Permissions-Policy",
      // Origins in a Permissions-Policy allowlist must be QUOTED. Unquoted, the
      // whole `payment` item is rejected by the browser ("Invalid allowlist
      // item"), which drops the directive and can restrict Razorpay's
      // payment-request path in production.
      value: 'camera=(), microphone=(), geolocation=(), payment=(self "https://checkout.razorpay.com")',
    },
    // HSTS — only in production; 1 year + includeSubDomains
    ...(isProd
      ? [
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000; includeSubDomains",
          },
        ]
      : []),
    // Cross-origin isolation (required for SharedArrayBuffer, improves isolation)
    { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
    { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
  ];
}

const nextConfig: NextConfig = {
  allowedDevOrigins,
  // This and `agentUpgrade`: no AGENTS.md from `next dev`, the rules for agents are in CLAUDE.md only.
  agentRules: false,
  turbopack: {
    root: frontendRoot,
  },
  experimental: {
    agentUpgrade: false,
    // Routes match as in nginx.
    caseSensitiveRoutes: true,
    // A picture with more pixels than this is sent as it is instead of being resized.
    imgOptMaxInputPixels: 64_000_000,
    // Client-side Router Cache TTLs. Default kept deactivated products (and any
    // other admin change) visible on the storefront during client navigation —
    // visited/prefetched pages replayed stale RSC payloads until a hard refresh.
    // dynamic: 0 → every client-side navigation refetches the page from the
    // server (all product surfaces render fresh, server fetches are no-store);
    // static: 60 → prefetched static shells stay snappy for a minute.
    staleTimes: {
      dynamic: 0,
      static: 60,
    },
  },
  async rewrites() {
    return [
      {
        source: "/api/v1/:path*",
        // Next.js sets this header on `/_next/data/` addresses, which belong to the older pages router.
        missing: [{ type: "header", key: "x-nextjs-data" }],
        destination: `${backendProxyOrigin}/api/v1/:path*`,
      },
    ];
  },
  async headers() {
    const securityHeaders = buildSecurityHeaders();
    return [
      {
        // Apply to all routes
        source: "/(.*)",
        headers: securityHeaders,
      },
      // Static assets: long-lived immutable caching in production only. Production
      // chunk URLs are content-hashed, so a new build gets new URLs. Dev chunk URLs are
      // NOT hashed (`chunks/app/(admin)/layout.js`), so `immutable` there made browsers
      // keep running stale code after every edit — a fixed page "still looked broken".
      ...(isProd
        ? [
            {
              source: "/_next/static/(.*)",
              headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
            },
          ]
        : []),
    ];
  },
  images: {
    remotePatterns: [
      ...getPictureHosts().map((hostname) => ({ protocol: "https" as const, hostname })),
      // Under development pictures also come from this machine.
      ...(isProd ? [] : allowedDevOrigins).map((hostname) => ({ protocol: "http" as const, hostname })),
    ],
  },
};

export default nextConfig;
