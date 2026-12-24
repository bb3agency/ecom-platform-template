"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useSearchParams } from "next/navigation";

import { quickRange, type DateRange } from "@/components/admin/AdminDateRangePicker";
import { ADMIN_LIST_PAGE_PARAM } from "@/lib/admin-list";
import { localDay } from "@/lib/local-day";
import { replaceAddress } from "@/lib/url-filter-params";

const RANGE_PARAM = "range";
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function isDay(day: string | undefined): day is string {
  // Comparing it back refuses days that do not exist, such as 2026-02-30.
  return day !== undefined && DAY.test(day) && localDay(new Date(`${day}T00:00:00`)) === day;
}

/**
 * A quick range by its name (`all`, `last-30`), which always ends today, or the first and last day
 * as `2026-12-01..2026-12-23`, which stay as they are; null for anything else.
 */
export function parseRangeParam(value: string | null): DateRange | null {
  const quick = quickRange(value);
  if (quick) return quick;
  const [from, to, ...rest] = (value ?? "").split("..");
  return isDay(from) && isDay(to) && from <= to && rest.length === 0 ? { from, to } : null;
}

export function formatRangeParam({ from, to, quick }: DateRange): string {
  return quick ?? `${from}..${to}`;
}

function onDayCheck(check: () => void): () => void {
  const timer = window.setInterval(check, 60_000);
  document.addEventListener("visibilitychange", check);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", check);
  };
}
const currentDay = () => localDay();

/**
 * The date range of a list page, kept in the address (`?range=`) beside the list's filters
 * and page, so Back and a refresh return to the same rows. A new range drops the page number
 * in the same write: the list below never asks for "new range, old page".
 */
export function useAdminDateRange(defaultRange: () => DateRange): [DateRange, (range: DateRange) => void] {
  // A page left open overnight: the ranges that end today move on with the day.
  const today = useSyncExternalStore(onDayCheck, currentDay, currentDay);
  const param = useSearchParams().get(RANGE_PARAM);
  const range = useMemo(
    () => parseRangeParam(param) ?? defaultRange(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the dates depend on the day
    [param, defaultRange, today],
  );

  const setRange = useCallback(
    (next: DateRange) => {
      const url = new URL(window.location.href);
      const initial = defaultRange();
      if (next.quick && next.from === initial.from && next.to === initial.to) url.searchParams.delete(RANGE_PARAM);
      else url.searchParams.set(RANGE_PARAM, formatRangeParam(next));
      url.searchParams.delete(ADMIN_LIST_PAGE_PARAM);
      replaceAddress(`${url.pathname}${url.search}${url.hash}`);
    },
    [defaultRange],
  );

  return [range, setRange];
}
