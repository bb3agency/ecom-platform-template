import type { Metadata } from "next";
import { describe, expect, it } from "vitest";

import { metadata as forgotPassword } from "@/app/(auth)/forgot-password/page";
import { metadata as login } from "@/app/(auth)/login/layout";
import { metadata as register } from "@/app/(auth)/register/layout";
import { metadata as resetPassword } from "@/app/(auth)/reset-password/page";
import { metadata as payment } from "@/app/(storefront)/checkout/payment/layout";
import { metadata as success } from "@/app/(storefront)/checkout/success/layout";

describe("sign-in and checkout pages", () => {
  it("each have their own title", () => {
    const pages: Metadata[] = [login, register, forgotPassword, resetPassword, payment, success];
    const titles = pages.map((page) => page.title);
    expect(titles.every((title) => typeof title === "string" && title.length > 0)).toBe(true);
    expect(new Set(titles).size).toBe(titles.length);
  });
});
