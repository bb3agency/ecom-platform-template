import { Skeleton } from "@/components/ui/skeleton";

export default function CartLoading() {
  return (
    <div className="flex min-h-screen flex-col pb-16" role="status" aria-label="Loading">
      <div className="flex flex-col items-center gap-4 bg-muted/50 px-4 py-10 md:py-16">
        <Skeleton className="h-10 w-64 max-w-full" />
        <Skeleton className="h-4 w-40" />
      </div>
      <div className="mx-auto grid w-full max-w-screen-2xl gap-8 px-4 pt-6 sm:pt-10 lg:grid-cols-3 lg:px-8">
        <div className="grid content-start gap-4 lg:col-span-2">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-32 w-full rounded-2xl" />
          ))}
        </div>
        <Skeleton className="h-72 w-full rounded-2xl" />
      </div>
    </div>
  );
}
