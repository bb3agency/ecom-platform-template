import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import { AdminIdleTimeoutModal } from "@/components/auth/AdminIdleTimeoutModal";
import { ApiError } from "@/lib/api";
import { refreshAccessTokenOnce } from "@/lib/restore-auth-session";
import { useAuthStore } from "@/stores/auth";

const { logoutSession, redirect } = vi.hoisted(() => ({ logoutSession: vi.fn(), redirect: vi.fn() }));
vi.mock("@/lib/auth-api", () => ({ logoutSession }));
vi.mock("@/lib/admin-auth-navigation", () => ({ redirectToAdminLogin: redirect }));
vi.mock("@/lib/restore-auth-session", () => ({
  refreshAccessTokenOnce: vi.fn(),
  resetAuthSessionRestoreCache: vi.fn(),
}));

const MINUTE = 60_000;
const WARNING = "Session Expiring Soon";
const ADMIN_TOKEN = `x.${btoa(JSON.stringify({ sub: "a1", role: "ADMIN", exp: 4102444800 }))}.x`;

/** Open the console in one more tab: what is typed or moved there reaches only that tab. */
async function openTab() {
  const listeners: Array<() => void> = [];
  let otherTabUsed: () => void = () => undefined;
  const windowSpy = vi.spyOn(window, "addEventListener").mockImplementation(((type: string, run: () => void) => {
    if (type === "storage") otherTabUsed = run;
  }) as typeof window.addEventListener);
  const spy = vi.spyOn(document, "addEventListener").mockImplementation(((type: string, run: () => void) => {
    if (type === "keydown") listeners.push(run);
  }) as typeof document.addEventListener);
  const page = await mount(AdminIdleTimeoutModal, {});
  spy.mockRestore();
  windowSpy.mockRestore();
  return {
    ...page,
    /** Something is pressed, typed or moved on the page. */
    use: () => act(async () => listeners.forEach((run) => run())),
    /** The browser tells this tab that another one has written to the shared storage. */
    hearOtherTab: () => act(async () => otherTabUsed()),
  };
}
type Tab = Awaited<ReturnType<typeof openTab>>;
const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
/** Someone works in `tab` once a minute. */
async function work(tab: Tab, minutes: number) {
  for (let i = 0; i < minutes; i += 1) {
    await pass(MINUTE);
    await tab.use();
  }
}

let tabs: Tab[];
const tab = async () => {
  const opened = await openTab();
  tabs.push(opened);
  return opened;
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-01T10:00:00Z") });
  vi.clearAllMocks();
  logoutSession.mockResolvedValue(undefined);
  tabs = [];
  const stored = new Map<string, string>();
  Object.assign(window, {
    setInterval: (run: () => void, ms: number) => setInterval(run, ms),
    clearInterval: (id: number) => clearInterval(id),
  });
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
  });
  useAuthStore.setState({ accessToken: "token" });
});
afterEach(async () => {
  for (const opened of tabs) await opened.unmount();
  vi.useRealTimers();
});

