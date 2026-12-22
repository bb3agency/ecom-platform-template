/**
 * Last-request-wins guard for list loaders.
 *
 * Changing a filter while on page 3 fires two overlapping fetches (page 3 with
 * the new filter, then page 1 once the page resets). Whichever resolved last used
 * to win. Each load takes a ticket with `begin()` and only writes state while
 * `isLatest(ticket)` is still true, so an older response is dropped.
 */
export interface RequestSequence {
  begin: () => number;
  isLatest: (ticket: number) => boolean;
}

export function createRequestSequence(): RequestSequence {
  let current = 0;
  return {
    begin: () => {
      current += 1;
      return current;
    },
    isLatest: (ticket) => ticket === current,
  };
}

export interface LatestRequestHandlers<T> {
  success: (value: T) => void;
  error: (error: unknown) => void;
  /** After either handler. Clear loading flags here. */
  settled?: () => void;
}

/**
 * Run a request whose handlers fire only while it is still the latest one of
 * `sequence`, so an older response, failure or "finished loading" is dropped.
 * Never rejects.
 */
export async function runLatest<T>(
  sequence: RequestSequence,
  request: () => Promise<T>,
  handlers: LatestRequestHandlers<T>,
): Promise<void> {
  const ticket = sequence.begin();
  let apply: () => void;
  try {
    const value = await request();
    apply = () => handlers.success(value);
  } catch (error) {
    apply = () => handlers.error(error);
  }
  if (!sequence.isLatest(ticket)) return;
  apply();
  handlers.settled?.();
}
