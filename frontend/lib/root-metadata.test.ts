import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/fonts", () => ({ interFont: { variable: "" } }));

import { metadata } from "@/app/layout";
import { HOME_META_DESCRIPTION } from "@/lib/content";

describe("default page description", () => {
  it("is the store's own text, not a product claim fixed in shared code", () => {
    expect(metadata.description).toBe(HOME_META_DESCRIPTION);
  });
});
