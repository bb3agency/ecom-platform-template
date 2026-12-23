import type { ReactNode } from "react";

/** The page is a client component, which cannot set its own title. */
export const metadata = { title: "My account" };

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return children;
}
