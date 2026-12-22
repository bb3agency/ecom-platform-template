import { ConsolePage, PageHeader, Panel, TableSkeleton } from "@/components/ui/console";
import { OpsLinesSkeleton } from "@/components/ops/ui/ops-ui";
import { Skeleton } from "@/components/ui/skeleton";

interface OpsPageSkeletonProps {
  /** The page's real title, so the heading does not change when the page arrives. */
  title: string;
  /**
   * - `overview`: attention list, KPI strip, two columns
   * - `split`:    KPI strip, table beside a side panel
   * - `list`:     one full-width table
   * - `form`:     stacked panels with fields
   */
  layout: "overview" | "split" | "list" | "form";
  /** Filter or tab row above the content. */
  toolbar?: boolean;
  /** Same width cap as the page it stands in for. */
  className?: string;
}

function StatsSkeleton() {
  return (
    <div className="grid min-w-0 grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border lg:grid-cols-4">
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="min-w-0 bg-card p-4 sm:p-5">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="mt-3 h-7 w-20" />
        </div>
      ))}
    </div>
  );
}

/** Route-level placeholder for ops pages, drawn from the same console kit as the page. */
export function OpsPageSkeleton({ title, layout, toolbar, className }: OpsPageSkeletonProps) {
  return (
    <ConsolePage className={className} aria-busy="true">
      <PageHeader title={title} description={<span className="mt-1 block h-3.5 w-64 max-w-full animate-pulse rounded bg-muted" />} />
      {toolbar ? <Skeleton className="h-9 w-full max-w-sm" /> : null}
      {layout === "overview" ? (
        <Panel>
          <OpsLinesSkeleton lines={2} />
        </Panel>
      ) : null}
      {layout === "overview" || layout === "split" ? <StatsSkeleton /> : null}
      {layout === "list" ? (
        <Panel flush>
          <TableSkeleton />
        </Panel>
      ) : null}
      {layout === "overview" || layout === "split" ? (
        <div className="grid min-w-0 grid-cols-1 items-start gap-5 sm:gap-6 lg:grid-cols-3">
          <Panel flush className="lg:col-span-2">
            <TableSkeleton columns={4} />
          </Panel>
          <Panel>
            <OpsLinesSkeleton lines={4} />
          </Panel>
        </div>
      ) : null}
      {layout === "form" ? (
        <>
          <Panel>
            <OpsLinesSkeleton lines={2} />
          </Panel>
          <Panel>
            <div className="flex flex-col gap-5">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="flex flex-col gap-2">
                  <Skeleton className="h-3.5 w-32" />
                  <Skeleton className="h-10 w-full" />
                </div>
              ))}
            </div>
          </Panel>
        </>
      ) : null}
    </ConsolePage>
  );
}
