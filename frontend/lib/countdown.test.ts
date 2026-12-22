import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCountdown } from "@/lib/countdown";

describe("createCountdown", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  it("ticks once a second after a restart, never twice", () => {
    const ticks: number[] = [];
    const countdown = createCountdown((s) => ticks.push(s));
    countdown.start(Date.now() + 300_000);
    vi.advanceTimersByTime(60_000);
    ticks.length = 0;
    countdown.start(Date.now() + 300_000); // resend
    vi.advanceTimersByTime(3_000);
    expect(ticks).toEqual([300, 299, 298, 297]);
  });

  it("stops at zero and when told to", () => {
    const onTick = vi.fn();
    const countdown = createCountdown(onTick);
    countdown.start(Date.now() + 2_000);
    vi.advanceTimersByTime(10_000);
    expect(onTick.mock.calls.flat()).toEqual([2, 1, 0]);
    countdown.start(Date.now() + 60_000);
    countdown.stop();
    onTick.mockClear();
    vi.advanceTimersByTime(5_000);
    expect(onTick).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
