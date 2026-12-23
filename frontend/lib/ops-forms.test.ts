import { act, createElement, type ComponentType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import OpsLoginPage from "@/app/(ops)/ops/login/page";
import { AdminSetupForm } from "@/components/admin/AdminSetupForm";
import { OpsAdminInviteForm } from "@/components/ops/OpsAdminInviteForm";
import { OpsConfigFieldRow, type OpsConfigDraftEntry } from "@/components/ops/OpsConfigFieldRow";
import { OpsInvitesPanel } from "@/components/ops/OpsInvitesPanel";
import { OpsSetupForm } from "@/components/ops/OpsSetupForm";
import { AdminLoginForm } from "@/components/auth/AdminLoginForm";
import { ApiError } from "@/lib/api";
import type { OpsConfigFieldDefinition } from "@/lib/ops-config-fields";

const mocks = vi.hoisted(() => ({
  requestOpsLoginOtp: vi.fn(),
  requestAdminLoginOtp: vi.fn(),
  sendOpsSetupOtp: vi.fn(),
  sendAdminSetupOtp: vi.fn(),
  matrixValue: vi.fn(),
  listAdminInvites: vi.fn(),
  clock: { offsetMs: 0 },
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock("@/components/ops/OpsPublicLayout", () => ({
  OpsPublicLayout: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/lib/server-clock", async (original) => ({
  ...(await original<typeof import("@/lib/server-clock")>()),
  getServerClockOffsetMs: async () => mocks.clock.offsetMs,
}));
vi.mock("@/lib/storefront-settings", () => ({
  fetchPublicStoreConfigClient: async () => ({
    configAvailable: true,
    authChallenge: { required: true, siteKey: "site-key" },
  }),
}));
/** Like the real widget: a token once solved, and none any more after it leaves the page. */
vi.mock("@/components/auth/TurnstileChallenge", async () => {
  const React = await import("react");
  let solved = 0;
  return {
    TurnstileChallenge: ({ onTokenChange }: { onTokenChange: (token: string | null) => void }) => {
      React.useEffect(() => () => onTokenChange(null), [onTokenChange]);
      return React.createElement(
        "button",
        { type: "button", onClick: () => onTokenChange(`token-${(solved += 1)}`) },
        "Security check",
      );
    },
  };
});
vi.mock("@/lib/ops-client-api", async (original) => ({
  ...(await original<typeof import("@/lib/ops-client-api")>()),
  requestOpsLoginOtp: mocks.requestOpsLoginOtp,
  listOpsInvitesClient: async () => ({ items: [] }),
  listAdminInvitesClient: mocks.listAdminInvites,
}));
vi.mock("@/components/ops/OpsSessionProvider", () => ({ useOpsCanWrite: () => true }));
vi.mock("@/lib/ops-setup-api", async (original) => ({
  ...(await original<typeof import("@/lib/ops-setup-api")>()),
  sendOpsSetupOtp: mocks.sendOpsSetupOtp,
}));
vi.mock("@/lib/admin-setup-api", () => ({
  sendAdminSetupOtp: mocks.sendAdminSetupOtp,
  consumeAdminInvite: vi.fn(),
}));
vi.mock("@/lib/admin-auth-api", () => ({
  getAdminOtpChannelConfig: async () => ({ channel: "sms" }),
  requestAdminLoginOtp: mocks.requestAdminLoginOtp,
}));
vi.mock("@/components/ops/OpsPermissionMatrix", () => ({
  OpsPermissionMatrix: ({ value }: { value: string[] }) => {
    mocks.matrixValue(value);
    return null;
  },
}));

vi.mock("@/components/ui/sheet", () => {
  const Part = ({ children }: { children: React.ReactNode }) => children;
  return { Sheet: Part, SheetContent: Part, SheetBody: Part, SheetDescription: Part, SheetFooter: Part, SheetHeader: Part, SheetTitle: Part };
});

vi.mock("@/components/ui/tabs", () => {
  const Part = ({ children }: { children: React.ReactNode }) => children;
  return { Tabs: Part, TabsContent: Part, TabsList: Part, TabsTrigger: Part };
});

Object.assign(globalThis, { HTMLElement: (window as unknown as { HTMLElement: unknown }).HTMLElement });
Object.assign(window, {
  setInterval: (run: () => void, ms?: number) => setInterval(run, ms),
  clearInterval: (id: number) => clearInterval(id),
});

type PageNode = {
  nodeName: string;
  textContent: string;
  props: Record<string, unknown>;
  all: () => PageNode[];
};

/** `mount`, plus the elements themselves for controls that are not labelled by a wrapping label. */
async function open<P extends object>(component: ComponentType<P>, props: P) {
  let root: PageNode | null = null;
  const page = await mount(
    () =>
      createElement(
        "div",
        { ref: (node: unknown) => { if (node) root = node as PageNode; } },
        createElement(component, props),
      ),
    {},
  );
  const byId = (id: string) => {
    const node = root?.all().find((item) => item.props.id === id);
    if (!node) throw new Error(`Not on the page: #${id}`);
    return node;
  };
  const fill = async (id: string, value: string) => {
    await act(async () => {
      const target = { value, name: byId(id).props.name, id };
      await (byId(id).props.onChange as (event: unknown) => unknown)({ target, type: "change", currentTarget: target, nativeEvent: {} });
    });
    await settle();
  };
  /** Press the form's own button, unless it is disabled. */
  const submit = async (text: string) => {
    if (page.button(text).props.disabled) return;
    const form = root?.all().find((item) => item.nodeName === "FORM");
    await act(async () => {
      await (form?.props.onSubmit as (event: unknown) => unknown)({ preventDefault: () => undefined, persist: () => undefined });
    });
    await settle();
  };
  return { ...page, byId, fill, submit };
}

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

beforeEach(() => {
  for (const mock of Object.values(mocks)) if ("mockReset" in mock) mock.mockReset();
});

describe("ops sign-in", () => {
  it("shows a new security check on the code step, so another code can be sent", async () => {
    mocks.requestOpsLoginOtp.mockImplementation(async () => ({ message: "ok", expiresAt: inMinutes(5) }));
    const page = await open(OpsLoginPage, {});
    await page.fill("ops-login-email", "operator@example.com");
    await page.click("Security check");
    await page.submit("Email me a code");
    expect(mocks.requestOpsLoginOtp).toHaveBeenCalledTimes(1);

    expect(page.hasButton("Security check")).toBe(true);
    expect(page.button("Send a new code").props.disabled).toBe(true);
    await page.click("Security check");
    await page.click("Send a new code");
    expect(mocks.requestOpsLoginOtp).toHaveBeenCalledTimes(2);
    const tokens = mocks.requestOpsLoginOtp.mock.calls.map(([body]) => body.turnstileToken);
    expect(new Set(tokens).size).toBe(2);
    // A token works once: the next code needs a new check.
    expect(page.button("Send a new code").props.disabled).toBe(true);

    // Signing in with the code does not wait for the check.
    await page.fill("ops-login-otp", "123456");
    expect(page.button("Sign in").props.disabled).toBeFalsy();
    await page.unmount();
  });
});

describe("ops account setup", () => {
  it("can send a new code, and says how long a code works", async () => {
    mocks.sendOpsSetupOtp.mockImplementation(async () => ({ message: "ok", expiresAt: inMinutes(10) }));
    const page = await open(OpsSetupForm, { token: "invite-token" });
    await page.fill("setup-name", "Asha Rao");
    await page.submit("Email me a code");
    expect(page.text()).toContain("It expires in");

    await page.fill("setup-otp", "111111");
    await page.click("Send a new code");
    expect(mocks.sendOpsSetupOtp).toHaveBeenCalledTimes(2);
    expect(mocks.sendOpsSetupOtp.mock.calls[1]).toEqual(mocks.sendOpsSetupOtp.mock.calls[0]);
    expect(page.byId("setup-otp").props.value).toBe("");
    await page.unmount();
  });

  it("offers a new code when the code, not the invite, has run out", async () => {
    mocks.sendOpsSetupOtp.mockReset();
    mocks.sendOpsSetupOtp.mockImplementation(async () => ({ message: "ok", expiresAt: inMinutes(-1) }));
    const page = await open(OpsSetupForm, { token: "invite-token" });
    await page.fill("setup-name", "Asha Rao");
    await page.submit("Email me a code");
    expect(page.text()).toContain("This code has expired");
    expect(page.text()).not.toContain("Ask for a new invite");
    await page.click("Send a new code");
    expect(mocks.sendOpsSetupOtp).toHaveBeenCalledTimes(2);
    await page.unmount();
  });
});

describe("admin sign-in", () => {
  it("asks for a fresh security check after a refused attempt, which used the old one up", async () => {
    mocks.requestAdminLoginOtp.mockRejectedValue(new Error("busy"));
    const page = await open(AdminLoginForm, { onSuccess: () => undefined });
    await page.fill("admin-email", "owner@example.com");
    await page.fill("admin-password", "long-password");
    await page.click("Security check");
    await page.submit("Send login code");
    expect(mocks.requestAdminLoginOtp).toHaveBeenCalledTimes(1);

    await page.submit("Send login code");
    expect(mocks.requestAdminLoginOtp).toHaveBeenCalledTimes(1);

    await page.click("Security check");
    await page.submit("Send login code");
    expect(mocks.requestAdminLoginOtp).toHaveBeenCalledTimes(2);
    expect(mocks.requestAdminLoginOtp.mock.calls[1]?.[0]).not.toEqual(mocks.requestAdminLoginOtp.mock.calls[0]?.[0]);
    await page.unmount();
  });
});

describe("admin account setup", () => {
  it("names the email as the place of the code and never requires a phone", async () => {
    mocks.sendAdminSetupOtp.mockImplementation(async () => ({ message: "ok", expiresAt: inMinutes(10) }));
    const page = await open(AdminSetupForm, { token: "invite-token" });
    expect(page.text()).toContain("OTP via email");
    expect(page.text()).toContain("Phone (optional)");
    await page.type("Full name", "Asha Rao");
    await page.type("Password", "long-password");
    await page.click("Send OTP");
    expect(mocks.sendAdminSetupOtp).toHaveBeenCalledTimes(1);
    expect(page.text()).toContain("sent to your email");
    await page.unmount();
  });

  it("counts down at normal speed after another code is sent", async () => {
    vi.useFakeTimers();
    try {
      mocks.sendAdminSetupOtp.mockImplementation(async () => ({ message: "ok", expiresAt: inMinutes(10) }));
      const page = await open(AdminSetupForm, { token: "invite-token" });
      await page.type("Full name", "Asha Rao");
      await page.type("Phone", "+919876543210");
      await page.type("Password", "long-password");
      await page.click("Send OTP");
      for (let i = 0; i < 61; i += 1) await act(async () => vi.advanceTimersByTime(1000));
      await page.click("Resend OTP");
      expect(page.text()).toContain("Expires in 10:00");
      expect(page.text()).toContain("Resend in 60s");
      for (let i = 0; i < 10; i += 1) await act(async () => vi.advanceTimersByTime(1000));
      expect(page.text()).toContain("Expires in 9:50");
      expect(page.text()).toContain("Resend in 50s");
      await page.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("an invite link that no longer works (K6-3)", () => {
  const cases = [
    ["TOKEN_EXPIRED", 401, "This invite has expired. Ask for a new one."],
    ["NOT_FOUND", 404, "This invite link is not valid or was already used. If you already set up your account, sign in."],
  ] as const;

  it.each(cases)("admin setup, %s", async (code, status, text) => {
    mocks.sendAdminSetupOtp.mockRejectedValue(new ApiError(code, "x", status));
    const page = await open(AdminSetupForm, { token: "invite-token" });
    await page.type("Full name", "Asha Rao");
    await page.type("Password", "long-password");
    await page.click("Send OTP");
    expect(page.text()).toContain(text);
    await page.unmount();
  });

  it.each(cases)("ops setup, %s", async (code, status, text) => {
    mocks.sendOpsSetupOtp.mockRejectedValue(new ApiError(code, "x", status));
    const page = await open(OpsSetupForm, { token: "invite-token" });
    await page.fill("setup-name", "Asha Rao");
    await page.submit("Email me a code");
    expect(page.text()).toContain(text);
    await page.unmount();
  });
});

describe("on a device whose clock is wrong (N6-6)", () => {
  // The device is 11 minutes ahead of the server.
  const serverInMinutes = (minutes: number) => inMinutes(minutes - 11);
  beforeEach(() => {
    mocks.clock.offsetMs = -11 * 60_000;
    return () => {
      mocks.clock.offsetMs = 0;
    };
  });

  it("does not call a fresh admin setup code expired", async () => {
    mocks.sendAdminSetupOtp.mockImplementation(async () => ({ message: "ok", expiresAt: serverInMinutes(5) }));
    const page = await open(AdminSetupForm, { token: "invite-token" });
    await page.type("Full name", "Asha Rao");
    await page.type("Password", "long-password");
    await page.click("Send OTP");
    expect(page.text()).toMatch(/Expires in (5:00|4:5\d)/);
    await page.unmount();
  });

  it("shows an open invite as open, with its Revoke button", async () => {
    const invite = {
      inviteName: "Asha Rao",
      inviteEmail: "asha@example.com",
      status: "EMAIL_SENT",
      permissions: [],
      createdAt: serverInMinutes(-2),
    };
    mocks.listAdminInvites.mockResolvedValue({
      items: [{ ...invite, id: "i1", expiresAt: serverInMinutes(8.5) }],
    });
    const page = await open(OpsInvitesPanel, { initialInvite: "admin" as const });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    await settle();
    expect(page.text()).toContain("8m left");
    expect(page.hasButton("Revoke")).toBe(true);
    expect(page.text()).not.toContain("Expired");

    mocks.listAdminInvites.mockResolvedValue({ items: [{ ...invite, id: "i2", expiresAt: serverInMinutes(-1) }] });
    await page.unmount();
    const later = await open(OpsInvitesPanel, { initialInvite: "admin" as const });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    await settle();
    expect(later.text()).toContain("Expired");
    expect(later.text()).toContain("Sent 2 min ago");
    expect(later.hasButton("Revoke")).toBe(false);
    await later.unmount();
  });
});

describe("merchant admin invite", () => {
  it("preselects the dashboard, the first screen after sign-in", async () => {
    const page = await open(OpsAdminInviteForm, { onCreated: vi.fn(), onCancel: vi.fn() });
    expect(mocks.matrixValue.mock.calls[0][0]).toContain("dashboard:read");
    await page.unmount();
  });
});

describe("ops config field", () => {
  const field = (storedMasked: string | null) =>
    ({
      key: "SMS_PROVIDER",
      label: "SMS provider",
      inputKind: "text",
      present: Boolean(storedMasked),
      storedMasked,
      storedPlaintext: storedMasked,
    }) as unknown as OpsConfigFieldDefinition;
  const show = (storedMasked: string | null, entry: OpsConfigDraftEntry, onClear = vi.fn()) =>
    open(OpsConfigFieldRow, {
      field: field(storedMasked),
      entry,
      canWrite: true,
      onChange: vi.fn(),
      onClear,
      onUndo: vi.fn(),
    });
  const emptied = { value: "", touched: true, cleared: false };

  it("says how to remove a saved value once the field is emptied, with the button at hand", async () => {
    const onClear = vi.fn();
    const page = await show("msg91", emptied, onClear);
    expect(page.text()).toContain("Use the bin icon to remove this value");
    expect(page.text()).not.toContain("Edited");
    await page.click("Remove saved value for SMS provider");
    expect(onClear).toHaveBeenCalledWith("SMS_PROVIDER");
    expect(page.button("Undo changes to SMS provider")).toBeTruthy();
  });

  it("does not call an empty field edited when nothing is saved", async () => {
    const page = await show(null, emptied);
    expect(page.text()).toContain("Not set");
    expect(page.text()).not.toContain("Edited");
  });

  it("still marks a changed value and a value to be removed", async () => {
    expect((await show("msg91", { value: "noop", touched: true, cleared: false })).text()).toContain("Edited — not saved");
    expect((await show("msg91", { value: "", touched: true, cleared: true })).text()).toContain("Will be removed");
  });
});
