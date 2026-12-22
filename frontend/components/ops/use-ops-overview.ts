"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { getApiErrorMessageWithHint } from "@/lib/error-messages";
import { createPollLoop, type PollLoop } from "@/lib/poll-loop";
import { runLatest } from "@/lib/request-sequence";
import { useRequestSequence } from "@/hooks/use-request-sequence";
import { getOpsOverviewClient, isOpsUnauthorisedError, type OpsOverview } from "@/lib/ops-client-api";

interface UseOpsOverviewResult {
  overview: OpsOverview | null;
  error: string | null;
  /** True on the first load only; refreshes keep the current data on screen. */
  loading: boolean;
  refreshing: boolean;
  reload: () => Promise<void>;
}

/** `GET /ops/overview`, shared by the overview, queues and restart screens. */
export function useOpsOverview(pollMs?: number): UseOpsOverviewResult {
  const router = useRouter();
  const [overview, setOverview] = useState<OpsOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const sequence = useRequestSequence();
  const loopRef = useRef<PollLoop | null>(null);

  const load = useCallback(async () => {
    setRefreshing(true);
    await runLatest(sequence, getOpsOverviewClient, {
      success: (next) => {
        setOverview(next);
        setError(null);
      },
      error: (err) => {
        if (isOpsUnauthorisedError(err)) router.replace("/ops/login");
        else setError(getApiErrorMessageWithHint(err));
      },
      settled: () => {
        setLoading(false);
        setRefreshing(false);
      },
    });
  }, [router, sequence]);

  useEffect(() => {
    const loop = createPollLoop(async () => {
      await load();
      return pollMs ?? null;
    });
    loopRef.current = loop;
    const first = window.setTimeout(() => void loop.runNow(), 0);
    return () => {
      window.clearTimeout(first);
      loop.stop();
    };
  }, [load, pollMs]);

  const reload = useCallback(async () => {
    await loopRef.current?.runNow();
  }, []);

  return { overview, error, loading, refreshing, reload };
}
