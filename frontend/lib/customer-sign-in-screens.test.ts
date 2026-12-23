import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import "./test/browser-storage";

const api = vi.hoisted(() => ({
  checkIdentifier: vi.fn(),
  sendOtp: vi.fn(),
  getOtpChannelConfig: vi.fn(),
  verifyOtpAndSignup: vi.fn(),
  requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(),
  requestIdentifierChange: vi.fn(),
  verifyIdentifierChange: vi.fn(),
  query: "",
}));
vi.mock("@/lib/auth-api", () => ({
  checkIdentifier: api.checkIdentifier,
  sendOtp: api.sendOtp,
  getOtpChannelConfig: api.getOtpChannelConfig,
  verifyOtpAndSignup: api.verifyOtpAndSignup,
  requestPasswordReset: api.requestPasswordReset,
  resetPassword: api.resetPassword,
  registerWithEmail: vi.fn(),
  loginWithEmail: vi.fn(),
  verifyOtp: vi.fn(),
}));
vi.mock("@/lib/users-api", () => ({
  requestIdentifierChange: api.requestIdentifierChange,
  verifyIdentifierChange: api.verifyIdentifierChange,
}));
vi.mock("@/lib/post-auth-cart-merge", () => ({ mergeGuestCartAfterAuth: async () => undefined }));
vi.mock("@/hooks/use-auth-turnstile", () => {
  const turnstile = {
    required: false,
    ready: true,
    misconfigured: false,
    siteKey: "",
    widgetKey: 0,
    turnstileField: {},
    onTurnstileTokenChange: () => undefined,
    bumpTurnstileWidget: () => undefined,
    turnstileLoadError: null,
    setTurnstileLoadError: () => undefined,
  };
  return { TURNSTILE_MISCONFIGURED_MESSAGE: "", useAuthTurnstile: () => turnstile };
});
vi.mock("@/components/auth/TurnstileChallenge", () => ({ TurnstileChallenge: () => null }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(api.query),
}));
vi.mock("next/link", async () => {
  const React = await import("react");
  return { default: ({ children, ...props }: Record<string, unknown>) => React.createElement("a", props, children as never) };
});

import LoginPage from "@/app/(auth)/login/page";
import { IdentifierChangeDialog } from "@/components/account/IdentifierChangeDialog";
import { EmailRegisterForm } from "@/components/auth/EmailRegisterForm";
import { ForgotPasswordForm } from "@/components/auth/ForgotPasswordForm";
import { ResetPasswordForm } from "@/components/auth/ResetPasswordForm";
import { SignupPhoneForm } from "@/components/auth/SignupPhoneForm";

const PHONE = "9876543210";
/** Form validation takes longer than the promise turns that mini-dom waits for. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
const open: Array<() => Promise<void>> = [];
async function show<P extends object>(component: Parameters<typeof mount<P>>[0], props: P, anyButton: string) {
  const page = await mount(component, props);
  open.push(page.unmount);
  await settle();
  let top = page.button(anyButton);
  while (top.parentNode) top = top.parentNode;
  const all = () => top.all();
  return {
    ...page,
    /** The error text a screen reader gives with the field, if the field is marked as wrong. */
    errorOf: (name: string) => {
      const input = all().find((n) => n.nodeName === "INPUT" && n.props.name === name)!;
      if (input.props["aria-invalid"] !== true) return null;
      return all().find((n) => n.props.id === input.props["aria-describedby"])?.textContent ?? null;
    },
    /** The texts that are read out when they appear. */
    announced: (role: "alert" | "status") => all().filter((n) => n.props.role === role).map((n) => n.textContent),
    fill: async (name: string, value: string) => {
      const node = all().find((n) => n.nodeName === "INPUT" && n.props.name === name)!;
      await act(async () => (node.props.onChange as (e: unknown) => void)({ target: { name, value }, type: "change" }));
      await settle();
    },
    press: async (text: string) => {
      await page.click(text);
      await settle();
    },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  api.query = "";
  api.checkIdentifier.mockResolvedValue({ exists: true, identifierType: "phone" });
  api.sendOtp.mockResolvedValue({ message: "OTP sent successfully" });
});
afterEach(async () => {
  for (const unmount of open.splice(0)) await unmount();
});

