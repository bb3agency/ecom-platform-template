"use client";

import { useEffect, useRef, type KeyboardEvent } from "react";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Keyboard behaviour of a hand-built modal panel: Tab stays inside `panelRef` (attach
 * `trapFocus` to `onKeyDown`), and closing hands focus back to whatever opened it.
 * New dialogs should use `components/ui/sheet` or `dialog`, which do this themselves.
 */
export function useModalFocus<T extends HTMLElement>(open: boolean) {
  const panelRef = useRef<T>(null);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, [open]);

  function trapFocus(event: KeyboardEvent) {
    const panel = panelRef.current;
    if (event.key !== "Tab" || !panel) return;
    const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (!panel.contains(active)) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return { panelRef, trapFocus };
}
