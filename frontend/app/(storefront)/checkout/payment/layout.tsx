import type { ReactNode } from "react";

/** The page is a client component, which cannot set its own title. */
export const metadata = { title: "Payment" };

export default function CheckoutPaymentLayout({ children }: { children: ReactNode }) {
  return children;
}
