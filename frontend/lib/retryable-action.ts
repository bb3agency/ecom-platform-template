import { isRetryableCheckoutError } from "@/lib/checkout-submit";
import { createIdempotencyKey } from "@/lib/idempotency";

/**
 * One user action (cancel this order, request this return) that may need several tries.
 *
 * Same rule as checkout (`resolveSubmitAttemptKeys`): pressing the button again after a
 * timeout, a dropped connection or a 5xx sends the SAME idempotency key, so the backend
 * replays the first request instead of performing it twice. A changed payload, a final
 * answer or a success gets a fresh key next time. A second identical call made while the
 * first is still running joins it, so a double click is one request.
 */
export interface RetryableAction {
  /** `payload` must be everything the request body and URL depend on. */
  run: <T>(payload: unknown, request: (idempotencyKey: string) => Promise<T>) => Promise<T>;
  /** Forget the last attempt: the user has since seen its real result. */
  reset: () => void;
}

export function createRetryableAction(
  createKey: () => string = createIdempotencyKey,
): RetryableAction {
  interface Attempt {
    fingerprint: string;
    key: string;
    inFlight: Promise<unknown> | null;
  }
  let current: Attempt | null = null;

  return {
    reset: () => {
      current = null;
    },
    async run<T>(payload: unknown, request: (idempotencyKey: string) => Promise<T>) {
      const fingerprint = JSON.stringify(payload);
      const attempt: Attempt =
        current?.fingerprint === fingerprint
          ? current
          : { fingerprint, key: createKey(), inFlight: null };
      // Same action, same payload, hence the same result type.
      if (attempt.inFlight) return attempt.inFlight as Promise<T>;
      current = attempt;
      const pending = request(attempt.key);
      attempt.inFlight = pending;
      try {
        const result = await pending;
        if (current === attempt) current = null;
        return result;
      } catch (error) {
        if (current === attempt && !isRetryableCheckoutError(error)) current = null;
        throw error;
      } finally {
        attempt.inFlight = null;
      }
    },
  };
}
