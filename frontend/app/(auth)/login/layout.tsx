import type { ReactNode } from "react";

/** The page is a client component, which cannot set its own title. */
export const metadata = { title: "Sign in" };

export default function LoginLayout({ children }: { children: ReactNode }) {
  return children;
}
