import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Image, { getImageProps } from "next/image";
import { unstable_doesMiddlewareMatch as doesProxyMatch } from "next/experimental/testing/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import nextConfig from "@/next.config";
import { config as proxyConfig, proxy } from "@/proxy";

/**
 * The CSP is spread over files that ship and are edited separately: `proxy.ts` sends it,
 * `next.config.ts` must not, the root layout keeps rendering dynamic so the nonce exists,
 * and `console-theme.css` restates the styles it refuses. Any one of them going missing
 * fails silently: no policy at all, a page that never hydrates, or broken layout that
 * `next dev` cannot show. A core sync once delivered the `next.config.ts` half without
 * `proxy.ts`, which is why this lives under `lib/` (synced to every client).
 */

const CSP = "content-security-policy";
const frontendDir = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(frontendDir, file), "utf8");

const DOCUMENT_ROUTES = ["/", "/products", "/products/some-slug", "/cart", "/checkout", "/login", "/admin", "/no-such-page"];

function directive(policy: string, name: string): string {
  return policy.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name} `)) ?? "";
}

function proxyMatches(url: string): boolean {
  return doesProxyMatch({ config: proxyConfig, nextConfig, url });
}

describe("CSP delivery", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(DOCUMENT_ROUTES)("proxy.ts sends the strict policy on %s", async (route) => {
    expect(proxyMatches(route)).toBe(true);

    const response = await proxy(new NextRequest(`https://store.example${route}`));
    const policy = response.headers.get(CSP) ?? "";
    const scriptSrc = directive(policy, "script-src");

    expect(scriptSrc).toMatch(/'nonce-[A-Za-z0-9+/=]{20,}'/);
    expect(scriptSrc).not.toMatch(/'unsafe-(inline|eval)'/);
    expect(directive(policy, "style-src")).toContain("'self'");
    expect(directive(policy, "style-src")).not.toContain("'unsafe-inline'");
    // Next.js reads the nonce from the forwarded REQUEST header; without it no script runs.
    expect(response.headers.get(`x-middleware-request-${CSP}`)).toBe(policy);
  });

  it("uses a fresh nonce per request", async () => {
    const send = async () => (await proxy(new NextRequest("https://store.example/"))).headers.get(CSP);
    expect(await send()).not.toBe(await send());
  });

  it("next.config.ts emits no second policy (browsers intersect the two)", async () => {
    const rules = (await nextConfig.headers?.()) ?? [];
    const keys = rules.flatMap((rule) => rule.headers.map((header) => header.key.toLowerCase()));
    expect(keys).toContain("x-frame-options");
    expect(keys).not.toContain(CSP);
  });

  it("the root layout renders per request and loads the core stylesheet", () => {
    const layout = read("app/layout.tsx");
    expect(layout).toMatch(/await connection\(\)/);
    expect(layout).toContain("@/components/ui/console-theme.css");
  });
});

describe("styles the policy refuses", () => {
  const css = read("components/ui/console-theme.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    return start < 0 ? "" : css.slice(start, css.indexOf("}", start));
  };

  it("restates everything next/image writes inline for a fill image", () => {
    const { style } = getImageProps({ src: "/x.png", alt: "", fill: true }).props;
    const { color, left, top, right, bottom, ...box } = style ?? {};
    // If a Next upgrade adds or changes a declaration, the CSS rule needs it too.
    expect({ color, left, top, right, bottom }).toEqual({ color: "transparent", left: 0, top: 0, right: 0, bottom: 0 });
    const declared = Object.entries(box).filter(([, value]) => value !== undefined);
    expect(declared).toHaveLength(3);
    const fill = rule('img[data-nimg="fill"]');
    expect(fill).toContain("inset: 0;");
    for (const [property, value] of declared) {
      expect(fill).toContain(`${property}: ${value};`);
    }
    expect(rule('img[data-nimg][style*="color:transparent"]')).toContain("color: transparent;");
  });

  it("the style of a fill image is on the policy's list, so it is not reported", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const html = renderToStaticMarkup(createElement(Image, { src: "/x.png", alt: "", fill: true }));
    const style = /<img[^>]* style="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(style).toContain("position:absolute");
    const hash = createHash("sha256").update(style).digest("base64");
    const response = await proxy(new NextRequest("https://store.example/"));
    expect(directive(response.headers.get(CSP) ?? "", "style-src")).toContain(`'sha256-${hash}'`);
    vi.unstubAllEnvs();
  });

  it("core components contain no inline style attribute or <style> element", () => {
    const manifest = JSON.parse(readFileSync(path.join(frontendDir, "../core-manifest.json"), "utf8")) as {
      frontendCore: { include: string[]; exclude: string[] };
    };
    const spec = (glob: string, magic: string) => `:(${magic})${glob.replace(/^frontend\//, "")}`;
    const files = execFileSync(
      "git",
      [
        "ls-files",
        "-z",
        "--",
        ...manifest.frontendCore.include.filter((glob) => glob.startsWith("frontend/")).map((glob) => spec(glob, "glob")),
        ...manifest.frontendCore.exclude.map((glob) => spec(glob, "exclude,glob")),
      ],
      { cwd: frontendDir, encoding: "utf8" },
    )
      .split("\0")
      .filter((file) => file.endsWith(".tsx"));
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((file) => /\sstyle=\{|<style[\s>]/.test(read(file)))).toEqual([]);
  });
});
