import type { ReactNode } from "react";

/** The page is a client component, which cannot set its own title. */
export const metadata = { title: "Account settings" };

export default function SettingsLayout({ children }: { children: ReactNode }) {
  return children;
}
