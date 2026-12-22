/**
 * Polling that cannot pile up. The next run is scheduled only after the current one has
 * finished, so a slow or hanging backend sees one request at a time, and there is never
 * more than one timer however often the page asks for an extra run.
 */
export interface PollLoop {
  /**
   * Run now, even if a run is in flight (the caller needs an answer newer than that one).
   * The task must guard its own writes with a RequestSequence.
   */
  runNow: () => Promise<void>;
  /** Run now unless a run is already in flight. For focus/online/visibility events. */
  runIfIdle: () => void;
  /** Stop for good. A run in flight finishes but schedules nothing. */
  stop: () => void;
}

/**
 * @param task Does one poll and returns the delay in ms until the next, or null for no
 *   further polling. Must not reject.
 */
export function createPollLoop(task: () => Promise<number | null>): PollLoop {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = 0;
  let stopped = false;

  const clear = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const runNow = async () => {
    if (stopped) return;
    clear();
    inFlight += 1;
    let delay: number | null = null;
    try {
      delay = await task();
    } finally {
      inFlight -= 1;
    }
    if (stopped || inFlight > 0 || delay === null) return;
    clear();
    timer = setTimeout(() => void runNow(), delay);
  };

  return {
    runNow,
    runIfIdle: () => {
      if (inFlight === 0) void runNow();
    },
    stop: () => {
      stopped = true;
      clear();
    },
  };
}
