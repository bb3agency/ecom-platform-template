import { OpsPublicLayout } from "@/components/ops/OpsPublicLayout";
import { Skeleton } from "@/components/ui/skeleton";

export default function OpsLoginLoading() {
  return (
    <OpsPublicLayout
      title="Sign in to ops"
      description="For platform operators. We'll email you a one-time code."
    >
      <div className="flex flex-col gap-4" role="status" aria-label="Loading">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    </OpsPublicLayout>
  );
}
