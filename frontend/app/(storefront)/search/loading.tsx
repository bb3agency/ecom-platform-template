import { ProductCardSkeleton } from "@/components/product/ProductCardSkeleton";
import { Skeleton } from "@/components/ui/skeleton";

export default function SearchLoading() {
  return (
    <div className="flex min-h-screen flex-col pb-16" role="status" aria-label="Loading">
      <div className="flex flex-col items-center gap-4 bg-muted/50 px-4 py-8 md:py-20">
        <Skeleton className="h-10 w-72 max-w-full" />
        <Skeleton className="h-4 w-32" />
      </div>
      <div className="mx-auto w-full max-w-screen-2xl px-4 pt-12 lg:px-8">
        <Skeleton className="mx-auto mb-10 h-16 w-full max-w-2xl rounded-2xl" />
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <ProductCardSkeleton key={i} />
          ))}
        </div>
      </div>
    </div>
  );
}
