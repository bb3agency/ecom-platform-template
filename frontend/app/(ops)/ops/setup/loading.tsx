import { OpsPublicLayout } from "@/components/ops/OpsPublicLayout";
import { Skeleton } from "@/components/ui/skeleton";

export default function OpsSetupLoading() {
  return (
    <OpsPublicLayout
      title="Set up your ops account"
      description="Confirm your details and we'll email a code to finish. The invite link works for 10 minutes."
    >
      <div className="flex flex-col gap-4" role="status" aria-label="Loading">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    </OpsPublicLayout>
  );
}
