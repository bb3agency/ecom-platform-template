import { ApiError } from "@/lib/api";
import { isTurnstileConfigured } from "@/lib/turnstile-config";

/** User-facing copy keyed by backend `error.code` — never branch on message text. */
const ERROR_MESSAGES: Record<string, string> = {
  VALIDATION_ERROR: "Please check the highlighted fields and try again.",
  TOKEN_EXPIRED: "Your session expired. Please sign in again.",
  UNAUTHORISED: "Please sign in to continue.",
  INVALID_CREDENTIALS: "Email or password is incorrect.",
  FORBIDDEN: "You do not have permission to perform this action.",
  NOT_FOUND: "The requested item could not be found.",
  CONFLICT:
    "This action conflicts with the current state. Refresh the page and retry only if you are starting a new action.",
  IDEMPOTENCY_CONFLICT:
    "This request was already processed. Refresh to see the latest state before retrying.",
  ops_audit_chain_lock_timeout:
    "Ops audit system is busy. Wait 1–2 seconds and retry this action.",
  INVALID_STATUS_TRANSITION: "This status change is not allowed right now.",
  INSUFFICIENT_STOCK: "Not enough stock is available for this quantity.",
  PRICE_CHANGED: "Some prices in your cart changed. Please review the updated total.",
  /** Fallback; the server's own text says what to do instead. */
  ORDER_PAYMENT_CAPTURED:
    "We already received a payment for this order. Refresh the page to see its current status.",
  COUPON_EXPIRED: "This coupon has expired.",
  COUPON_USAGE_EXCEEDED: "This coupon has reached its usage limit.",
  PINCODE_NOT_SERVICEABLE: "Delivery is not available for this pincode. Try another address.",
  /** Fallback; screens with a specific action use lib/delivery-errors.ts. */
  DELIVERY_DISABLED: "This is not available because delivery is arranged outside this store.",
  RATE_LIMIT_EXCEEDED: "Too many attempts. Please wait a moment and try again.",
  ORDER_NOT_FOUND: "Order not found.",
  CONFIG_NOT_READY:
    "Runtime configuration is incomplete. Save the missing keys below, then restart API and workers.",
  PAYMENT_VERIFICATION_FAILED:
    "We could not verify your payment. If money was debited, it will be refunded automatically — check your order history or contact support.",
  /** Client-side codes: no response arrived (see lib/api.ts fetchWithTimeout). */
  REQUEST_TIMEOUT: "The server took too long to respond. Check your connection and try again.",
  NETWORK_ERROR: "We could not reach the server. Check your connection and try again.",
  INTERNAL_ERROR: "Something went wrong. Please try again.",
  UNKNOWN_ERROR: "Something went wrong. Please try again.",
};

const RETRYABLE_CODES = new Set([
  "RATE_LIMIT_EXCEEDED",
  "INTERNAL_ERROR",
  "UNKNOWN_ERROR",
  "ops_audit_chain_lock_timeout",
]);

/** Codes whose server message is written for the reader and shown as it is. */
const SERVER_TEXT_CODES = new Set(["CONFLICT", "VALIDATION_ERROR", "ORDER_PAYMENT_CAPTURED"]);

const CONFLICT_CODES = new Set(["CONFLICT", "IDEMPOTENCY_CONFLICT"]);

const AUTH_FAILURE_CODES = new Set([
  "UNAUTHORISED",
  "INVALID_CREDENTIALS",
  "TOKEN_EXPIRED",
]);

export function getErrorMessage(code: string): string {
  return ERROR_MESSAGES[code] ?? ERROR_MESSAGES.UNKNOWN_ERROR;
}

const LOGIN_CODE_REJECTED =
  "That login code is invalid or has expired. Request a new code and try again.";
const OTP_REJECTED =
  "That verification code is invalid or has expired. Request a new code and try again.";

