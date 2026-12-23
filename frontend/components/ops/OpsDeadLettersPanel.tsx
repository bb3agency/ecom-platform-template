"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight, CircleCheck, RotateCcw } from "lucide-react";
import { useOpsCanWrite } from "@/components/ops/OpsSessionProvider";
import { OpsLoadError, OpsReadOnlyNotice, formatRelativeTime } from "@/components/ops/ui/ops-ui";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { DataTable, Notice, Panel, humanizeEnum, type DataColumn } from "@/components/ui/console";
import { getApiErrorMessageWithHint } from "@/lib/error-messages";
import { createMutationGate } from "@/lib/mutation-gate";
import {
  getOpsDeadLettersClient,
  isOpsUnauthorisedError,
  replayOpsDeadLetterClient,
  type OpsDeadLetterEntry,
  type OpsDeadLetterPage,
} from "@/lib/ops-client-api";
import { formatOpsDateTime } from "@/lib/ops-format";
import { toast } from "@/lib/toast";

const PAGE_SIZE = 20;

const jobLabel = (name: string) => humanizeEnum(name.split("-").join("_"));
/** "Create shipment for order ORD-1001", or the job alone when it is about no order. */
const entryLabel = (entry: OpsDeadLetterEntry) =>
  entry.orderNumber ? `${jobLabel(entry.jobName)} for order ${entry.orderNumber}` : jobLabel(entry.jobName);

interface OpsDeadLettersPanelProps {
  /** Called after a replay, so the counts above the list refresh too. */
  onReplayed: () => void;
}

/** Jobs that gave up after every retry, with a button to run each one again. */
export function OpsDeadLettersPanel({ onReplayed }: OpsDeadLettersPanelProps) {
  const router = useRouter();
  const canWrite = useOpsCanWrite();
  const { confirm, confirmDialog } = useConfirm();
  const [page, setPage] = useState(1);
  const [data, setData] = useState<OpsDeadLetterPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [replayingId, setReplayingId] = useState<string | null>(null);
  const gate = useMemo(() => createMutationGate(setReplayingId), []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await getOpsDeadLettersClient({ page, limit: PAGE_SIZE });
      setData(next);
      setError(null);
      // Replaying the last job on a page leaves that page empty.
      if (next.items.length === 0 && page > 1) setPage(page - 1);
    } catch (err) {
      if (isOpsUnauthorisedError(err)) {
        router.replace("/ops/login");
        return;
      }
      setError(getApiErrorMessageWithHint(err));
    } finally {
      setLoading(false);
    }
  }, [page, router]);

  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(first);
  }, [load]);

  const total = data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // A replay loads its own page again when it ends, so the page must not change before that.
  const pagingLocked = loading || replayingId !== null;

  const replay = async (entry: OpsDeadLetterEntry) => {
    const ok = await confirm({
      title: "Run this job again?",
      description: `${entryLabel(entry)} goes back to its queue and runs once more. If it fails again it returns to this list.`,
      confirmLabel: "Replay",
      tone: "primary",
      icon: RotateCcw,
    });
    if (!ok) return;
    setMessage(null);
    const result = await gate.run(entry.id, () => replayOpsDeadLetterClient(entry.id));
    // Also as a toast: from the lower rows the message above the list is out of view.
    if (result.ok) {
      const text = `${entryLabel(entry)} is back in its queue.`;
      setMessage({ tone: "success", text });
      toast.success(text);
      onReplayed();
    } else if (result.reason === "error") {
      const text = getApiErrorMessageWithHint(result.error);
      setMessage({ tone: "danger", text });
      toast.error(text, { title: `${entryLabel(entry)}: not replayed` });
    } else {
      return;
    }
    await load();
  };

  const columns: DataColumn<OpsDeadLetterEntry>[] = [
    {
      key: "job",
      header: "Job",
      cell: (row) => (
        <div className="min-w-0">
          <p className="font-medium text-foreground">{jobLabel(row.jobName)}</p>
          {row.orderNumber ? <p className="text-foreground">Order {row.orderNumber}</p> : null}
          <p className="max-w-60 truncate text-xs text-muted-foreground" title={row.jobId}>
            {row.jobId}
          </p>
        </div>
      ),
    },
    {
      key: "error",
      header: "Error",
      cell: (row) => <p className="line-clamp-2 max-w-md break-words text-muted-foreground">{row.errorMessage || "—"}</p>,
    },
    {
      key: "failedAt",
      header: "Gave up",
      cell: (row) => (
        <span className="whitespace-nowrap" title={formatOpsDateTime(row.failedAt)}>
          {formatRelativeTime(row.failedAt)}
        </span>
      ),
    },
    {
      key: "replay",
      header: "Replay",
      align: "right",
      cell: (row) =>
        row.status !== "REPLAYABLE" ? (
          <p className="max-w-60 text-sm text-muted-foreground md:ml-auto">{row.note}</p>
        ) : canWrite ? (
          <Button
            type="button"
            variant="outline"
            className="gap-1.5"
            onClick={() => void replay(row)}
            disabled={replayingId !== null}
            loading={replayingId === row.id}
            aria-label={`Replay ${entryLabel(row)} ${row.jobId}`}
          >
            <RotateCcw aria-hidden />
            Replay
          </Button>
        ) : (
          <span className="text-sm text-muted-foreground">Can be replayed</span>
        ),
    },
  ];

  return (
    <>
      <div aria-live="polite">
        {message ? (
          <Notice
            tone={message.tone}
            icon={message.tone === "success" ? CircleCheck : undefined}
            title={message.tone === "success" ? "Job replayed" : "Job not replayed"}
          >
            {message.text}
          </Notice>
        ) : null}
      </div>
      {error ? <OpsLoadError message={error} onRetry={() => void load()} /> : null}
      {!canWrite && total > 0 ? <OpsReadOnlyNotice>Replaying a job needs write access (ops:write).</OpsReadOnlyNotice> : null}
      <Panel
        title="Jobs that gave up"
        description="Fix the cause first, then replay. A replay runs the original job once more. Jobs can be replayed for 7 days."
        flush
        footer={
          total > PAGE_SIZE ? (
            <>
              <p className="text-sm text-muted-foreground tabular">
                {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, total)} of {total}
              </p>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page <= 1 || pagingLocked}
                  aria-label="Previous page"
                >
                  <ChevronLeft aria-hidden />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
                  disabled={page >= pageCount || pagingLocked}
                  aria-label="Next page"
                >
                  <ChevronRight aria-hidden />
                </Button>
              </div>
            </>
          ) : undefined
        }
      >
        <DataTable
          rows={data?.items ?? []}
          columns={columns}
          rowKey={(row) => row.id}
          loading={loading}
          caption="Dead-letter jobs"
          empty={
            <p className="text-sm text-muted-foreground">
              {error ? "The list could not be loaded." : "Empty — no jobs have given up."}
            </p>
          }
        />
      </Panel>
      {confirmDialog}
    </>
  );
}
