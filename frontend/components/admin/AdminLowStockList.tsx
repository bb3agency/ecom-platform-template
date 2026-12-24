"use client";

import { useCallback, useEffect, useState } from "react";
import { AdminPagination } from "@/components/admin/AdminPagination";
import { AdminSection } from "@/components/admin/AdminSection";
import {
  buildAdminQuery,
  coercePaginatedResponse,
  readPaginatedItems,
  type AdminInventoryListItem,
  type PaginatedResponse,
} from "@/lib/admin-api";
import { pageToReturnTo } from "@/lib/admin-list";
import { getApiErrorMessage } from "@/lib/error-messages";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useRequestSequence } from "@/hooks/use-request-sequence";
import { useAdminDataRefreshEffect } from "@/hooks/use-admin-data-refresh-effect";
import {
  deriveInventoryStock,
  INVENTORY_STATUS_BADGE,
  INVENTORY_STATUS_LABEL,
} from "@/lib/inventory-status";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { PackageCheck } from "lucide-react";

/** `?stock=out|low` from the dashboard "needs attention" tiles. */
export type LowStockFocus = "out" | "low" | null;

const PAGE_SIZE = 20;

const FOCUS_COPY: Record<"out" | "low", { title: string; description: string }> = {
  out: {
    title: "Out of stock",
    description: "Variants with no sellable units left (on hand minus live cart holds).",
  },
  low: {
    title: "Running low",
    description: "Variants still sellable but at or below their low-stock threshold.",
  },
};

interface AdminLowStockListProps {
  /** Narrows the panel to the same set the dashboard tile counted. */
  focus?: LowStockFocus;
}

export function AdminLowStockList({ focus = null }: AdminLowStockListProps) {
  const api = useAuthenticatedApi();
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<PaginatedResponse<AdminInventoryListItem> | null>(null);

  // `useAdminDataRefreshEffect` re-fires this on every inventory/product
  // mutation, so a slow earlier response could otherwise land last and show
  // pre-adjustment numbers. Same guard as AdminInventoryList.
  const listRequests = useRequestSequence();
  const load = useCallback(async () => {
    const ticket = listRequests.begin();
    setLoading(true);
    setError(null);
    try {
      // Paginated since core 0.5.9 — the endpoint used to return a bare array.
      const response = await api<PaginatedResponse<AdminInventoryListItem>>(
        `/admin/inventory/low-stock${buildAdminQuery({ page, limit: PAGE_SIZE })}`,
      );
      if (!listRequests.isLatest(ticket)) return;
      const answer = coercePaginatedResponse<AdminInventoryListItem>(response);
      const back = pageToReturnTo(page, answer);
      if (back === null) setData(answer);
      else setPage(back);
    } catch (err) {
      if (!listRequests.isLatest(ticket)) return;
      setError(getApiErrorMessage(err));
      setData(null);
    } finally {
      if (listRequests.isLatest(ticket)) setLoading(false);
    }
  }, [api, listRequests, page]);

  useEffect(() => {
    void load();
  }, [load]);

  useAdminDataRefreshEffect(load, ["inventory", "products"]);

  // The endpoint returns both low and out-of-stock variants; `focus` narrows the
  // page to the set the dashboard tile counted.
  const rows = readPaginatedItems(data)
    .map((row) => ({ row, stock: deriveInventoryStock(row) }))
    .filter(({ stock }) => (focus ? stock.status === focus : true));

  const copy = focus
    ? FOCUS_COPY[focus]
    : {
        title: "Low stock alerts",
        description: "Variants at or below their low-stock threshold.",
      };

  return (
    <AdminSection title={copy.title} description={copy.description} loading={loading} error={error}>
      {!loading && !error && rows.length === 0 ? (
        <EmptyState
          icon={PackageCheck}
          headline={focus === "out" ? "Nothing is out of stock" : "Everything is fully stocked"}
          description={
            focus === "out"
              ? "Every variant still has sellable units."
              : "No variants are at or below their low-stock threshold."
          }
        />
      ) : (
        <div className="grid min-w-0 grid-cols-1 gap-4">
          <ul className="divide-y divide-border/60 rounded-xl border border-border bg-card">
            {rows.map(({ row, stock }) => (
              <li
                key={row.id}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm transition-colors hover:bg-muted/50"
              >
                <div className="min-w-0">
                  <p className="font-medium text-foreground">
                    {row.variant.product.name} · {row.variant.name}
                  </p>
                  <p className="font-mono text-xs text-muted-foreground">{row.variant.sku}</p>
                </div>
                <div className="flex items-center gap-3">
                  <span
                    className="text-xs text-muted-foreground"
                    title={
                      stock.reservationsKnown
                        ? "Sellable units (on hand minus live cart holds)"
                        : "On-hand units — cart holds were not reported for this variant"
                    }
                  >
                    <span className="font-semibold text-foreground">{stock.available}</span>
                    {" "}available / threshold {row.lowStockThreshold}
                  </span>
                  <Badge variant={INVENTORY_STATUS_BADGE[stock.status]} dot>
                    {INVENTORY_STATUS_LABEL[stock.status]}
                  </Badge>
                </div>
              </li>
            ))}
          </ul>
          {data ? <AdminPagination meta={data.meta} onPageChange={setPage} /> : null}
        </div>
      )}
    </AdminSection>
  );
}
