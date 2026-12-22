"use client";

import { useEffect, useState, type ReactElement } from "react";
import { ResponsiveContainer } from "recharts";
import { cn } from "@/lib/utils";
import { CssVarBox } from "@/components/ui/CssVarBox";

interface AdminResponsiveContainerProps {
  height: number | `${number}%`;
  /** Defaults to 100%. Use a fixed number for donut charts. */
  width?: number | `${number}%`;
  className?: string;
  children: ReactElement;
}

/**
 * Recharts measures its parent on mount. In flex/grid admin layouts the first
 * pass can be 0×0 (−1×−1), which spams the console. Mount after layout and
 * set minWidth={0} per Recharts guidance.
 */
export function AdminResponsiveContainer({
  height,
  width = "100%",
  className,
  children,
}: AdminResponsiveContainerProps) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setReady(true);
  }, []);

  return (
    <CssVarBox
      className={cn("var-box min-w-0", className)}
      vars={{
        "--var-height": typeof height === "number" ? `${height}px` : height,
        "--var-width": typeof width === "number" ? `${width}px` : "100%",
      }}
    >
      {ready ? (
        <ResponsiveContainer width={width} height={height} minWidth={0} debounce={50}>
          {children}
        </ResponsiveContainer>
      ) : null}
    </CssVarBox>
  );
}
