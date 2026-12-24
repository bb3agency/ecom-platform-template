"use client";

import { useCallback, useEffect, useRef } from "react";

const ACTIVITY_EVENTS = [
  "mousedown",
  "mousemove",
  "keydown",
  "touchstart",
  "wheel",
  "scroll",
  "click",
] as const;

/**
 * All tabs share one session, so they also share the time of the last activity. Storage can be
 * blocked or full; then each tab goes by its own activity.
 */
const LAST_ACTIVITY_KEY = "admin:last-activity";
const SHARE_EVERY_MS = 5_000;

function shareActivity(time: number): void {
  try {
    window.localStorage.setItem(LAST_ACTIVITY_KEY, String(time));
  } catch {
    // This tab's own time still counts.
  }
}

function readSharedActivity(): number {
  try {
    const time = Number(window.localStorage.getItem(LAST_ACTIVITY_KEY));
    // A time in the future comes from a clock that was wrong.
    return time <= Date.now() ? time : 0;
  } catch {
    return 0;
  }
}

interface UseIdleTimeoutOptions {
  /** Time in ms before idle warning is shown (default: 25 min) */
  warningAfterMs?: number;
  /** Time in ms of total idle before auto-logout after warning (default: 5 min) */
  logoutAfterWarningMs?: number;
  /** Called when idle warning should be shown */
  onWarning?: () => void;
  /** Called when the warning is taken back: `keepSession()`, or another tab was used */
  onActive?: () => void;
  /** Called when auto-logout triggers */
  onLogout?: () => void;
  /** Disabled when false */
  enabled?: boolean;
}

/**
 * Returns `keepSession`. While the warning is shown, activity in this tab does not count: the
 * session goes on only when `keepSession()` is called or another tab is used.
 */
export function useIdleTimeout({
  warningAfterMs = 25 * 60 * 1000,
  logoutAfterWarningMs = 5 * 60 * 1000,
  onWarning,
  onActive,
  onLogout,
  enabled = true,
}: UseIdleTimeoutOptions): () => void {
  const recordActivity = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) return;

    let lastActivity = 0;
    let lastShared = 0;
    let warned = false;
    let timer: number | undefined;

    /** Wait until `warningAfterMs` after `since`, the last activity known. */
    const watch = (since: number) => {
      window.clearTimeout(timer);
      if (warned) {
        warned = false;
        onActive?.();
      }
      timer = window.setTimeout(warn, Math.max(0, warningAfterMs - (Date.now() - since)));
    };

    /** Goes back to waiting when any tab was used recently. */
    const usedRecently = () => {
      const latest = Math.max(lastActivity, readSharedActivity());
      if (Date.now() - latest >= warningAfterMs) return false;
      watch(latest);
      return true;
    };

    const warn = () => {
      if (usedRecently()) return;
      warned = true;
      onWarning?.();
      timer = window.setTimeout(() => {
        if (usedRecently()) return;
        warned = false;
        onLogout?.();
      }, logoutAfterWarningMs);
    };

    const record = () => {
      lastActivity = Date.now();
      if (Math.abs(lastActivity - lastShared) >= SHARE_EVERY_MS) {
        lastShared = lastActivity;
        shareActivity(lastActivity);
      }
      watch(lastActivity);
    };
    const handleActivity = () => {
      if (!warned) record();
    };
    /** Another tab has written to the shared storage. */
    const handleStorage = () => {
      if (warned) usedRecently();
    };

    ACTIVITY_EVENTS.forEach((event) => {
      document.addEventListener(event, handleActivity, { passive: true });
    });
    window.addEventListener("storage", handleStorage);
    recordActivity.current = record;
    record();

    return () => {
      recordActivity.current = null;
      window.removeEventListener("storage", handleStorage);
      ACTIVITY_EVENTS.forEach((event) => {
        document.removeEventListener(event, handleActivity);
      });
      window.clearTimeout(timer);
      // Nobody would take the warning back any more.
      if (warned) onActive?.();
    };
  }, [enabled, warningAfterMs, logoutAfterWarningMs, onWarning, onActive, onLogout]);

  return useCallback(() => recordActivity.current?.(), []);
}
