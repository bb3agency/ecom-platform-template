import { act, type ComponentType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import { AdminGalleryManager } from "@/components/admin/AdminGalleryManager";
import { AdminMyOrderAlertsPanel } from "@/components/admin/AdminMyOrderAlertsPanel";
import { AdminLoginForm } from "@/components/auth/AdminLoginForm";
import { ADMIN_PERMISSIONS } from "@/lib/permissions";

const mocks = vi.hoisted(() => ({ api: vi.fn(), requestCode: vi.fn(), verifyCode: vi.fn() }));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => mocks.api }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ adminUser: { role: "ADMIN", permissions: Object.values(ADMIN_PERMISSIONS) } }),
}));
vi.mock("@/lib/admin-auth-api", () => ({
  getAdminOtpChannelConfig: async () => ({ channel: "email" }),
  requestAdminLoginOtp: mocks.requestCode,
  verifyAdminLoginOtp: mocks.verifyCode,
}));
vi.mock("@/hooks/use-auth-turnstile", () => {
  const turnstile = { required: false, ready: true, misconfigured: false, siteKey: null, turnstileField: {}, onTurnstileTokenChange: () => undefined, turnstileLoadError: null, setTurnstileLoadError: () => undefined };
  return { TURNSTILE_MISCONFIGURED_MESSAGE: "", useAuthTurnstile: () => turnstile };
});
vi.mock("react-hook-form", () => ({
  useForm: () => ({
    formState: { errors: {}, isSubmitting: false },
    register: () => ({}),
    getValues: (name: string) => (name === "email" ? "owner@example.com" : "long-password"),
    handleSubmit: (run: (values: object) => unknown) => () => run({ email: "owner@example.com", password: "long-password" }),
  }),
}));

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  mocks.api.mockReset();
  mocks.verifyCode.mockReset();
  mocks.requestCode.mockReset().mockImplementation(async () => ({ expiresAt: new Date(Date.now() + 600_000).toISOString() }));
});

describe("the code step of the admin sign-in", () => {
  const codeStep = async (onSuccess = vi.fn()) => {
    const page = await mount(AdminLoginForm, { onSuccess });
    await page.click("Send login code");
    await page.type("Login code", "123456");
    return page;
  };

  it("sends a code once, however often the button is clicked", async () => {
    const answer = deferred();
    mocks.verifyCode.mockReturnValue(answer.promise);
    const onSuccess = vi.fn();
    const page = await codeStep(onSuccess);
    await page.click("Verify and sign in", 2);
    expect(mocks.verifyCode).toHaveBeenCalledTimes(1);
    expect(page.button("Signing in…").props.disabled).toBe(true);
    await act(async () => answer.resolve({ accessToken: "t" }));
    await settle();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    await page.unmount();
  });

  it("asks for one new code at a time, and no code is checked meanwhile", async () => {
    vi.useFakeTimers();
    try {
      const page = await codeStep();
      await act(async () => vi.advanceTimersByTimeAsync(61_000));
      const answer = deferred();
      mocks.requestCode.mockReset().mockReturnValue(answer.promise);
      await page.click("Resend code", 2);
      expect(mocks.requestCode).toHaveBeenCalledTimes(1);
      expect(page.button("Verify and sign in").props.disabled).toBe(true);
      await act(async () => answer.reject(new TypeError("Failed to fetch")));
      await settle();
      expect(page.button("Resend code").props.disabled).toBe(false);
      await page.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a switch whose stored value is not known", () => {
  it.each<[string, ComponentType<object>, (page: Awaited<ReturnType<typeof mount>>) => unknown, unknown]>([
    ["gallery", AdminGalleryManager, (page) => page.button("Toggle storefront gallery").props.disabled, { enabled: true, items: [] }],
    ["order alerts", AdminMyOrderAlertsPanel, (page) => page.field("Send me an alert").props.disabled, { enabled: true, channels: ["EMAIL"], email: null, phone: null }],
  ])("stays locked while it loads and after a failed load (%s)", async (_name, Panel, locked, stored) => {
    const answer = deferred();
    mocks.api.mockReturnValue(answer.promise);
    const page = await mount(Panel, {});
    expect(locked(page)).toBe(true);
    await act(async () => answer.reject(new TypeError("Failed to fetch")));
    await settle();
    expect(locked(page)).toBe(true);
    mocks.api.mockResolvedValue(stored);
    await page.click(page.hasButton("Try again") ? "Try again" : "Retry");
    expect(locked(page)).toBe(false);
    await page.unmount();
  });
});
