import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Rules from CLAUDE.md that lint does not cover (or that a disable comment hid).
 * Only shared "core" UI is scanned: storefront and account themes belong to each client.
 */
const ROOT = path.resolve(__dirname, "..");
const CORE_UI = [
  "components/ui",
  "components/admin",
  "components/auth",
  "components/checkout",
  "components/ops",
  "app/(admin)",
  "app/(auth)",
  "app/(ops)",
];

function filesUnder(dir: string, match: RegExp): string[] {
  return readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => match.test(file))
    .map((file) => path.posix.join(dir, file.split(path.sep).join("/")));
}

function offenders(pattern: RegExp): string[] {
  return CORE_UI.flatMap((dir) => filesUnder(dir, /\.tsx$/)).filter((file) =>
    pattern.test(readFileSync(path.join(ROOT, file), "utf8")),
  );
}

describe("core UI conventions", () => {
  it("uses next/image, never a raw <img>", () => {
    expect(offenders(/<img[\s>]/)).toEqual([]);
  });

  it("colours come from design tokens, never a hex value in a class", () => {
    expect(offenders(/-\[#[0-9a-fA-F]{3,8}/)).toEqual([]);
  });

  it("every ops, sign-in and checkout page has its own loading state", () => {
    const pages = ["app/(ops)", "app/(auth)", "app/(storefront)/checkout"].flatMap((dir) =>
      filesUnder(dir, /(^|[\\/])page\.tsx$/),
    );
    expect(pages.length).toBeGreaterThan(18);
    const missing = pages.filter(
      (page) => !existsSync(path.join(ROOT, path.dirname(page), "loading.tsx")),
    );
    expect(missing).toEqual([]);
  });
});
