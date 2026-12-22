import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  allTimeRange,
  defaultDateRange,
  prevRange,
  rangeToISO,
  spanDays,
  trendPeriodLabel,
} from "@/components/admin/AdminDateRangePicker";
import { localDay, localDaysBack } from "@/lib/local-day";

describe("quick ranges shortly after midnight in India", () => {
  const originalTz = process.env.TZ;

  beforeEach(() => {
    process.env.TZ = "Asia/Kolkata";
    vi.useFakeTimers();
    // 15 Nov 2026, 02:00 IST — still 14 Nov in UTC.
    vi.setSystemTime(new Date("2026-11-14T20:30:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it("ends the default range today, not yesterday", () => {
    expect(defaultDateRange()).toEqual({ from: "2026-11-09", to: "2026-11-15" });
    const { fromISO, toISO } = rangeToISO("2026-11-15", "2026-11-15");
    const now = Date.now();
    expect(Date.parse(fromISO)).toBeLessThan(now);
    expect(Date.parse(toISO)).toBeGreaterThan(now);
  });

  it("agrees with the all-time range about what today is", () => {
    expect(allTimeRange().to).toBe(defaultDateRange().to);
  });

  it("gives the local day for pickers, exports and file names", () => {
    expect(localDay()).toBe("2026-11-15");
    expect(localDaysBack(0)).toEqual({ from: "2026-11-15", to: "2026-11-15" });
    expect(localDaysBack(30)).toEqual({ from: "2026-10-16", to: "2026-11-15" });
  });
});

describe("AdminDateRangePicker helpers", () => {
  it("defaultDateRange returns a 7-day inclusive window ending today", () => {
    const range = defaultDateRange();
    expect(range.from <= range.to).toBe(true);
    expect(spanDays(range.from, range.to)).toBe(7);
  });

  it("rangeToISO returns an ordered inclusive day window", () => {
    const { fromISO, toISO } = rangeToISO("2026-05-01", "2026-05-07");
    const fromMs = new Date(fromISO).getTime();
    const toMs = new Date(toISO).getTime();
    expect(fromMs).toBeLessThan(toMs);
    expect(spanDays("2026-05-01", "2026-05-07")).toBe(7);
  });

  it("rangeToISO covers whole local days, through the last millisecond", () => {
    const { fromISO, toISO } = rangeToISO("2026-11-01", "2026-11-07");
    expect(fromISO).toBe(new Date(2026, 10, 1, 0, 0, 0, 0).toISOString());
    expect(toISO).toBe(new Date(2026, 10, 7, 23, 59, 59, 999).toISOString());
  });

  it("prevRange is the same-length window of whole local days before `from`", () => {
    const prev = prevRange("2026-11-08", "2026-11-14");
    expect(prev.from).toBe(new Date(2026, 10, 1, 0, 0, 0, 0).toISOString());
    // Includes all of 7 Nov (it used to stop at 7 Nov 00:00, a 6-day window).
    expect(prev.to).toBe(new Date(2026, 10, 7, 23, 59, 59, 999).toISOString());
  });

  it("prevRange for a single day is the whole previous day", () => {
    const prev = prevRange("2026-11-08", "2026-11-08");
    expect(prev.from).toBe(new Date(2026, 10, 7, 0, 0, 0, 0).toISOString());
    expect(prev.to).toBe(new Date(2026, 10, 7, 23, 59, 59, 999).toISOString());
  });

  it("trendPeriodLabel reflects span length", () => {
    expect(trendPeriodLabel("2026-05-01", "2026-05-01")).toBe("vs yesterday");
    expect(trendPeriodLabel("2026-05-01", "2026-05-07")).toBe("vs prev 7 days");
  });
});
