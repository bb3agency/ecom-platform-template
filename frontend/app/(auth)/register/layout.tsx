import type { ReactNode } from "react";

/** The page is a client component, which cannot set its own title. */
export const metadata = { title: "Create account" };

export default function RegisterLayout({ children }: { children: ReactNode }) {
  return children;
}