/** For `POST /ops/auth/login/verify-otp`: the only credential in that request is the code. */
export function getOpsLoginErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === "INVALID_CREDENTIALS") {
    return getOpsOtpErrorMessage(error) ?? LOGIN_CODE_REJECTED;
  }
  return getApiErrorMessage(error);
}

/**
 * The backend answers both admin sign-in steps with INVALID_CREDENTIALS, so the caller
 * says which request failed: "credentials" (request/resend the code, password checked)
 * or "otp" (verify the code).
 */
export function getAdminLoginErrorMessage(
  error: unknown,
  step: "credentials" | "otp",
): string {
  if (error instanceof ApiError && error.code === "INVALID_CREDENTIALS") {
    return (
      getOpsOtpErrorMessage(error) ??
      (step === "otp" ? LOGIN_CODE_REJECTED : "Incorrect password.")
    );
  }
  return getApiErrorMessage(error);
}

/**
 * For customer requests whose only credential is a phone OTP (`/auth/verify-otp` and
 * OTP signup). INVALID_CREDENTIALS there means the code, not "email or password".
 */
export function getCustomerOtpErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === "INVALID_CREDENTIALS") {
    return OTP_REJECTED;
  }
  return getApiErrorMessage(error);
}

/**
 * For a customer cancelling their own order. A refusal carries the store's own rule (its
 * cancellation window, or that the order has moved on), so show that and how to reach the store.
 */
export function getCancelOrderErrorMessage(
  error: unknown,
  contact: { contactPhone: string | null; contactEmail: string | null },
): string {
  if (!(error instanceof ApiError) || error.code !== "INVALID_STATUS_TRANSITION") {
    return getApiErrorMessage(error);
  }
  const reason =
    (error.message ?? "").trim().replace(/\.$/, "") || "This order can no longer be cancelled here";
  const channels = [contact.contactPhone, contact.contactEmail].filter(Boolean).join(" or ");
  return `${reason}. If you still need to cancel, contact us${channels ? `: ${channels}` : ""}.`;
}

/** For the admin and ops account set-up forms: these two codes there mean the invite link. */
export function getInviteSetupErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === "TOKEN_EXPIRED") {
    return "This invite has expired. Ask for a new one.";
  }
  if (error instanceof ApiError && error.code === "NOT_FOUND") {
    return "This invite link is not valid or was already used. If you already set up your account, sign in.";
  }
  return getApiErrorMessageWithHint(error);
}

/** For `POST /auth/reset-password`: INVALID_CREDENTIALS there means the emailed link. */
export function getResetPasswordErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === "INVALID_CREDENTIALS") {
    return "This reset link is invalid or has expired. Request a new one from the sign-in page.";
  }
  return getApiErrorMessage(error);
}

/** Server-sent wait (seconds) on a 429, or null when it didn't say. */
export function getRetryAfterSeconds(error: unknown): number | null {
  if (!(error instanceof ApiError)) return null;
  const seconds: unknown = error.details?.retryAfterSeconds;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? Math.ceil(seconds)
    : null;
}

/**
 * The backend sends Turnstile rejections as a bare VALIDATION_ERROR: no code or hintKey
 * tells them apart from any other 400. Until it sends a `challenge_*` hintKey, these two
 * exact strings are the only signal. This is the single place allowed to compare message
 * text; an unknown string just falls through to the normal VALIDATION_ERROR handling.
 */
const CHALLENGE_BACKEND_MESSAGES = new Set([
  "Challenge token is required",
  "Challenge verification failed",
]);

