"use client";

import { useEffect, useRef } from "react";
import {
  subscribeAdminDataRefresh,
  type AdminDataScope,
} from "@/lib/admin-data-refresh";

/** Re-run `reload` when another admin component notifies a matching data scope. */
export function useAdminDataRefreshEffect(
  reload: () => void | Promise<void>,
  scope: AdminDataScope | AdminDataScope[],
): void {
  const reloadRef = useRef(reload);
  // Written after commit, never during render: a render React discards must not leave
  // its closure behind as the one that runs.
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  const scopeKey = Array.isArray(scope) ? scope.join("|") : scope;

  useEffect(() => {
    const resolvedScope: AdminDataScope | AdminDataScope[] = scopeKey.includes("|")
      ? (scopeKey.split("|") as AdminDataScope[])
      : (scopeKey as AdminDataScope);

    return subscribeAdminDataRefresh(resolvedScope, () => {
      void reloadRef.current();
    });
  }, [scopeKey]);
}
