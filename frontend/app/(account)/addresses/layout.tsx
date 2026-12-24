import type { ReactNode } from "react";

/** The page is a client component, which cannot set its own title. */
export const metadata = { title: "My addresses" };

export default function AddressesLayout({ children }: { children: ReactNode }) {
  return children;
}