describe("signing out an idle admin", () => {
  it("leaves the session alone while another tab is being used", async () => {
    const idle = await tab();
    const used = await tab();
    await work(used, 60);
    expect(idle.text()).not.toContain(WARNING);
    expect(logoutSession).not.toHaveBeenCalled();
  });

  it("takes the warning back when another tab is used during the countdown", async () => {
    const idle = await tab();
    await pass(26 * MINUTE);
    expect(idle.text()).toContain(WARNING);
    const used = await tab(); // Without a warning of its own: use counts there.
    await used.use();
    await pass(5 * MINUTE);
    expect(idle.text()).not.toContain(WARNING);
    expect(logoutSession).not.toHaveBeenCalled();
  });

  it("takes the warning back as soon as it hears of the other tab (F7-4)", async () => {
    const idle = await tab();
    await pass(26 * MINUTE);
    await idle.hearOtherTab(); // Something else was stored: nobody has used a tab.
    expect(idle.text()).toContain(WARNING);
    await tab();
    await idle.hearOtherTab();
    expect(idle.text()).not.toContain(WARNING);
  });

  it("leaves the warning open when the page is touched, and only its buttons keep the session (F7-4)", async () => {
    const only = await tab();
    await pass(26 * MINUTE);
    await only.use();
    expect(only.text()).toContain(WARNING);
    await pass(5 * MINUTE);
    expect(logoutSession).toHaveBeenCalledTimes(1);
  });

  it("extends the session once with Stay Signed In, and starts the wait again (F7-4)", async () => {
    const only = await tab();
    await pass(26 * MINUTE);
    vi.mocked(refreshAccessTokenOnce).mockResolvedValueOnce({ accessToken: ADMIN_TOKEN } as never);
    await only.use(); // The press itself, before its click.
    await only.click("Stay Signed In");
    expect(refreshAccessTokenOnce).toHaveBeenCalledTimes(1);
    expect(only.text()).not.toContain(WARNING);
    await pass(24 * MINUTE);
    expect(only.text()).not.toContain(WARNING);
    expect(logoutSession).not.toHaveBeenCalled();
    await pass(2 * MINUTE);
    expect(only.text()).toContain(WARNING);
    await pass(5 * MINUTE);
    expect(logoutSession).toHaveBeenCalledTimes(1);
  });

  it("puts the keyboard on Stay Signed In when it opens (F7-4)", async () => {
    await tab();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await pass(26 * MINUTE);
    const focused = focus.mock.contexts.map((element) => (element as HTMLElement).textContent);
    focus.mockRestore();
    expect(focused).toEqual(["Stay Signed In"]);
  });

  it("signs out 30 minutes after the last use of any tab", async () => {
    await tab();
    const used = await tab();
    await work(used, 10);
    await pass(29 * MINUTE);
    expect(logoutSession).not.toHaveBeenCalled();
    await pass(MINUTE + 1000);
    expect(logoutSession).toHaveBeenCalled();
    expect(redirect).toHaveBeenCalled();
    expect(useAuthStore.getState().accessToken).toBeNull();
  });

  it("signs out at once when asked to, although another tab is in use", async () => {
    const idle = await tab();
    const used = await tab();
    await pass(26 * MINUTE);
    await used.use();
    await idle.click("Sign Out Now");
    expect(logoutSession).toHaveBeenCalledTimes(1);
    expect(logoutSession).toHaveBeenCalledWith("token");
  });

  it.each([
    ["the storage property throws", () => { throw new DOMException("denied", "SecurityError"); }],
    ["reading and writing throw", () => ({
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("full"); },
    })],
  ])("goes by this tab alone when %s", async (_name, get) => {
    Object.defineProperty(window, "localStorage", { configurable: true, get });
    const only = await tab();
    await work(only, 40);
    expect(logoutSession).not.toHaveBeenCalled();
    await pass(26 * MINUTE);
    expect(only.text()).toContain(WARNING);
    await pass(5 * MINUTE);
    expect(logoutSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no answer", new TypeError("Failed to fetch")],
    ["a server that is not ready", new ApiError("INTERNAL_ERROR", "x", 503)],
  ])("keeps the warning up when Stay Signed In gets %s, and still signs out at the end (P6-8)", async (_name, error) => {
    const only = await tab();
    await pass(26 * MINUTE);
    vi.mocked(refreshAccessTokenOnce).mockRejectedValueOnce(error);
    await only.click("Stay Signed In");
    expect(only.text()).toContain("Could not reach the server. Try again.");
    expect(only.text()).toContain(WARNING);
    expect(logoutSession).not.toHaveBeenCalled();
    await pass(5 * MINUTE);
    expect(logoutSession).toHaveBeenCalledTimes(1);
  });

  it("signs out when Stay Signed In is refused", async () => {
    const only = await tab();
    await pass(26 * MINUTE);
    vi.mocked(refreshAccessTokenOnce).mockRejectedValueOnce(new ApiError("UNAUTHORISED", "x", 401));
    await only.click("Stay Signed In");
    expect(logoutSession).toHaveBeenCalledTimes(1);
  });

  it("ignores a stored time that lies in the future", async () => {
    await tab();
    window.localStorage.setItem("admin:last-activity", String(Date.now() + 600 * MINUTE));
    await pass(31 * MINUTE);
    expect(logoutSession).toHaveBeenCalledTimes(1);
  });
});
