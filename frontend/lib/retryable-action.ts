import { isRetryableCheckoutError } from "@/lib/checkout-submit";
import { createIdempotencyKey } from "@/lib/idempotency";

/**
 * One user action (cancel this order, request this return) that may need several tries.
 *
 * Same rule as checkout (`resolveSubmitAttemptKeys`): pressing the button again after a
 * timeout, a dropped connection or a 5xx sends the SAME idempotency key, so the backend
 * replays the first request instead of performing it twice. A changed payload, a final
 * answer or a success gets a fresh key next time.
 */
export interface RetryableAction {
  /** `payload` must be everything the request body and URL depend on. */
  run: <T>(payload: unknown, request: (idempotencyKey: string) => Promise<T>) => Promise<T>;
}

export function createRetryableAction(
  createKey: () => string = createIdempotencyKey,
): RetryableAction {
  let current: { fingerprint: string; key: string } | null = null;

  return {
    async run(payload, request) {
      const fingerprint = JSON.stringify(payload);
      // Kept while the request is in flight too: a double click shares the key.
      const attempt =
        current?.fingerprint === fingerprint ? current : { fingerprint, key: createKey() };
      current = attempt;
      try {
        const result = await request(attempt.key);
        if (current === attempt) current = null;
        return result;
      } catch (error) {
        if (current === attempt && !isRetryableCheckoutError(error)) current = null;
        throw error;
      }
    },
  };
}
