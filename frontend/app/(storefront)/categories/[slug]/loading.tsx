import { ProductCardSkeleton } from "@/components/product/ProductCardSkeleton";
import { Skeleton } from "@/components/ui/skeleton";

export default function CategoryLoading() {
  return (
    <div className="flex min-h-screen flex-col pb-16" role="status" aria-label="Loading">
      <div className="bg-muted/50 py-10 md:py-16">
        <div className="mx-auto grid w-full max-w-screen-2xl gap-3 px-4 lg:px-8">
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-10 w-72 max-w-full" />
          <Skeleton className="h-4 w-32" />
        </div>
      </div>
      <div className="mx-auto w-full max-w-screen-2xl px-4 pt-8 lg:px-8">
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <ProductCardSkeleton key={i} />
          ))}
        </div>
      </div>
    </div>
  );
}
