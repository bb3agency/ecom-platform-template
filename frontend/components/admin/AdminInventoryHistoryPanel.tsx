"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AdminPagination } from "@/components/admin/AdminPagination";
import { AdminSection } from "@/components/admin/AdminSection";
import { useAdminDataRefreshEffect } from "@/hooks/use-admin-data-refresh-effect";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useRequestSequence } from "@/hooks/use-request-sequence";
import {
  buildAdminQuery,
  normalizePagination,
  readPaginatedItems,
  type AdminInventoryHistoryResponse,
} from "@/lib/admin-api";
import { formatAdminDate } from "@/lib/admin-format";
import { getApiErrorMessageWithHint } from "@/lib/error-messages";
import { runLatest } from "@/lib/request-sequence";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import Link from "next/link";
import {
  stockActorDisplay,
  stockMovementPresentation,
} from "@/lib/inventory-status";

export function AdminInventoryHistoryPanel({
  initialVariantId = "",
}: {
  initialVariantId?: string;
}) {
  const api = useAuthenticatedApi();
  const [variantId, setVariantId] = useState(initialVariantId);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** True once "Load history" was pressed with an empty variant ID. */
  const [needsVariantId, setNeedsVariantId] = useState(false);
  const [history, setHistory] = useState<AdminInventoryHistoryResponse | null>(null);

  const sequence = useRequestSequence();
  /** What was last asked for; paging and refreshes keep to it, whatever is typed in the field. */
  const shownRef = useRef<{ variantId: string; page: number } | null>(null);

  const load = useCallback(
    async (targetVariantId: string, targetPage: number) => {
      const id = targetVariantId.trim();
      if (!id) {
        // A missing variant ID is not a failure — it is the panel's starting
        // state, so it renders as a neutral prompt rather than a red error.
        setNeedsVariantId(true);
        setError(null);
        return;
      }
      shownRef.current = { variantId: id, page: targetPage };
      setNeedsVariantId(false);
      setLoading(true);
      setError(null);
      await runLatest(
        sequence,
        () =>
          api<AdminInventoryHistoryResponse>(
            `/admin/inventory/history/${id}${buildAdminQuery({ page: targetPage, limit: 20 })}`,
          ),
        {
          success: setHistory,
          error: (err) => {
            setError(getApiErrorMessageWithHint(err));
            setHistory(null);
          },
          settled: () => setLoading(false),
        },
      );
    },
    [api, sequence],
  );

  useEffect(() => {
    if (!initialVariantId.trim()) return;
    setVariantId(initialVariantId);
    void load(initialVariantId, 1);
  }, [initialVariantId, load]);

  const reload = () => {
    if (shownRef.current) void load(shownRef.current.variantId, shownRef.current.page);
  };
  useAdminDataRefreshEffect(reload, "inventory");

  const meta = history ? normalizePagination(history) : null;
  const items = readPaginatedItems(history);

  return (
    <AdminSection
      title="Adjustment history"
      description="Stock changes for a specific variant."
      loading={loading}
      error={error}
      empty={needsVariantId || !history || items.length === 0}
      emptyMessage={
        needsVariantId || !history
          ? "Enter a variant ID (or press History on an inventory row) to see its stock changes."
          : "No history entries for this variant."
      }
      actions={
        <div className="flex flex-wrap gap-2">
          <input
            value={variantId}
            onChange={(event) => {
              setVariantId(event.target.value);
              if (event.target.value.trim()) setNeedsVariantId(false);
            }}
            placeholder="Variant ID"
            aria-label="Variant ID"
            className="h-9 w-full min-w-0 sm:w-auto sm:min-w-48 rounded-lg border border-input bg-background px-3 font-mono text-sm text-foreground placeholder:font-sans placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
          />
          <Button type="button" size="sm" variant="outline" onClick={() => void load(variantId, 1)}>
            Load history
          </Button>
        </div>
      }
    >
      {history && meta ? (
        <>
          <div className="overflow-x-auto rounded-xl border border-border bg-card">
            <ul className="divide-y divide-border/60">
              {items.map((entry) => {
                const movement = stockMovementPresentation(entry.type);
                // Sign AND colour: the sign alone carries the meaning for anyone
                // who cannot distinguish the two tones.
                const deltaText =
                  entry.delta > 0
                    ? `+${entry.delta}`
                    : entry.delta < 0
                      ? `−${Math.abs(entry.delta)}`
                      : "0";
                return (
                  <li
                    key={entry.id}
                    className="grid min-w-0 gap-1 px-4 py-3 transition-colors hover:bg-muted/50"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                      <span
                        className={
                          entry.delta > 0
                            ? "w-14 shrink-0 font-semibold tabular-nums text-success"
                            : entry.delta < 0
                              ? "w-14 shrink-0 font-semibold tabular-nums text-destructive"
                              : "w-14 shrink-0 font-semibold tabular-nums text-muted-foreground"
                        }
                        aria-label={`Change ${deltaText}`}
                      >
                        {deltaText}
                      </span>
                      <Badge variant={movement.variant}>{movement.label}</Badge>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {entry.quantityBefore !== null ? entry.quantityBefore : "?"} →{" "}
                        <span className="font-semibold text-foreground">{entry.quantityAfter}</span>
                      </span>
                      <span className="ml-auto flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                        <span>{stockActorDisplay(entry.actorLabel, entry.actorType)}</span>
                        <span>{formatAdminDate(entry.createdAt)}</span>
                      </span>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pl-[4.25rem] text-xs text-muted-foreground">
                      {entry.reason ? (
                        <span className="text-foreground">{entry.reason}</span>
                      ) : null}
                      {entry.orderId ? (
                        <Link
                          href={`/admin/orders/${entry.orderId}`}
                          className="font-medium text-primary underline-offset-4 hover:underline"
                        >
                          Order {entry.orderId.slice(0, 8)}
                        </Link>
                      ) : null}
                      {entry.returnRequestId ? (
                        <Link
                          href={`/admin/returns/${entry.returnRequestId}`}
                          className="font-medium text-primary underline-offset-4 hover:underline"
                        >
                          Return {entry.returnRequestId.slice(0, 8)}
                        </Link>
                      ) : null}
                      {entry.batchId ? (
                        <span className="font-mono">batch {entry.batchId.slice(0, 8)}</span>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
          <AdminPagination meta={meta} onPageChange={(next) => {
              if (shownRef.current) void load(shownRef.current.variantId, next);
            }} />
        </>
      ) : null}
    </AdminSection>
  );
}
