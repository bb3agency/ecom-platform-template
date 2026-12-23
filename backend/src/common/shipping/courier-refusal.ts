import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';

/**
 * The courier answered a booking and refused it, so it is not working on it any more. Every other
 * failure (no answer, a timeout, a server error, an answer that cannot be read) leaves open whether
 * a parcel was booked.
 */
export class CourierRefusalError extends AppError {
  constructor(message: string) {
    super(ERROR_CODES.INTERNAL_ERROR, message, 422);
  }
}

/** Answers that do not say the booking is over, whatever the status code. */
const NOT_SETTLED = /(?:internal|server) error|something went wrong|try again|time(?:d)?[ -]?out|in progress|being processed|please wait|crash|partially saved/i;

/**
 * The error for a booking that did not succeed. `refused`: the courier's answer says no.
 * Its text still counts: "try again later" is not a refusal.
 */
export function bookingError(message: string, refused: boolean): AppError {
  return refused && !NOT_SETTLED.test(message)
    ? new CourierRefusalError(message)
    : new AppError(ERROR_CODES.INTERNAL_ERROR, message, 422);
}

/** 4xx means the request was turned down, except the codes for "too slow", "busy with it" and "too many". */
export function isRefusedHttpStatus(status: number): boolean {
  return status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status);
}

/** What the adapters say when the courier turned down our key or password, not the request itself. */
const LOGIN_REFUSED =
  /^(?:(Delhivery) API error 40[13]\b|(Shiprocket) auth HTTP 4(?!08|09|25|29)\d\d\b|(Shiprocket) .*\(HTTP 40[13]\))/;

/** The courier answered, but does not know this one parcel: a mistyped or very old AWB. It is not down. */
export function isParcelUnknownToCourier(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return courierRefusingLogin(error) === null && /\b(?:API error|HTTP) 4(?:00|04|10|22)\b/.test(message);
}

/** The courier is up: it refused this one request or does not know this one parcel or pincode. */
export function isCourierAnswer(error: unknown): boolean {
  return (
    error instanceof CourierRefusalError ||
    (error instanceof AppError && error.code === ERROR_CODES.PINCODE_NOT_SERVICEABLE) ||
    isParcelUnknownToCourier(error)
  );
}

/** The courier that refuses the login saved for it, or null when the error is about something else. */
export function courierRefusingLogin(error: unknown): string | null {
  const match = LOGIN_REFUSED.exec(error instanceof Error ? error.message : String(error));
  return match ? (match[1] ?? match[2] ?? match[3] ?? null) : null;
}