describe("signing in with a mobile number", () => {
  const requestCode = async () => {
    const page = await show(LoginPage, {}, "Continue");
    await page.fill("identifier", PHONE);
    await page.press("Continue");
    expect(page.hasButton("Verify OTP")).toBe(true);
    return page;
  };

  it("says the code went by email when the store sends codes by email", async () => {
    api.getOtpChannelConfig.mockResolvedValue({ channel: "email", availableChannels: ["email"] });
    const page = await requestCode();
    expect(page.text()).toContain("We sent the code to the email address on your account");
    expect(page.text()).not.toContain("OTP sent to");
  });

  it.each([
    ["whatsapp", async () => ({ channel: "whatsapp", availableChannels: ["whatsapp", "email"] })],
    ["email and SMS", async () => ({ channel: "email", availableChannels: ["email", "sms"] })],
    ["unknown channel", async () => Promise.reject(new TypeError("offline"))],
  ])("names the mobile number otherwise (%s)", async (_name, config) => {
    api.getOtpChannelConfig.mockImplementation(config);
    const page = await requestCode();
    expect(page.text()).toContain(`OTP sent to${PHONE}`);
    expect(page.text()).not.toContain("email address on your account");
  });
});

describe("signing in again after changing the email or mobile number", () => {
  it("says why", async () => {
    api.getOtpChannelConfig.mockResolvedValue({ channel: "email", availableChannels: ["email"] });
    const plain = await show(LoginPage, {}, "Continue");
    expect(plain.text()).not.toContain("have been updated");
    api.query = "changed=success";
    const page = await show(LoginPage, {}, "Continue");
    expect(page.text()).toContain("Your sign-in details have been updated");
  });
});

describe("signing up with a mobile number", () => {
  const signup = () => show(SignupPhoneForm, { onSuccess: () => undefined }, "Send OTP");

  it("asks for the email address first when codes go by email, and sends it along", async () => {
    api.getOtpChannelConfig.mockResolvedValue({ channel: "email", availableChannels: ["email"] });
    const page = await signup();
    expect(page.text()).not.toContain("WhatsApp");
    await page.fill("phone", PHONE);
    await page.press("Send OTP");
    expect(api.sendOtp).not.toHaveBeenCalled();
    expect(page.text()).toContain("Enter your email address");

    await page.fill("email", "asha@example.com");
    await page.press("Send OTP");
    expect(api.sendOtp).toHaveBeenCalledExactlyOnceWith({ phone: PHONE, channel: "email", email: "asha@example.com" });
  });

  it("stays as it was when codes go to the phone", async () => {
    api.getOtpChannelConfig.mockResolvedValue({ channel: "whatsapp", availableChannels: ["whatsapp"] });
    const page = await signup();
    expect(page.text()).toContain("A one-time code will be sent via WhatsApp.");
    await page.fill("phone", PHONE);
    await page.press("Send OTP");
    expect(api.sendOtp).toHaveBeenCalledExactlyOnceWith({ phone: PHONE, channel: "whatsapp" });
  });

  it.each([
    [["sms"], "by SMS"],
    [["email", "sms"], "by SMS"],
  ])("names the channel the code comes by (%s)", async (availableChannels, words) => {
    api.getOtpChannelConfig.mockResolvedValue({ channel: availableChannels[0], availableChannels });
    const page = await signup();
    expect(page.text()).toContain(`A one-time code will be sent ${words}.`);
  });

  it("sends a filled-in email address even when the channel is not known", async () => {
    api.getOtpChannelConfig.mockRejectedValue(new TypeError("offline"));
    const page = await signup();
    await page.fill("phone", PHONE);
    await page.fill("email", "asha@example.com");
    await page.press("Send OTP");
    expect(api.sendOtp.mock.calls[0]![0]).toMatchObject({ email: "asha@example.com" });
  });
});

