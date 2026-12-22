import { describe, expect, it, vi } from "vitest";
import { createRequestSequence, runLatest } from "@/lib/request-sequence";

describe("createRequestSequence", () => {
  it("treats only the most recent ticket as current", () => {
    const seq = createRequestSequence();
    const first = seq.begin();
    const second = seq.begin();
    expect(seq.isLatest(first)).toBe(false);
    expect(seq.isLatest(second)).toBe(true);
  });

  it("drops an older response that resolves after a newer one", async () => {
    const seq = createRequestSequence();
    const shown: string[] = [];
    const load = async (label: string, delayMs: number) => {
      const ticket = seq.begin();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (seq.isLatest(ticket)) shown.push(label);
    };
    // Page 3 of the new filter is slow; page 1 (after the reset) is fast.
    await Promise.all([load("page-3", 30), load("page-1", 5)]);
    expect(shown).toEqual(["page-1"]);
  });

  it("keeps separate sequences independent", () => {
    const a = createRequestSequence();
    const b = createRequestSequence();
    const ticketA = a.begin();
    b.begin();
    b.begin();
    expect(a.isLatest(ticketA)).toBe(true);
  });
});

describe("runLatest", () => {
  const after = <T>(ms: number, value: T) =>
    new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
  const failAfter = (ms: number) =>
    new Promise<string>((_, reject) => setTimeout(() => reject(new Error("late")), ms));

  function screen() {
    const state = { rows: "", error: false, loading: true };
    return {
      state,
      handlers: {
        success: (value: string) => {
          state.rows = value;
          state.error = false;
        },
        error: () => {
          state.error = true;
        },
        settled: () => {
          state.loading = false;
        },
      },
    };
  }

  it("shows the newest filter's rows when the older response lands last", async () => {
    const seq = createRequestSequence();
    const { state, handlers } = screen();
    await Promise.all([
      runLatest(seq, () => after(30, "old filter"), handlers),
      runLatest(seq, () => after(5, "new filter"), handlers),
    ]);
    expect(state).toEqual({ rows: "new filter", error: false, loading: false });
  });

  it("ignores an older failure, and keeps loading until the newest request ends", async () => {
    const seq = createRequestSequence();
    const { state, handlers } = screen();
    const older = runLatest(seq, () => failAfter(5), handlers);
    const newer = runLatest(seq, () => after(30, "rows"), handlers);
    await older;
    expect(state).toEqual({ rows: "", error: false, loading: true });
    await newer;
    expect(state).toEqual({ rows: "rows", error: false, loading: false });
  });

  it("reports the latest request's own failure", async () => {
    const error = vi.fn();
    const settled = vi.fn();
    await runLatest(createRequestSequence(), () => failAfter(1), { success: vi.fn(), error, settled });
    expect(error).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledTimes(1);
  });
});
