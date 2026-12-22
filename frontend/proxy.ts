import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  assertOpsUiAccessFromRequest,
  isOpsUiBasicAuthConfigured,
  isProductionLikeRuntime,
} from "@/lib/ops-ui-auth";
import { isNoIndexPath } from "@/lib/seo";
import { buildContentSecurityPolicy, createCspNonce } from "@/lib/csp";

function unauthorizedResponse() {
  return new NextResponse("Authentication required for /ops", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="ops-console", charset="UTF-8"',
    },
  });
}

function withNoIndexHeader(request: NextRequest, response: NextResponse): NextResponse {
  if (isNoIndexPath(request.nextUrl.pathname)) {
    response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  }
  return response;
}

/**
 * Attach the per-request CSP. Next.js reads the nonce out of the
 * `Content-Security-Policy` REQUEST header (it looks for the `'nonce-{value}'`
 * pattern) and stamps it onto the inline bootstrap scripts it emits, so the
 * header has to be set on both the forwarded request and the response.
 * `x-nonce` is the copy app code can read via `headers()` when a component
 * needs to nonce a script of its own.
 */
function withCsp(request: NextRequest, nonce: string, csp: string): NextResponse {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  // `{ request: { headers } }` — NOT `{ headers }`, which would leak the
  // forwarded request headers to the client.
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

/** Read OPS_UI_BASIC_AUTH_* at request time (not only from the production build bundle). */
export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const nonce = createCspNonce();
  const csp = buildContentSecurityPolicy(nonce, process.env.NODE_ENV === "production");

  if (pathname.startsWith("/ops")) {
    if (isProductionLikeRuntime() && !isOpsUiBasicAuthConfigured()) {
      return withNoIndexHeader(
        request,
        new NextResponse(
          "Ops routes are disabled until OPS_UI_BASIC_AUTH_USERNAME and OPS_UI_BASIC_AUTH_PASSWORD are configured.",
          { status: 503 },
        ),
      );
    }

    if (isOpsUiBasicAuthConfigured()) {
      try {
        assertOpsUiAccessFromRequest(request);
      } catch {
        return withNoIndexHeader(request, unauthorizedResponse());
      }
    }
  }

  return withNoIndexHeader(request, withCsp(request, nonce, csp));
}

export const config = {
  /**
   * Every document route, so the per-request CSP nonce reaches all of them.
   * The previous narrow allowlist was enough when the CSP was a static header
   * in `next.config.ts`; now that the policy carries a nonce it has to be built
   * here for every document the browser executes scripts in.
   * Static assets and `next/link` prefetches are skipped per the Next.js CSP
   * guide: they need no policy and re-running the proxy on them is pure cost.
   * `/api/*` stays matched so the existing `X-Robots-Tag` behaviour is unchanged.
   */
  matcher: [
    // The basic-auth gate must see EVERY /ops request. The prefetch exemption below is
    // decided by request headers, which any client can send.
    "/ops/:path*",
    {
      source:
        "/((?!_next/static|_next/image|favicon.ico|icon.png|apple-icon.png|sitemap.xml|robots.txt).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
