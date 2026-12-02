"use client";

import { useCallback, useRef, useState } from "react";
import { AdminBulkInventoryForm } from "@/components/admin/AdminBulkInventoryForm";
import { AdminInventoryHistoryPanel } from "@/components/admin/AdminInventoryHistoryPanel";
import { AdminInventoryList } from "@/components/admin/AdminInventoryList";
import { AdminLowStockList } from "@/components/admin/AdminLowStockList";
import type { AdminInventoryStockFilter } from "@/lib/admin-api";
import { useUrlFilterState } from "@/hooks/use-url-filter-state";

export function AdminInventoryPageClient() {
  const [historyVariantId, setHistoryVariantId] = useState("");
  const historyRef = useRef<HTMLDivElement | null>(null);
  // `?stock=low|out` (dashboard "needs attention" links) is now a real
  // server-side filter on GET /admin/inventory, using the same reservation-aware
  // rule as the tiles — so the tile count and the table agree. The list renders
  // it as a visible, clearable control; this state keeps it in the URL.
  const [stock, setStock] = useUrlFilterState("stock", "", ["low", "out"]);
  const stockFilter: AdminInventoryStockFilter | null =
    stock === "low" || stock === "out" ? stock : null;

  /**
   * The history panel sits below the table, so clicking "History" used to look
   * like nothing happened. Scroll it into view and move focus to it — honouring
   * `prefers-reduced-motion` for the scroll itself.
   */
  const showHistory = useCallback((variantId: string) => {
    setHistoryVariantId(variantId);
    const target = historyRef.current;
    if (!target) return;
    const reduceMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "start",
    });
    target.focus({ preventScroll: true });
  }, []);

  return (
    <div className="grid min-w-0 grid-cols-1 gap-6">
      <AdminInventoryList
        onViewHistory={showHistory}
        stockFilter={stockFilter}
        onStockFilterChange={(next) => setStock(next ?? "")}
      />
      {/* While a stock filter is active the table itself already shows exactly
          that set, so the alerts panel would only repeat it — and two lists that
          can disagree is the bug this page used to have. */}
      {stockFilter ? null : <AdminLowStockList />}
      <div
        ref={historyRef}
        tabIndex={-1}
        aria-label="Adjustment history"
        className="min-w-0 scroll-mt-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <AdminInventoryHistoryPanel initialVariantId={historyVariantId} />
      </div>
      <AdminBulkInventoryForm />
    </div>
  );
}
