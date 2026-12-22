import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

interface AuthFormSkeletonProps {
  /** Labelled inputs on the first step of the form. */
  fields: number;
  /** Heading and copy alignment of the page it stands in for. */
  align?: "left" | "center";
}

/** Route-level placeholder for the sign-in pages: heading, fields, button, link. */
export function AuthFormSkeleton({ fields, align = "left" }: AuthFormSkeletonProps) {
  return (
    <div className="flex flex-col gap-6 p-5 sm:gap-8 sm:p-8" role="status" aria-label="Loading">
      <div className={cn("flex flex-col gap-3", align === "center" && "items-center")}>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-4 w-64 max-w-full" />
      </div>
      <div className="grid gap-5">
        {Array.from({ length: fields }).map((_, i) => (
          <div key={i} className="grid gap-1.5">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-12 w-full" />
          </div>
        ))}
        <Skeleton className="mt-2 h-12 w-full" />
      </div>
      <Skeleton className="h-4 w-40 self-center" />
    </div>
  );
}
