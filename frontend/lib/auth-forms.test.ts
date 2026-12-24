import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { signupPhoneInputSchema } from "@/lib/validators";

const read = (file: string) => readFileSync(path.resolve(__dirname, "..", file), "utf8");

describe("mobile sign-up form", () => {
  it("accepts an empty e-mail, which the form calls optional", () => {
    const values = { phone: "9876543210", otp: "123456" };
    expect(signupPhoneInputSchema.safeParse({ ...values, email: "" }).success).toBe(true);
    expect(signupPhoneInputSchema.safeParse({ ...values, email: "a@example.com" }).success).toBe(true);
    expect(signupPhoneInputSchema.safeParse({ ...values, email: "not-an-email" }).success).toBe(false);
  });
});

/** A security-check token works once, so every form needs a new one after each request that used it. */
describe("security check on the sign-in forms", () => {
  const FORMS = [
    "app/(auth)/login/page.tsx",
    "components/auth/EmailRegisterForm.tsx",
    "components/auth/ForgotPasswordForm.tsx",
    "components/auth/SignupPhoneForm.tsx",
  ];

  it.each(FORMS)("%s can replace every widget", (file) => {
    const widgets = read(file).match(/<TurnstileChallenge[^>]*\/>/g) ?? [];
    expect(widgets.length).toBeGreaterThan(0);
    for (const widget of widgets) expect(widget).toContain("key={widgetKey}");
  });

  it.each([
    ["app/(auth)/login/page.tsx", "handleContinue ="],
    ["app/(auth)/login/page.tsx", "handlePasswordLogin ="],
    ["components/auth/EmailRegisterForm.tsx", "handleSubmit ="],
    ["components/auth/ForgotPasswordForm.tsx", "submit ="],
    ["components/auth/SignupPhoneForm.tsx", "send ="],
  ])("%s asks for a new token after %s has used one", (file, handler) => {
    const source = read(file);
    const start = source.indexOf(`const ${handler}`);
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf("\n  }", source.indexOf("} catch", start) + 8));
    expect(body.slice(body.indexOf("} catch"))).toContain("bumpTurnstileWidget()");
  });
});

/** Before the page's script has loaded, the browser sends a form by itself. */
describe("forms with a password, a code or personal data", () => {
  it.each([
    ["app/(auth)/login/page.tsx", 3],
    ["app/(ops)/ops/login/page.tsx", 2],
    ["components/auth/AdminLoginForm.tsx", 2],
    ["components/auth/EmailRegisterForm.tsx", 1],
    ["components/auth/ForgotPasswordForm.tsx", 1],
    ["components/auth/ResetPasswordForm.tsx", 1],
    ["components/auth/SignupPhoneForm.tsx", 1],
    ["components/checkout/CheckoutForm.tsx", 1],
    ["components/ops/OpsSetupForm.tsx", 1],
  ])("%s keeps the values out of the address", (file, count) => {
    const source = read(file);
    expect(source.match(/<form\b/g)).toHaveLength(count);
    expect(source.match(/<form\s+method="post"/g) ?? []).toHaveLength(count);
  });
});
