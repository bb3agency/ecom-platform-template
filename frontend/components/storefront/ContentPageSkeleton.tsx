import { Skeleton } from "@/components/ui/skeleton";

/** Placeholder for text pages (about, policies): centred banner, then paragraphs. */
export function ContentPageSkeleton() {
  return (
    <div className="flex min-h-screen flex-col pb-16" role="status" aria-label="Loading">
      <div className="flex flex-col items-center gap-4 bg-muted/50 px-4 py-12 md:py-20">
        <Skeleton className="h-10 w-64 max-w-full" />
        <Skeleton className="h-4 w-40" />
      </div>
      <div className="mx-auto grid w-full max-w-4xl gap-8 px-4 pt-12">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="grid gap-3">
            <Skeleton className="h-6 w-48" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ))}
      </div>
    </div>
  );
}
