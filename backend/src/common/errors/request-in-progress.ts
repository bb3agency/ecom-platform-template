import { AppError } from './app-error';
import { ERROR_CODES } from './error-codes';

/** `details.hintKey` of a 409 whose request is still running somewhere: its result is not known yet. */
export const REQUEST_IN_PROGRESS_HINT = 'request_in_progress';
/** Default `details.hintKey` of every other CONFLICT: the request was refused and nothing is running. */
export const STATE_CONFLICT_HINT = 'state_conflict';

/**
 * "The same request is still being processed." The client must send it again with the SAME
 * Idempotency-Key; a new key could perform the action twice.
 *
 * Stays a 409 CONFLICT on purpose: storefronts released before the hint keep their key on any
 * CONFLICT, and would mint a new one for a code they do not know.
 */
export function requestInProgressError(message: string): AppError {
  return new AppError(ERROR_CODES.CONFLICT, message, 409, {
    kind: 'transient',
    hintKey: REQUEST_IN_PROGRESS_HINT,
    retryable: true,
    retryAfterSeconds: 2,
    remediation: 'Wait a moment, then send the same request again with the same Idempotency-Key.'
  });
}
