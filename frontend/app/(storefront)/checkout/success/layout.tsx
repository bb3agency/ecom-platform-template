import type { ReactNode } from "react";

/** The page is a client component, which cannot set its own title. */
export const metadata = { title: "Your order" };

export default function CheckoutSuccessLayout({ children }: { children: ReactNode }) {
  return children;
}
