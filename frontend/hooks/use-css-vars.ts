"use client";

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Apply CSS custom properties to an element WITHOUT an inline `style` attribute.
 *
 * Why this exists: the production CSP (`lib/csp.ts`) ships `style-src 'self'`
 * with no `'unsafe-inline'`. Nonces do not apply to HTML attributes, so an
 * inline `style="width:62%"` in server-rendered markup is simply dropped by the
 * browser — and because the attribute is still in the DOM, React hydration sees
 * matching props and never re-applies it. The element stays unstyled forever,
 * silently. That is exactly how progress bars and computed sizes break.
 *
 * `element.style.setProperty()` is a CSSOM mutation, which CSP does not govern,
 * and it runs only on the client — nothing is serialised into the HTML. Pair it
 * with a class that reads the property (see `components/ui/console-theme.css`),
 * e.g. `.var-width { width: var(--var-width, 0%); }`.
 *
 * Values are re-applied after every render (no dependency array): these maps are
 * built inline at call sites, so comparing them would cost more than the handful
 * of `setProperty` calls it saves.
 */
export type CssVarMap = Record<`--${string}`, string | number | null | undefined>;

/** `useLayoutEffect` in the browser, `useEffect` on the server (avoids the SSR warning). */
const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

export function useCssVars<T extends HTMLElement = HTMLElement>(
  vars: CssVarMap,
): RefObject<T | null> {
  const ref = useRef<T>(null);
  const varsRef = useRef(vars);
  varsRef.current = vars;

  useIsomorphicLayoutEffect(() => {
    const element = ref.current;
    if (!element) {
      return;
    }
    for (const [property, value] of Object.entries(varsRef.current)) {
      if (value === null || value === undefined) {
        element.style.removeProperty(property);
      } else {
        element.style.setProperty(property, String(value));
      }
    }
  });

  return ref;
}
