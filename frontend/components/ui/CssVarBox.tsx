"use client";

import type { HTMLAttributes } from "react";
import { useCssVars, type CssVarMap } from "@/hooks/use-css-vars";

interface CssVarBoxProps extends HTMLAttributes<HTMLDivElement> {
  /** Custom properties to apply via CSSOM — never as an inline `style` attribute. */
  vars: CssVarMap;
}

/**
 * A `<div>` whose dynamic values arrive as CSS custom properties instead of an
 * inline `style` attribute, so it survives `style-src 'self'` (see
 * `hooks/use-css-vars.ts` for the full reasoning). Use inside `.map()` callbacks,
 * where a hook cannot be called directly.
 */
export function CssVarBox({ vars, ...rest }: CssVarBoxProps) {
  const ref = useCssVars<HTMLDivElement>(vars);
  return <div ref={ref} {...rest} />;
}

interface CssVarSpanProps extends HTMLAttributes<HTMLSpanElement> {
  vars: CssVarMap;
}

/** `CssVarBox`, rendered as a `<span>` for inline/flow contexts. */
export function CssVarSpan({ vars, ...rest }: CssVarSpanProps) {
  const ref = useCssVars<HTMLSpanElement>(vars);
  return <span ref={ref} {...rest} />;
}
