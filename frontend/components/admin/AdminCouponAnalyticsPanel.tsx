"use client";

import { useCallback, useEffect, useState } from "react";
import { AdminPagination } from "@/components/admin/AdminPagination";
import { AdminSection } from "@/components/admin/AdminSection";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useRequestSequence } from "@/hooks/use-request-sequence";
import { useAdminDataRefreshEffect } from "@/hooks/use-admin-data-refresh-effect";
import {
  buildAdminQuery,
  coercePaginatedResponse,
  toIsoDateRange,
  type AdminCouponAnalyticsItem,
  readPaginatedItems,
  type PaginatedResponse,
} from "@/lib/admin-api";
import { pageToReturnTo } from "@/lib/admin-list";
import { formatPaise } from "@/lib/admin-format";
import { getApiErrorMessage } from "@/lib/error-messages";

export function AdminCouponAnalyticsPanel({
  from,
  to,
}: {
  from?: string;
  to?: string;
} = {}) {
  const api = useAuthenticatedApi();
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<PaginatedResponse<AdminCouponAnalyticsItem> | null>(null);

  const listRequests = useRequestSequence();
  const load = useCallback(async () => {
    const ticket = listRequests.begin();
    setLoading(true);
    setError(null);
    try {
      const response = await api<PaginatedResponse<AdminCouponAnalyticsItem>>(
        `/admin/coupons/analytics${buildAdminQuery({
          page,
          limit: 20,
          from: from ? toIsoDateRange(from) : undefined,
          to: to ? toIsoDateRange(to, true) : undefined,
        })}`,
      );
      if (!listRequests.isLatest(ticket)) return;
      const answer = coercePaginatedResponse<AdminCouponAnalyticsItem>(response);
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
  }, [api, listRequests, page, from, to]);

  useEffect(() => {
    setPage(1);
  }, [from, to]);

  useEffect(() => {
    void load();
  }, [load]);

  useAdminDataRefreshEffect(load, ["coupons", "dashboard"]);

  const items = readPaginatedItems(data);

  return (
    <AdminSection
      title="Coupon analytics"
      description="Usage and total discount by code."
      loading={loading}
      error={error}
      empty={!loading && !error && items.length === 0}
      emptyMessage="No coupon analytics yet."
    >
      {data ? (
        <>
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-border bg-muted/50 text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Code</th>
                  <th className="px-3 py-2 font-medium">Uses</th>
                  <th className="px-3 py-2 font-medium">Total discount</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr
                    key={item.couponId}
                    className="border-b border-border last:border-0 hover:bg-muted/40"
                  >
                    <td className="px-3 py-2">
                      <span className="font-mono text-xs font-medium text-foreground">
                        {item.code}
                      </span>
                    </td>
                    <td className="px-3 py-2">{item.usesCount}</td>
                    <td className="px-3 py-2 font-medium">
                      {formatPaise(item.totalDiscountPaise)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <AdminPagination meta={data.meta} onPageChange={setPage} />
        </>
      ) : null}
    </AdminSection>
  );
}
