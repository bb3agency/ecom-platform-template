import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';

/** The SMS or WhatsApp provider refused this message. The same message gets the same answer again. */
export class MessageRefusedError extends AppError {}

/** The provider says that it did not take the message, for a reason that may be gone later. */
export class MessageNotTakenError extends AppError {}

const NEVER_CONNECTED_CODES: ReadonlySet<string> = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT'
]);

/** The error for an HTTP answer that is not a success. A server error does not say whether the message was taken. */
export function providerHttpError(status: number, message: string): AppError {
  const isRefusal = status === 400 || status === 422;
  const isNotTaken = status === 503 || (status >= 400 && status < 500 && status !== 408);
  const Failure = isRefusal ? MessageRefusedError : isNotTaken ? MessageNotTakenError : AppError;
  return new Failure(ERROR_CODES.INTERNAL_ERROR, message, 502);
}

/** True when the provider certainly does not have the message, so that sending it again makes no second one. */
export function wasNotTaken(error: unknown): boolean {
  if (error instanceof MessageNotTakenError) return true;
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  return typeof cause?.code === 'string' && NEVER_CONNECTED_CODES.has(cause.code);
}