describe("what a screen reader is told", () => {
  beforeEach(() => api.getOtpChannelConfig.mockResolvedValue({ channel: "sms", availableChannels: ["sms"] }));

  it("ties the error to the field when signing in", async () => {
    const page = await show(LoginPage, {}, "Continue");
    expect(page.errorOf("identifier")).toBeNull();
    await page.press("Continue");
    expect(page.errorOf("identifier")).toBe("Enter your mobile number or email");
    await page.fill("identifier", PHONE);
    await page.press("Continue");
    expect(page.announced("status")).toContain("OTP sent successfully");
    await page.press("Verify OTP");
    expect(page.errorOf("otp")).toBeTruthy();
  });

  it("ties the error to the password when signing in", async () => {
    api.checkIdentifier.mockResolvedValue({ exists: true, identifierType: "email" });
    const page = await show(LoginPage, {}, "Continue");
    await page.fill("identifier", "asha@example.com");
    await page.press("Continue");
    await page.press("Sign in");
    expect(page.errorOf("password")).toBeTruthy();
  });

  it.each(["reset", "changed"])("reads out why the customer signs in again (%s)", async (reason) => {
    api.query = `${reason}=success`;
    const page = await show(LoginPage, {}, "Continue");
    expect(page.announced("status")[0]).toContain("sign in");
  });

  it("ties the errors to the fields when registering", async () => {
    const byEmail = await show(EmailRegisterForm, { onSuccess: () => undefined }, "Create account");
    await byEmail.press("Create account");
    for (const name of ["firstName", "lastName", "email", "password"]) expect(byEmail.errorOf(name), name).toBeTruthy();
    await byEmail.fill("phone", "12");
    expect(byEmail.errorOf("phone")).toBeTruthy();

    const byPhone = await show(SignupPhoneForm, { onSuccess: () => undefined }, "Create account");
    await byPhone.press("Create account");
    for (const name of ["phone", "otp"]) expect(byPhone.errorOf(name), name).toBeTruthy();
    await byPhone.fill("email", "asha");
    expect(byPhone.errorOf("email")).toBeTruthy();
    await byPhone.fill("email", "");
    await byPhone.fill("phone", PHONE);
    await byPhone.press("Send OTP");
    expect(byPhone.announced("status")).toContain("OTP sent successfully");
  });

  it("ties the errors to the fields and reads out the result when resetting a password", async () => {
    api.requestPasswordReset.mockResolvedValue({ message: "Reset link sent" });
    const forgot = await show(ForgotPasswordForm, {}, "Send reset link");
    await forgot.press("Send reset link");
    expect(forgot.errorOf("email")).toBeTruthy();
    await forgot.fill("email", "asha@example.com");
    await forgot.press("Send reset link");
    expect(forgot.announced("status")).toContain("Reset link sent");

    api.resetPassword.mockResolvedValue({ message: "Password reset successful" });
    const reset = await show(ResetPasswordForm, { token: "t".repeat(64) }, "Reset password");
    await reset.press("Reset password");
    expect(reset.errorOf("password")).toBeTruthy();
    await reset.fill("password", "Shopper@123");
    await reset.fill("confirmPassword", "Shopper@124");
    expect(reset.errorOf("confirmPassword")).toBeTruthy();
    await reset.fill("confirmPassword", "Shopper@123");
    await reset.press("Reset password");
    expect(reset.announced("status")).toContain("Password reset successful");
  });
});

