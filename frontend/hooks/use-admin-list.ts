"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";

import { useAdminDataRefreshEffect } from "@/hooks/use-admin-data-refresh-effect";
import { useRequestSequence } from "@/hooks/use-request-sequence";
import { readPaginatedItems, type PaginatedResponse } from "@/lib/admin-api";
import type { AdminDataScope } from "@/lib/admin-data-refresh";
import {
  ADMIN_LIST_PAGE_PARAM,
  INITIAL_ADMIN_LIST_LOAD_STATE,
  adminListStatus,
  applyFilterPatch,
  applyPageChange,
  followListAddress,
  pageToReturnTo,
  readAdminListQuery,
  runAdminListRequest,
  writeAdminListQuery,
  type AdminListAddressState,
  type AdminListFilterSpecs,
  type AdminListFilters,
  type AdminListLoadState,
  type AdminListQuery,
  type AdminListStatus,
} from "@/lib/admin-list";
import { getApiErrorMessage } from "@/lib/error-messages";
import { replaceAddress } from "@/lib/url-filter-params";

export interface UseAdminListOptions<F extends AdminListFilters> {
  /** Filter definitions. Read once on mount — keep them static. */
  filters: AdminListFilterSpecs<F>;
  /**
   * Fetch one page. Must be memoised (`useCallback`): a new identity refetches.
   * Values from outside the hook go in its deps. The date range comes from
   * `useAdminDateRange`, which returns the list to page 1 when it changes; for any other
   * outside value call `setPage(1)` together with the change.
   */
  fetchPage: (query: AdminListQuery<F>) => Promise<unknown>;
  /** Data scopes whose `notifyAdminDataChanged` should refetch this list. */
  refreshScopes: AdminDataScope | AdminDataScope[];
  /** Query-string key for the page number; `false` keeps it out of the URL. */
  pageParam?: string | false;
}

export interface UseAdminListResult<T, F extends AdminListFilters> {
  filters: F;
  /** Set one filter; any change returns to page 1 in the same update. */
  setFilter: <K extends keyof F>(key: K, value: F[K]) => void;
  /** Set several filters at once (e.g. "Clear"); one page-1 reset, one fetch. */
  setFilters: (patch: Partial<F>) => void;
  page: number;
  setPage: (page: number) => void;
  data: PaginatedResponse<T> | null;
  items: T[];
  /** True while any request is in flight (first load or refetch). */
  loading: boolean;
  error: string | null;
  status: AdminListStatus;
  /** Refetch the current page; resolves when the (latest) request settles. */
  reload: () => Promise<void>;
}

/**
 * Shared state for paginated admin lists: filters + page that follow the address, page
 * reset on filter change, last-request-wins loading, and loading/empty/error states.
 * The address comes from `useSearchParams()`: `window.location` still holds the previous
 * page's address while a clicked page is being rendered.
 * Rules and tests live in lib/admin-list.ts.
 */
export function useAdminList<T, F extends AdminListFilters>({
  filters: specs,
  fetchPage,
  refreshScopes,
  pageParam = ADMIN_LIST_PAGE_PARAM,
}: UseAdminListOptions<F>): UseAdminListResult<T, F> {
  // Specs and the page key are read once — a list's filter shape never changes.
  const [config] = useState(() => ({ specs, pageParam }));

  const search = useSearchParams().toString();
  const [stored, setAddress] = useState<AdminListAddressState<F>>(() => ({
    query: readAdminListQuery(config.specs, search, config.pageParam),
    search,
    written: [],
  }));
  // Followed during render, so there is never a fetch for the old filters after a link or Back.
  const address = followListAddress(stored, search, config.specs, config.pageParam);
  if (address !== stored) setAddress(address);
  const { query } = address;

  /** What the next change starts from, so two changes in one event add up. */
  const latest = useRef(query);
  useLayoutEffect(() => {
    latest.current = query;
  }, [query]);

  /** The path of this list. By the time effects run, Next has put it into the address bar. */
  const path = useRef<string | null>(null);
  useLayoutEffect(() => {
    path.current = window.location.pathname;
  }, []);

  const change = useCallback(
    (next: AdminListQuery<F>) => {
      if (next === latest.current) return;
      // After Back the bar shows the next page while this list is still on screen.
      if (window.location.pathname !== path.current) return;
      latest.current = next;
      const href = writeAdminListQuery(window.location.href, config.specs, next, config.pageParam);
      const written = new URL(href, window.location.href).searchParams.toString();
      const moves = written !== new URL(window.location.href).searchParams.toString();
      setAddress((current) => ({
        ...current,
        query: next,
        written: moves ? [...current.written, written] : current.written,
      }));
      replaceAddress(href);
    },
    [config],
  );

  const setFilters = useCallback((patch: Partial<F>) => change(applyFilterPatch(latest.current, patch)), [change]);
  const setFilter = useCallback(
    <K extends keyof F>(key: K, value: F[K]) => {
      const patch: Partial<F> = {};
      patch[key] = value;
      setFilters(patch);
    },
    [setFilters],
  );
  const setPage = useCallback((page: number) => change(applyPageChange(latest.current, page)), [change]);

  const [state, setState] = useState<AdminListLoadState<T>>(INITIAL_ADMIN_LIST_LOAD_STATE);
  const sequence = useRequestSequence();
  const reload = useCallback(
    () =>
      runAdminListRequest<T>(
        sequence,
        () => fetchPage(query),
        (patch) => setState((current) => ({ ...current, ...patch })),
        getApiErrorMessage,
        (answer) => {
          const page = pageToReturnTo(query.page, answer);
          // Not written to the address: the admin may have clicked on to another page already.
          if (page !== null) {
            setAddress((current) =>
              current.query === query ? { ...current, query: applyPageChange(query, page) } : current,
            );
          }
          return page !== null;
        },
      ),
    [sequence, fetchPage, query],
  );

  useEffect(() => {
    void reload();
  }, [reload]);
  useAdminDataRefreshEffect(reload, refreshScopes);

  return {
    filters: query.filters,
    setFilter,
    setFilters,
    page: query.page,
    setPage,
    data: state.data,
    items: readPaginatedItems(state.data),
    loading: state.loading,
    error: state.error,
    status: adminListStatus(state),
    reload,
  };
}
