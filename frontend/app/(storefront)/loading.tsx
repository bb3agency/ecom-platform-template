import { Skeleton } from "@/components/ui/skeleton";

/** Home page: hero, then a product row. */
export default function StorefrontLoading() {
  return (
    <div className="flex flex-col" role="status" aria-label="Loading">
      <Skeleton className="h-96 w-full rounded-none md:h-128" />
      <div className="mx-auto w-full max-w-screen-2xl px-4 py-16 sm:px-6 lg:px-8">
        <Skeleton className="mb-10 h-10 w-2/3 max-w-md" />
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="aspect-3/4 w-full rounded-2xl" />
          ))}
        </div>
      </div>
    </div>
  );
}
