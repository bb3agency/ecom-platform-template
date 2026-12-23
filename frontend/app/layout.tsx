import type { Metadata } from "next";
import { connection } from "next/server";
import { interFont } from "@/lib/fonts";
import { APP_NAME, BRAND_LOGO_SRC } from "@/lib/constants";
import { HOME_META_DESCRIPTION } from "@/lib/content";
import { getSiteUrl } from "@/lib/seo";
import { MaintenanceBanner } from "@/components/maintenance/MaintenanceBanner";
import { Toaster } from "@/components/ui/Toaster";
import "./globals.css";
import "@/components/ui/console-theme.css";

export const metadata: Metadata = {
  metadataBase: new URL(getSiteUrl()),
  title: {
    default: APP_NAME,
    template: `%s | ${APP_NAME}`,
  },
  description: HOME_META_DESCRIPTION,
  icons: {
    icon: BRAND_LOGO_SRC,
    shortcut: BRAND_LOGO_SRC,
    apple: BRAND_LOGO_SRC,
  },
  openGraph: {
    type: "website",
    locale: "en_IN",
    siteName: APP_NAME,
  },
  twitter: {
    card: "summary_large_image",
  },
  robots: {
    index: true,
    follow: true,
  },
};

/**
 * Forces dynamic rendering for every route in the app.
 *
 * REQUIRED by the nonce-based CSP (`lib/csp.ts` + `proxy.ts`). A fresh nonce
 * exists only once a request does, so a prerendered document's inline
 * bootstrap scripts carry no nonce and `script-src` blocks them — the page
 * ships, loads, and never hydrates. Removing this line without also restoring
 * `'unsafe-inline'` to `script-src` produces a silently dead storefront.
 *
 * Cost, measured against the 0.6.0 build: ~50 routes that were prerendered
 * (`/`, `/about`, `/cart`, the whole admin + ops console, the CMS pages) are
 * now server-rendered per request, and ISR on the 1-minute storefront pages is
 * gone. Backend fetches on those pages were already `no-store`, so the data
 * freshness is unchanged; what is lost is the prerendered HTML shell and CDN
 * edge caching of the document.
 */
export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  await connection();

  return (
    <html
      lang="en"
      className={`${interFont.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      {/*
        `overflow-x-clip`, never `overflow-x-hidden`. Per the CSS overflow spec a
        non-`visible`/`clip` value on one axis forces the other axis to compute
        to `auto`, so `overflow-x: hidden` silently turns <body> into a scroll
        container. That breaks `position: sticky` against the viewport and
        competes with any root-level custom scroller a client theme installs.
        `clip` suppresses the same horizontal overflow without establishing a
        scroll container.
      */}
      <body className="min-h-full flex flex-col font-sans overflow-x-clip" suppressHydrationWarning>
        {/*
          Global maintenance banner. Self-hides on /ops/* and /admin/* routes
          (operators already see the load-shed panel) and on
          `normal|reduced|emergency` modes. Polls every 10s in steady state,
          escalates to 5s when a maintenance window is pending so the countdown
          stays accurate.
        */}
        <MaintenanceBanner />
        {children}
        {/* Global toast popups — small, left-anchored, viewport-aware, ~3s auto-dismiss. */}
        <Toaster />
      </body>
    </html>
  );
}