function getAuthChallengeErrorMessage(error: ApiError): string | null {
  if (error.code !== "VALIDATION_ERROR") return null;
  const isChallenge =
    readHintKey(error)?.startsWith("challenge_") ||
    CHALLENGE_BACKEND_MESSAGES.has((error.message ?? "").trim());
  if (!isChallenge) {
    return null;
  }
  if (!isTurnstileConfigured()) {
    // Developer-facing remedy, DEV ONLY. In production this same state is a customer
    // staring at a broken sign-in page; naming our env vars there tells them nothing
    // actionable and leaks deployment detail.
    if (process.env.NODE_ENV === "development") {
      return (
        "The API requires a security check, but no Turnstile site key is available. " +
        "Set TURNSTILE_SITE_KEY on the backend (published via GET /store/config) or " +
        "NEXT_PUBLIC_TURNSTILE_SITE_KEY on the storefront, or clear TURNSTILE_SECRET_KEY " +
        "in backend/.env for local development."
      );
    }
    return (
      "Sign-in is temporarily unavailable due to a security configuration issue. " +
      "Please contact support."
    );
  }
  return "Complete the security check below, then try again.";
}

export function getApiErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const otpMessage = getOpsOtpErrorMessage(error);
    if (otpMessage) {
      return otpMessage;
    }
    const challengeMessage = getAuthChallengeErrorMessage(error);
    if (challengeMessage) {
      return challengeMessage;
    }
    // CONFLICT / VALIDATION_ERROR AppError messages are crafted, user-safe copy that says exactly
    // what to do (e.g. "Cannot delete a variant that appears in existing orders. Deactivate it
    // instead."). Surface them instead of the generic mapped copy — the fallback previously
    // swallowed every specific 409/400 explanation, and fieldless VALIDATION_ERRORs showed
    // "check the highlighted fields" with nothing highlighted. Schema-level errors keep their
    // generic "Request validation failed" message and still fall through to the mapped copy.
    const serverMessage = (error.message ?? "").trim();
    if (
      serverMessage &&
      !GENERIC_BACKEND_MESSAGES.has(serverMessage) &&
      SERVER_TEXT_CODES.has(error.code)
    ) {
      return serverMessage;
    }
    return getErrorMessage(error.code);
  }
  // Anything else is an exception, not an API answer: its `message` is written for
  // developers ("Failed to fetch", a zod dump, an env var name) and never shown.
  if (error instanceof TypeError) {
    // fetch() rejects with a TypeError when no response arrived at all.
    return ERROR_MESSAGES.NETWORK_ERROR;
  }
  return ERROR_MESSAGES.UNKNOWN_ERROR;
}

export function isRetryableErrorCode(code: string): boolean {
  return RETRYABLE_CODES.has(code);
}

export function isConflictErrorCode(code: string): boolean {
  return CONFLICT_CODES.has(code) || code === "CONFLICT";
}

const GENERIC_BACKEND_MESSAGES = new Set([
  "Internal server error",
  // Generic 500 body — the backend strips internal detail from 500s (see error-handler.ts).
  "Something went wrong. Please try again later.",
  "Request validation failed",
  "Rate limit exceeded",
  "",
]);

