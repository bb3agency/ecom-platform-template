import { Skeleton } from "@/components/ui/skeleton";

/** Same frame as the checkout page: heading, form sections, order summary. */
export default function CheckoutLoading() {
  return (
    <div className="min-h-screen bg-muted/40" role="status" aria-label="Loading checkout">
      <div className="mx-auto w-full max-w-6xl px-4 pb-10 pt-5 sm:pt-8 lg:px-8">
        <Skeleton className="mb-2 h-4 w-24" />
        <Skeleton className="mb-5 h-9 w-44 sm:mb-8" />
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="grid content-start gap-6 lg:col-span-2">
            <Skeleton className="h-72 w-full rounded-2xl" />
            <Skeleton className="h-44 w-full rounded-2xl" />
          </div>
          <Skeleton className="h-80 w-full rounded-2xl" />
        </div>
      </div>
    </div>
  );
}