describe("the window that confirms a changed email or mobile number", () => {
  type Element = HTMLElement & { nodeName: string; props: Record<string, unknown>; all: () => Element[] };
  const keyHandlers = new Set<(event: unknown) => void>();
  const browser = globalThis.document as unknown as Record<string, unknown> & { activeElement: Element | null };
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  const saved = { focus: proto.focus, add: browser.addEventListener, remove: browser.removeEventListener };

  beforeEach(() => {
    keyHandlers.clear();
    // The parts of a browser this window needs and mini-dom leaves out.
    proto.focus = function (this: Element) {
      browser.activeElement = this;
    };
    proto.querySelectorAll = function (this: Element, selector: string) {
      const names = selector.split(",").map((part) => part.trim().split(":")[0]!.toUpperCase());
      return this.all().filter((node) => names.includes(node.nodeName) && !node.props.disabled);
    };
    proto.querySelector = function (this: Element, selector: string) {
      return (this.querySelectorAll(selector) as unknown as Element[])[0] ?? null;
    };
    browser.addEventListener = (type: string, handler: (event: unknown) => void) => {
      if (type === "keydown") keyHandlers.add(handler);
    };
    browser.removeEventListener = (type: string, handler: (event: unknown) => void) => void keyHandlers.delete(handler);
  });
  afterEach(() => {
    proto.focus = saved.focus;
    delete proto.querySelectorAll;
    delete proto.querySelector;
    browser.addEventListener = saved.add;
    browser.removeEventListener = saved.remove;
    browser.activeElement = null;
  });

  const press = async (key: string, shiftKey = false) => {
    let stopped = false;
    await act(async () => keyHandlers.forEach((handle) => handle({ key, shiftKey, preventDefault: () => void (stopped = true) })));
    return stopped;
  };
  const dialog = async (type: "email" | "phone", newValue: string | null) => {
    const onCancel = vi.fn();
    const page = await show(IdentifierChangeDialog, { accessToken: "t", type, newValue, onCancel, onVerified: vi.fn() }, "Cancel");
    let window = page.button("Cancel") as unknown as Element;
    while (window.props.role !== "dialog") window = window.parentNode as unknown as Element;
    return { page, onCancel, window };
  };

  it("reads out a failed request and a wrong code", async () => {
    api.requestIdentifierChange.mockRejectedValueOnce(new Error("x"));
    api.requestIdentifierChange.mockResolvedValue({ currentTargetMasked: "a@x", newTargetMasked: null });
    api.verifyIdentifierChange.mockRejectedValue(new Error("x"));
    const { page } = await dialog("phone", null);
    await page.press("Send codes");
    expect(page.announced("alert")).toHaveLength(1);
    await page.press("Send codes");
    expect(page.announced("alert")).toHaveLength(0);
    await page.type("Code sent to a@x", "123456");
    await page.press("Confirm change");
    expect(page.announced("alert")).toHaveLength(1);
  });

  it("does not promise a code to a mobile number the account does not have", async () => {
    const { page } = await dialog("phone", PHONE);
    expect(page.text()).toContain("your current email or mobile number");
    expect(page.text()).not.toContain("already on your account");
  });

  it("takes the focus, keeps Tab inside and closes on Escape", async () => {
    const { page, onCancel, window } = await dialog("email", "new@example.com");
    expect(window.contains(browser.activeElement)).toBe(true);

    const [cancel, send] = [page.button("Cancel"), page.button("Send codes")] as unknown as Element[];
    send!.focus();
    expect(await press("Tab")).toBe(true);
    expect(browser.activeElement).toBe(cancel);
    expect(await press("Tab", true)).toBe(true);
    expect(browser.activeElement).toBe(send);
    // Focus that got lost (the pressed button went away) comes back into the window.
    browser.activeElement = null;
    expect(await press("Tab")).toBe(true);
    expect(browser.activeElement).toBe(cancel);

    await press("Escape");
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("moves to the code field once the codes were sent, and gives the focus back at the end", async () => {
    const opener = document.createElement("button") as unknown as Element;
    opener.focus();
    api.requestIdentifierChange.mockResolvedValue({ currentTargetMasked: "a@x", newTargetMasked: "b@x" });
    const { page, window } = await dialog("email", "new@example.com");
    const send = page.button("Send codes");
    await act(async () => (send.props.onClick as (event: unknown) => void)({ preventDefault: () => undefined }));
    await settle();
    expect(browser.activeElement?.props.id).toBe("identifier-current-otp");
    expect(window.contains(browser.activeElement)).toBe(true);
    await open.pop()!();
    expect(browser.activeElement).toBe(opener);
  });
});
