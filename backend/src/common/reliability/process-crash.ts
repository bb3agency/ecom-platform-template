/** How long a crashing process stays up for its last alert. */
export const CRASH_ALERT_WAIT_MS = 5_000;
/** How long a process that is being stopped may finish its running work. */
export const SHUTDOWN_LIMIT_MS = 30_000;

/**
 * Waits for a process to close, but not longer than the limit: work that never ends must not keep
 * a process up that does nothing any more. A failure is logged. The caller then ends the process.
 */
export async function withinShutdownLimit(
  closing: Promise<unknown>,
  log: Pick<CrashHandlerDeps['log'], 'error'>
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      log.error({ limitMs: SHUTDOWN_LIMIT_MS }, 'Shutdown did not finish in time; ending the process anyway');
      resolve();
    }, SHUTDOWN_LIMIT_MS);
  });
  await Promise.race([closing.catch((err: unknown) => log.error({ err }, 'Shutdown failed')), limit]);
  clearTimeout(timer);
}

type CrashHandlerDeps = {
  log: {
    fatal: (fields: Record<string, unknown>, message: string) => void;
    error: (fields: Record<string, unknown>, message: string) => void;
  };
  sendAlert: (template: string, errorMessage: string) => Promise<unknown>;
  isShuttingDown: () => boolean;
  /** Must end by itself: see `withinShutdownLimit`. */
  shutdown: () => Promise<void>;
  exit?: (code: number) => void;
};

/**
 * Last steps of a process after an error nobody caught: log it, get the alert out, close, exit.
 * The alert goes first because closing takes away the database it reads its recipients from.
 * An error during a shutdown that is already under way (a deploy, a restart) is only logged:
 * connections are being closed, and that shutdown ends the process once the running work is done.
 *
 * @returns Handler for one crash: what happened, the alert's template and the error.
 */
export function createCrashHandler(
  deps: CrashHandlerDeps
): (what: string, template: string, error: unknown) => Promise<void> {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  let alerting = false;

  return async (what, template, error) => {
    const ending = alerting || deps.isShuttingDown();
    deps.log.fatal({ err: error }, `${what} — ${ending ? 'already shutting down' : 'initiating shutdown'}`);
    // The first crash, or the shutdown under way, ends the process.
    if (ending) return;
    alerting = true;
    let timer: NodeJS.Timeout | undefined;
    const waitedLongEnough = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CRASH_ALERT_WAIT_MS);
    });
    const alert = deps
      .sendAlert(template, error instanceof Error ? error.message : String(error))
      .catch((alertError: unknown) => deps.log.error({ err: alertError }, 'Crash alert failed'));
    await Promise.race([alert, waitedLongEnough]);
    clearTimeout(timer);
    try {
      await deps.shutdown();
    } catch (shutdownError) {
      deps.log.error({ err: shutdownError }, 'Shutdown after a crash failed');
    }
    exit(1);
  };
}
