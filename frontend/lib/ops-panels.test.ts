import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import { OpsDeadLettersPanel } from "@/components/ops/OpsDeadLettersPanel";
import { OpsLoadShedPanel } from "@/components/ops/OpsLoadShedPanel";
import { OpsSessionProvider } from "@/components/ops/OpsSessionProvider";
import { OpsSystemPanel } from "@/components/ops/OpsSystemPanel";
import { Panel, StickyActions } from "@/components/ui/console";
import { ApiError } from "@/lib/api";
import type { OpsLoadShedStatus, OpsSession } from "@/lib/ops-client-api";

const mocks = vi.hoisted(() => ({
  overview: vi.fn(),
  deadLetters: vi.fn(),
  replay: vi.fn(),
  confirm: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
const router = vi.hoisted(() => ({ replace: () => undefined, push: () => undefined }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("@/lib/toast", () => ({ toast: mocks.toast }));
vi.mock("@/components/ui/confirm-dialog", () => ({ useConfirm: () => ({ confirm: mocks.confirm, confirmDialog: null }) }));
vi.mock("@/components/ops/OpsServiceHealthPanel", () => ({ OpsServiceHealthPanel: () => null }));
vi.mock("@/components/ops/OpsOtpDialog", () => ({ OpsOtpDialog: () => null }));
vi.mock("@/lib/ops-client-api", async (original) => ({
  ...(await original<typeof import("@/lib/ops-client-api")>()),
  getOpsOverviewClient: mocks.overview,
  getOpsDeadLettersClient: mocks.deadLetters,
  replayOpsDeadLetterClient: mocks.replay,
}));

const session = { permissions: ["ops:read", "ops:write"] } as unknown as OpsSession;
const refreshLoadShed = vi.fn(async () => undefined);

async function open(component: () => React.ReactNode, state: { loadShed?: OpsLoadShedStatus | null; loadShedError?: string | null } = {}) {
  const page = await mount(
    (props: typeof state) =>
      OpsSessionProvider({
        session,
        refreshLoadShed,
        loadShed: props.loadShed ?? null,
        loadShedError: props.loadShedError ?? null,
        children: createElement(component),
      }),
    state,
  );
  // The panels start their first request from a timer.
  await new Promise((resolve) => setTimeout(resolve, 10));
  await settle();
  return page;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.confirm.mockResolvedValue({ reason: "" });
});

describe("ops pages without their data (B5-8)", () => {
  const down = new ApiError("INTERNAL_ERROR", "Something went wrong. Please try again later.", 500);

  it("Restart does not say that every setting is live, and loads again on request", async () => {
    mocks.overview.mockRejectedValueOnce(down);
    const page = await open(OpsSystemPanel);
    expect(page.text()).not.toContain("already uses every saved setting");
    expect(page.text()).toContain("Couldn't load this");

    mocks.overview.mockResolvedValue({ config: { restartPendingKeys: [] } });
    await page.click("Try again");
    expect(page.text()).toContain("already uses every saved setting");
    expect(page.text()).not.toContain("Couldn't load this");
  });

  it("Traffic mode says so, can try again, and has no mode chosen", async () => {
    const page = await open(OpsLoadShedPanel, { loadShedError: "Something went wrong." });
    expect(page.text()).toContain("Couldn't load this");
    expect(page.field("Normal").props.checked).toBe(false);
    expect(page.button("Choose a mode").props.disabled).toBe(true);
    await page.click("Try again");
    expect(refreshLoadShed).toHaveBeenCalledTimes(1);
  });

  it("Traffic mode keeps the known mode on screen when only a later check fails", async () => {
    const loadShed = { mode: "reduced", phase: null, activatedAt: null, reason: null } as unknown as OpsLoadShedStatus;
    const page = await open(OpsLoadShedPanel, { loadShed, loadShedError: "Something went wrong." });
    expect(page.text()).not.toContain("Couldn't load this");
    expect(page.field("Reduced").props.checked).toBe(true);
  });
});

describe("jobs that gave up (B5-10)", () => {
  const entry = {
    id: "7", sourceQueue: "shipping", jobName: "create-shipment", jobId: "outbox-399eef1e", errorMessage: "No courier",
    failedAt: "2026-12-22T10:00:00.000Z", status: "REPLAYABLE", note: null, orderNumber: "ORD-1001",
  };
  const list = () => createElement(OpsDeadLettersPanel, { onReplayed: () => undefined });

  it("names the order in the list, in the question and in a message that is always in view", async () => {
    mocks.deadLetters.mockResolvedValue({ items: [entry], page: 1, limit: 20, total: 1 });
    mocks.replay.mockResolvedValue({ jobName: "create-shipment" });
    const page = await open(list);
    expect(page.text()).toContain("Order ORD-1001");
    await page.click("Replay");
    expect(mocks.confirm.mock.calls[0]![0].description).toContain("ORD-1001");
    expect(mocks.toast.success).toHaveBeenCalledWith(expect.stringContaining("ORD-1001"));
  });

  it("stays on its page while a replay runs, which then loads that page again (P6-4)", async () => {
    mocks.deadLetters.mockResolvedValue({ items: [entry], page: 1, limit: 20, total: 60 });
    let answer: (value: unknown) => void = () => undefined;
    mocks.replay.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const page = await open(list);
    await page.click("Replay");
    expect(page.button("Next page").props.disabled).toBe(true);
    await act(async () => answer({ jobName: "create-shipment" }));
    await settle();
    expect(page.button("Next page").props.disabled).toBe(false);
  });

  it("shows a refusal the same way", async () => {
    mocks.deadLetters.mockResolvedValue({ items: [{ ...entry, orderNumber: null }], page: 1, limit: 20, total: 1 });
    mocks.replay.mockRejectedValue(new ApiError("CONFLICT", "A later attempt already completed this job.", 409));
    const page = await open(list);
    expect(page.text()).not.toContain("Order ");
    await page.click("Replay");
    expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringContaining("A later attempt already completed this job."), expect.anything());
  });
});

describe("Panel (B5-3)", () => {
  it("cuts its corners without becoming the scroll box of a sticky button bar inside it", () => {
    const className = /class="([^"]*)"/.exec(renderToStaticMarkup(createElement(Panel, null, "x")))![1]!.split(" ");
    expect(className).toContain("overflow-clip");
    expect(className).not.toContain("overflow-hidden");
  });

  it("the button bar leaves no gap for a tab bar: the scrolling page already ends above it", () => {
    const className = /class="([^"]*)"/.exec(renderToStaticMarkup(createElement(StickyActions, null, "x")))![1]!;
    expect(className).toContain("-bottom-5");
    expect(className).not.toContain("bottom-14");
  });
});
