import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPollLoop } from "@/lib/poll-loop";

describe("createPollLoop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A task that takes `ms`, recording how many runs overlap. */
  function slowTask(ms: number, next: number | null) {
    const stats = { calls: 0, active: 0, maxActive: 0 };
    const task = async () => {
      stats.calls += 1;
      stats.active += 1;
      stats.maxActive = Math.max(stats.maxActive, stats.active);
      await new Promise((resolve) => setTimeout(resolve, ms));
      stats.active -= 1;
      return next;
    };
    return { stats, task };
  }

  it("never overlaps polls when a request is slower than the interval", async () => {
    const { stats, task } = slowTask(25_000, 10_000);
    const loop = createPollLoop(task);
    void loop.runNow();
    await vi.advanceTimersByTimeAsync(100_000);
    expect(stats.maxActive).toBe(1);
    expect(stats.calls).toBe(3); // at 0s, 35s, 70s
    loop.stop();
  });

  it("does not start a second chain when focus events arrive mid-request", async () => {
    const { stats, task } = slowTask(1_000, 10_000);
    const loop = createPollLoop(task);
    void loop.runNow();
    for (let i = 0; i < 5; i += 1) loop.runIfIdle();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stats.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(33_000);
    expect(stats.calls).toBe(4); // one chain: every 11s
    loop.stop();
  });

  it("keeps one chain after a manual run during a poll", async () => {
    const { stats, task } = slowTask(1_000, 10_000);
    const loop = createPollLoop(task);
    void loop.runNow();
    void loop.runNow();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stats.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(stats.calls).toBe(3);
    loop.stop();
  });

  it("stops: no further runs, not even from a run in flight", async () => {
    const { stats, task } = slowTask(1_000, 10_000);
    const loop = createPollLoop(task);
    void loop.runNow();
    loop.stop();
    loop.runIfIdle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stats.calls).toBe(1);
  });

  it("runs once when the task asks for no further polling", async () => {
    const { stats, task } = slowTask(10, null);
    void createPollLoop(task).runNow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stats.calls).toBe(1);
  });
});
