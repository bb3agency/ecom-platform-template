/**
 * Content-Security-Policy construction.
 *
 * The policy is built per request in `proxy.ts` because `script-src` carries a
 * fresh nonce on every response — static headers in `next.config.ts` cannot do
 * that. `next.config.ts` therefore emits every OTHER security header and no CSP:
 * two `Content-Security-Policy` headers on one response are intersected by the
 * browser, which silently produces a policy neither layer intended.
 *
 * Production policy (the reason this file exists):
 *   - `script-src` has NO `'unsafe-inline'`. It used to, which meant an injected
 *     `<script>` or `onerror=` ran with full privileges on a site that takes
 *     card payments — i.e. the primary XSS mitigation was off. Next.js emits
 *     inline bootstrap/flight-payload scripts (~15 per document), so the nonce
 *     is what keeps hydration alive without the blanket allowance.
 *   - `style-src` has NO `'unsafe-inline'` either. Production HTML contains zero
 *     inline `<style>` elements (verified against the build output), so `'self'`
 *     is sufficient for stylesheets. It also blocks inline `style="…"`
 *     ATTRIBUTES — nonces do not apply to attributes — which is why dynamic
 *     widths/positions in the consoles go through `useCssVars` (CSSOM) instead.
 *     The only exceptions are the two styles `next/image` itself writes, pinned by
 *     hash below.
 *   - Dev keeps `'unsafe-eval'` (Next dev runtime / React Refresh) and
 *     `'unsafe-inline'` on `style-src` only (the dev server injects CSS inline).
 *
 * ONE policy, applied to every document route. There is deliberately no
 * static-friendly variant: a route nobody classified gets the strict policy
 * because the strict policy is the only one that exists. A per-path split was
 * measured and rejected — applying "strict if it renders backend- or
 * user-authored content, handles money, or is authenticated" to the 51 routes
 * prerendered at 0.6.0 leaves only `/privacy`, `/terms`, `/returns` and
 * `/shipping` eligible for the weaker policy, and a misclassification there is a
 * security regression that dev mode hides. See CLAUDE.md §4.5.
 *
 * No `'strict-dynamic'`: it makes CSP3 browsers IGNORE the host allowlist below,
 * which would break Cloudflare Insights — that beacon is injected into the HTML
 * by Cloudflare's edge, not by one of our own already-trusted scripts, so it has
 * no trust to inherit. Razorpay checkout and Turnstile are injected at runtime by
 * our own code and would survive; the beacon would not. Keeping the allowlist is
 * the deliberate trade: slightly weaker than `'strict-dynamic'`, but it keeps
 * every third-party in the CLAUDE.md §4.5 table working.
 */

/** Third-party script origins (CLAUDE.md §4.5 table). */
const SCRIPT_ORIGINS = [
  "https://checkout.razorpay.com",
  "https://cdn.razorpay.com",
  "https://static.cloudflareinsights.com",
  "https://challenges.cloudflare.com",
] as const;

const FRAME_ORIGINS = [
  "https://checkout.razorpay.com",
  "https://api.razorpay.com",
  "https://challenges.cloudflare.com",
] as const;

const CONNECT_ORIGINS = [
  "https://api.razorpay.com",
  "https://lumberjack.razorpay.com",
  "https://cloudflareinsights.com",
] as const;

/**
 * `next/image` puts `style="color:transparent"` on every <img> so alt text stays
 * invisible until the bitmap paints. It is a style ATTRIBUTE, which a nonce
 * cannot cover, and we cannot remove it — it comes from inside Next.
 *
 * `'unsafe-hashes'` plus the hash of that exact declaration string allows that
 * one declaration and nothing else (`fill` images get a longer string, so they have
 * their own hash); without it every image logs a CSP violation
 * (correctness is already preserved by the `img[style="color:transparent"]` rule
 * in `components/ui/console-theme.css`, which restates it as real CSS — this
 * just stops the report noise). If Next changes the string, the violations come
 * back but rendering stays correct, because that CSS rule keys off the attribute
 * being present, not off the browser applying it.
 *
 * `'unsafe-hashes'` is NOT `'unsafe-inline'`: it does not permit arbitrary
 * inline styles, only the enumerated declarations below.
 */
const NEXT_IMAGE_STYLE_HASHES = [
  "'unsafe-hashes'",
  // color:transparent
  "'sha256-zlqnbDt84zf1iSefLU/ImC54isoprH/MRiVZGskwexk='",
  // `fill` images: position:absolute;height:100%;width:100%;left:0;top:0;right:0;bottom:0;color:transparent
  "'sha256-ZDrxqUOB4m/L0JWL/+gS52g1CRH0l/qwMhjTw5Z/Fsc='",
] as const;

/** Production API origin used in `connect-src`; same-origin proxy pattern otherwise. */
function apiPublicOrigin(): string {
  const base = process.env.NEXT_PUBLIC_API_BASE_URL;
  if (!base) {
    return "'self'";
  }
  try {
    return new URL(base).origin;
  } catch {
    return "'self'";
  }
}

/** A fresh base64 nonce. 16 bytes of CSPRNG entropy, per CSP Level 3 guidance. */
export function createCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64");
}

export function buildContentSecurityPolicy(nonce: string, isProd: boolean): string {
  const connectSrc = ["'self'", apiPublicOrigin(), ...CONNECT_ORIGINS].join(" ");
  const scriptSrc = [
    "'self'",
    `'nonce-${nonce}'`,
    ...(isProd ? [] : ["'unsafe-eval'"]),
    ...SCRIPT_ORIGINS,
  ].join(" ");
  const styleSrc = [
    "'self'",
    ...(isProd ? NEXT_IMAGE_STYLE_HASHES : ["'unsafe-inline'"]),
  ].join(" ");

  return [
    "default-src 'self'",
    `connect-src ${connectSrc}`,
    `script-src ${scriptSrc}`,
    `style-src ${styleSrc}`,
    "img-src 'self' https: data: blob:",
    "font-src 'self' data:",
    `frame-src 'self' ${FRAME_ORIGINS.join(" ")}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(isProd ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}
