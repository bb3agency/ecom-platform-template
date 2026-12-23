"use client";

import { useCallback } from "react";
import { useSearchParams } from "next/navigation";

import { readFilterParam, replaceAddress, writeFilterParam } from "@/lib/url-filter-params";

/**
 * A list filter that lives in the query string, so `/admin/returns?status=REQUESTED` opens
 * filtered, and a link to the list that is already open changes it. Changing it replaces
 * (does not push) the history entry, so filtering doesn't flood the Back button.
 *
 * Read from `useSearchParams()`, not `window.location`: while a clicked page is being
 * rendered, `window.location` still holds the address of the page before it.
 */
export function useUrlFilterState(
  key: string,
  defaultValue: string,
  allowed?: readonly string[],
): [string, (value: string) => void] {
  const value = readFilterParam(useSearchParams().toString(), key, defaultValue, allowed);

  const update = useCallback(
    (next: string) => replaceAddress(writeFilterParam(window.location.href, key, next, defaultValue)),
    [key, defaultValue],
  );

  return [value, update];
}