function readHintKey(error: ApiError): string | undefined {
  if (
    typeof error.details === "object" &&
    error.details !== null &&
    "hintKey" in (error.details as Record<string, unknown>)
  ) {
    const value = (error.details as { hintKey?: unknown }).hintKey;
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

function readAttemptsRemaining(error: ApiError): number | undefined {
  if (
    typeof error.details === "object" &&
    error.details !== null &&
    "attemptsRemaining" in (error.details as Record<string, unknown>)
  ) {
    const value = (error.details as { attemptsRemaining?: unknown }).attemptsRemaining;
    return typeof value === "number" ? value : undefined;
  }
  return undefined;
}

function getOpsOtpErrorMessage(error: ApiError): string | null {
  const hintKey = readHintKey(error);

  if (hintKey === "otp_invalid" || hintKey === "admin_login_otp_invalid") {
    return OTP_REJECTED;
  }

  if (hintKey === "ops_login_otp_invalid") {
    const remaining = readAttemptsRemaining(error);
    if (remaining !== undefined && remaining > 0) {
      return `That login code is incorrect. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`;
    }
    return LOGIN_CODE_REJECTED;
  }

  if (hintKey === "ops_otp_invalid") {
    const remaining = readAttemptsRemaining(error);
    if (remaining !== undefined && remaining > 0) {
      return `The verification code is incorrect. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`;
    }
    return 'The verification code is incorrect. Click "Send OTP to email" to request a new code.';
  }

  if (hintKey === "ops_ip_not_allowed") {
    return "This network isn't on your account's IP allowlist. Connect from an allowed network, or ask the platform owner for help.";
  }

  if (
    hintKey === "ops_otp_target_mismatch" ||
    hintKey === "ops_otp_action_mismatch" ||
    hintKey === "ops_otp_challenge_not_found"
  ) {
    return "That code was sent for a different action. Send a new code and try again.";
  }

  if (hintKey === "ops_otp_expired") {
    return 'Your verification code has expired. Click "Send OTP to email" to request a new code.';
  }

  if (hintKey === "ops_login_required" || hintKey === "ops_session_expired") {
    return "Your ops session expired. Sign in again, then request a new OTP and retry.";
  }

  return null;
}

export function getApiErrorMessageWithHint(error: unknown): string {
  if (error instanceof ApiError) {
    const opsOtpMessage = getOpsOtpErrorMessage(error);
    if (opsOtpMessage) {
      return opsOtpMessage;
    }

    const serverMessage = (error.message ?? "").trim();
    if (
      serverMessage &&
      !GENERIC_BACKEND_MESSAGES.has(serverMessage) &&
      SERVER_TEXT_CODES.has(error.code)
    ) {
      return serverMessage;
    }
  }
  const message = getApiErrorMessage(error);
  if (error instanceof ApiError) {
    const hintKey = readHintKey(error);
    if (hintKey === "ops_audit_chain_lock_timeout") {
      return ERROR_MESSAGES.ops_audit_chain_lock_timeout;
    }
    if (
      hintKey === "ops_otp_challenge_not_pending" ||
      hintKey === "ops_otp_challenge_consumed_concurrently"
    ) {
      return "Your OTP code has already been used or is no longer valid. Click \"Send OTP to email\" to request a new code, then retry.";
    }
    if (hintKey === "ops_restart_queue_unavailable") {
      return "Restart queue is not available. Backend must be restarted manually (docker compose up -d backend workers) and BullMQ + Redis verified healthy before retrying.";
    }
    if (hintKey === "ops_restart_enqueue_failed") {
      return "Unable to schedule restart because the cart-cleanup queue rejected the job. Check workers and Redis health, then retry.";
    }
    if (hintKey === "ops_restart_audit_failed") {
      return "Unable to schedule restart because the audit record could not be written. Check Postgres connectivity and retry.";
    }
    if (error.code === "CONFIG_NOT_READY") {
      const fields = error.details?.fields ?? [];
      const missingKeys = fields
        .map((item) => item.field)
        .filter((field) => typeof field === "string" && field.trim().length > 0);
      if (missingKeys.length > 0) {
        return `${message} Missing keys: ${missingKeys.join(", ")}.`;
      }
      return message;
    }
    if (error.code === "IDEMPOTENCY_CONFLICT") {
      return `${message} Do not resubmit the same idempotency key for a new user action.`;
    }
    if (isRetryableErrorCode(error.code)) {
      return `${message} You can safely retry after a short pause.`;
    }
  }
  return message;
}

/**
 * For admin screens only: the server's own text where it names what the courier, the image
 * storage or the order's status refused. Null when there is none, or for a general server fault.
 */
export function getAdminServerReason(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  const written =
    error.code === "CONFIG_NOT_READY" ||
    error.code === "INVALID_STATUS_TRANSITION" ||
    // A courier or image storage that refused (422), one that is not set up (501), or one that
    // is not reachable for the moment (503, which a busy database answers too).
    (error.code === "INTERNAL_ERROR" &&
      (error.status === 422 ||
        error.status === 501 ||
        (error.status === 503 && readHintKey(error) !== "database_busy")));
  const text = (error.message ?? "").trim();
  return written && !GENERIC_BACKEND_MESSAGES.has(text) ? text : null;
}

/** For an image upload in the admin console. */
export function getImageUploadErrorMessage(error: unknown): string {
  return getAdminServerReason(error) ?? getApiErrorMessage(error);
}

export function isAuthFailureCode(code: string): boolean {
  return AUTH_FAILURE_CODES.has(code);
}

/**
 * Returns true if the error indicates the operator's OTP challenge can no
 * longer be used (already verified, expired, or concurrently consumed) and
 * the UI should clear the challenge/OTP state so the user requests a fresh
 * code instead of resubmitting the same one.
 */
const OPS_OTP_HINT_KEYS = new Set([
  "ops_otp_invalid",
  "ops_otp_expired",
  "ops_otp_invalid_format",
  "ops_login_otp_invalid",
  "otp_invalid",
  "otp_invalid_format",
  "admin_login_otp_invalid",
]);

/**
 * True when a 401 means the ops browser session is missing/expired — not a wrong OTP.
 */
export function isOpsSessionAuthFailure(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 401) {
    return false;
  }

  const hintKey = readHintKey(error);
  if (hintKey && OPS_OTP_HINT_KEYS.has(hintKey)) {
    return false;
  }

  return error.code === "UNAUTHORISED" || error.code === "TOKEN_EXPIRED";
}

/** For errors from an OTP-protected ops request, where the code is the only credential. */
export function isOpsOtpVerificationError(error: unknown): boolean {
  if (!(error instanceof ApiError)) {
    return false;
  }
  const hintKey = readHintKey(error);
  if (hintKey && OPS_OTP_HINT_KEYS.has(hintKey)) {
    return true;
  }
  return error.code === "INVALID_CREDENTIALS";
}

/** The audit log was busy and nothing was changed: the same request can be sent again with the same code. */
export function isOpsAuditLockTimeout(error: unknown): boolean {
  return error instanceof ApiError && readHintKey(error) === "ops_audit_chain_lock_timeout";
}

export function isOpsIpNotAllowed(error: unknown): boolean {
  return error instanceof ApiError && readHintKey(error) === "ops_ip_not_allowed";
}

export function isOpsOtpChallengeConsumed(error: unknown): boolean {
  if (!(error instanceof ApiError)) {
    return false;
  }
  const hintKey = readHintKey(error);
  if (
    hintKey === "ops_otp_challenge_not_pending" ||
    hintKey === "ops_otp_challenge_consumed_concurrently" ||
    hintKey === "ops_otp_target_mismatch" ||
    hintKey === "ops_otp_action_mismatch" ||
    hintKey === "ops_otp_challenge_not_found" ||
    hintKey === "ops_otp_expired"
  ) {
    return true;
  }
  if (hintKey === "ops_otp_invalid") {
    const remaining = readAttemptsRemaining(error);
    return remaining !== undefined && remaining <= 0;
  }
  // Backstop: any CONFLICT 409 on an ops critical-OTP route means the
  // challenge is no longer usable (verifyEmailOtp is the only 409-producing
  // step before the action runs). Treat it the same way even if the backend
  // hasn't been redeployed with the new hint keys yet.
  return error.status === 409 && error.code === "CONFLICT";
}

export function shouldAttemptTokenRefresh(error: ApiError): boolean {
  return (
    error.status === 401 &&
    (error.code === "TOKEN_EXPIRED" || error.code === "UNAUTHORISED")
  );
}

export function shouldForceLogin(error: ApiError): boolean {
  if (error.status !== 401) {
    return false;
  }
  // Wrong OTP/password must not clear an otherwise valid access-token session.
  if (error.code === "INVALID_CREDENTIALS") {
    return false;
  }
  const hintKey = readHintKey(error);
  if (hintKey && OPS_OTP_HINT_KEYS.has(hintKey)) {
    return false;
  }
  return error.code === "UNAUTHORISED" || error.code === "TOKEN_EXPIRED";
}

export function isApiErrorWithCode(error: unknown, code: string): boolean {
  return error instanceof ApiError && error.code === code;
}
