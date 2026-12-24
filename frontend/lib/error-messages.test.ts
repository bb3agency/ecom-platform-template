import { describe, it, expect } from "vitest";
import {
  getErrorMessage,
  getAdminLoginErrorMessage,
  getApiErrorMessage,
  getApiErrorMessageWithHint,
  getCancelOrderErrorMessage,
  getCustomerOtpErrorMessage,
  getOpsLoginErrorMessage,
  getResetPasswordErrorMessage,
  getRetryAfterSeconds,
  isAuthFailureCode,
  isOpsAuditLockTimeout,
  isOpsIpNotAllowed,
  isOpsOtpChallengeConsumed,
  isOpsOtpVerificationError,
  isOpsSessionAuthFailure,
  shouldAttemptTokenRefresh,
  shouldForceLogin,
} from "@/lib/error-messages";
import { ApiError } from "@/lib/api";

describe("error-messages", () => {
  it("maps known codes to copy", () => {
    expect(getErrorMessage("PINCODE_NOT_SERVICEABLE")).toContain("pincode");
  });

  it("includes missing keys hint for CONFIG_NOT_READY", () => {
    const err = new ApiError("CONFIG_NOT_READY", "missing runtime config", 503, {
      fields: [
        { field: "PAYMENT_PROVIDER" },
        { field: "RAZORPAY_KEY_ID" },
      ],
    });
    expect(getApiErrorMessageWithHint(err)).toContain("Missing keys");
    expect(getApiErrorMessageWithHint(err)).toContain("PAYMENT_PROVIDER");
  });

  it("shows the server's explanation when a paid order refuses a change (JCON-2)", () => {
    const text = "This order has already been paid, so its items can no longer be changed. Cancel the order and issue a refund.";
    const err = new ApiError("ORDER_PAYMENT_CAPTURED", text, 409);
    expect(getApiErrorMessage(err)).toBe(text);
    expect(getApiErrorMessageWithHint(err)).toBe(text);
    expect(getApiErrorMessage(new ApiError("ORDER_PAYMENT_CAPTURED", "", 409))).toContain("already received a payment");
  });

  it("identifies auth failure codes", () => {
    expect(isAuthFailureCode("UNAUTHORISED")).toBe(true);
    expect(isAuthFailureCode("CONFLICT")).toBe(false);
  });

  it("detects token refresh eligibility", () => {
    const err = new ApiError("TOKEN_EXPIRED", "expired", 401);
    expect(shouldAttemptTokenRefresh(err)).toBe(true);
  });

  it("maps admin login INVALID_CREDENTIALS to password-specific copy", () => {
    const err = new ApiError("INVALID_CREDENTIALS", "Incorrect password", 401);
    expect(getAdminLoginErrorMessage(err, "credentials")).toBe("Incorrect password.");
  });

  // The backend sends the same bare INVALID_CREDENTIALS for an expired login code, so
  // the step decides. The message text must not matter (it is reworded at will).
  it.each(["Invalid or expired login OTP", "Code rejected", ""])(
    "maps INVALID_CREDENTIALS on the admin code step to code copy (message %j)",
    (message) => {
      const err = new ApiError("INVALID_CREDENTIALS", message, 401);
      expect(getAdminLoginErrorMessage(err, "otp")).toContain("login code");
      expect(getOpsLoginErrorMessage(err)).toContain("login code");
      expect(getCustomerOtpErrorMessage(err)).toContain("verification code");
      expect(isOpsOtpVerificationError(err)).toBe(true);
    },
  );

  it("does not call a wrong password a wrong code because of its wording", () => {
    const err = new ApiError("INVALID_CREDENTIALS", "Wrong password, no OTP was sent", 401);
    expect(getAdminLoginErrorMessage(err, "credentials")).toBe("Incorrect password.");
  });

  it("explains a dead reset link instead of blaming email or password", () => {
    const err = new ApiError("INVALID_CREDENTIALS", "Invalid or expired reset token", 401);
    expect(getResetPasswordErrorMessage(err)).toContain("reset link");
  });

  it("reads the wait from details.retryAfterSeconds, never from the message", () => {
    const err = new ApiError("RATE_LIMIT_EXCEEDED", "retry after 99", 429, { retryAfterSeconds: 41.2 });
    expect(getRetryAfterSeconds(err)).toBe(42);
    expect(getRetryAfterSeconds(new ApiError("RATE_LIMIT_EXCEEDED", "retry after 99", 429))).toBeNull();
    expect(getRetryAfterSeconds(new Error("retry after 99"))).toBeNull();
  });

  it("never shows a raw exception message", () => {
    for (const err of [
      new TypeError("Failed to fetch"),
      new Error("NEXT_PUBLIC_API_BASE_URL is not configured."),
      new SyntaxError("Unexpected token < in JSON"),
    ]) {
      expect(getApiErrorMessage(err)).not.toContain(err.message);
      expect(getApiErrorMessageWithHint(err)).not.toContain(err.message);
    }
    expect(getApiErrorMessage(new TypeError("Failed to fetch"))).toContain("connection");
    expect(getApiErrorMessage(new ApiError("REQUEST_TIMEOUT", "Request timed out", 408))).toContain(
      "too long",
    );
  });

  it("maps invalid ops OTP to verification copy instead of sign-in copy", () => {
    const err = new ApiError("INVALID_CREDENTIALS", "Invalid OTP code", 401, {
      hintKey: "ops_otp_invalid",
      attemptsRemaining: 2,
    });
    expect(getApiErrorMessageWithHint(err)).toContain("verification code is incorrect");
    expect(getApiErrorMessageWithHint(err)).toContain("2 attempts");
  });

  it("does not treat invalid ops OTP as session auth failure", () => {
    const err = new ApiError("INVALID_CREDENTIALS", "Invalid OTP code", 401, {
      hintKey: "ops_otp_invalid",
      attemptsRemaining: 2,
    });
    expect(isOpsSessionAuthFailure(err)).toBe(false);
    expect(isOpsOtpVerificationError(err)).toBe(true);
  });

  it("treats missing ops session as auth failure", () => {
    const err = new ApiError("UNAUTHORISED", "Ops authentication required", 401);
    expect(isOpsSessionAuthFailure(err)).toBe(true);
    expect(isOpsOtpVerificationError(err)).toBe(false);
  });

  it("does not force login on invalid OTP credentials", () => {
    const err = new ApiError("INVALID_CREDENTIALS", "Invalid or expired OTP", 401, {
      hintKey: "otp_invalid",
    });
    expect(shouldForceLogin(err)).toBe(false);
  });

  it("forces login on missing session", () => {
    const err = new ApiError("UNAUTHORISED", "Ops authentication required", 401);
    expect(shouldForceLogin(err)).toBe(true);
  });

  it("maps ops login OTP errors to login-specific copy", () => {
    const err = new ApiError("INVALID_CREDENTIALS", "Invalid or expired login OTP", 401, {
      hintKey: "ops_login_otp_invalid",
      attemptsRemaining: 1,
    });
    expect(getOpsLoginErrorMessage(err)).toContain("login code");
  });

  // Replaces "maps legacy invalid OTP UNAUTHORISED…", which pinned branching on message
  // text for a response no backend route sends any more (a bad OTP is INVALID_CREDENTIALS).
  it("treats UNAUTHORISED as a session problem whatever its message says", () => {
    const err = new ApiError("UNAUTHORISED", "Invalid OTP code", 401);
    expect(isOpsOtpVerificationError(err)).toBe(false);
    expect(isOpsSessionAuthFailure(err)).toBe(true);
  });

  it("recognises an expired ops OTP by hintKey, not by message", () => {
    const err = new ApiError("TOKEN_EXPIRED", "reworded", 401, { hintKey: "ops_otp_expired" });
    expect(isOpsSessionAuthFailure(err)).toBe(false);
    expect(getApiErrorMessageWithHint(err)).toContain("expired");
    const invite = new ApiError("TOKEN_EXPIRED", "Invite otp challenge text", 401);
    expect(isOpsSessionAuthFailure(invite)).toBe(true);
  });

  it("prefers specific backend message for CONFLICT in getApiErrorMessageWithHint", () => {
    const err = new ApiError(
      "CONFLICT",
      "Email belongs to a deactivated merchant admin. Use a merchant admin invite (below) to restore access.",
      409,
    );
    expect(getApiErrorMessageWithHint(err)).toContain("merchant admin invite");
  });

  // Regression: getApiErrorMessage previously swallowed every specific 409/400 explanation
  // behind the generic mapped copy — e.g. variant delete's clear "deactivate it instead"
  // 409 showed as "This action conflicts with the current state…" and fieldless
  // VALIDATION_ERRORs showed "check the highlighted fields" with nothing highlighted.
  it("getApiErrorMessage surfaces specific CONFLICT server messages", () => {
    const err = new ApiError(
      "CONFLICT",
      "Cannot delete a variant that appears in existing orders. Deactivate it instead.",
      409,
    );
    expect(getApiErrorMessage(err)).toContain("Deactivate it instead");
  });

  it("getApiErrorMessage surfaces specific VALIDATION_ERROR server messages", () => {
    const err = new ApiError(
      "VALIDATION_ERROR",
      "Cannot delete the last variant of a product",
      400,
    );
    expect(getApiErrorMessage(err)).toBe("Cannot delete the last variant of a product");
  });

  it("getApiErrorMessage keeps generic copy for schema-level validation failures", () => {
    const err = new ApiError("VALIDATION_ERROR", "Request validation failed", 400);
    expect(getApiErrorMessage(err)).toContain("highlighted fields");
  });
});

describe("ops one-time codes and IP allowlist", () => {
  // The API sends this as INTERNAL_ERROR + hintKey; matching on the code meant the retry never ran.
  it("recognises a busy audit log from the hint, so the same request is retried", () => {
    const err = new ApiError("INTERNAL_ERROR", "Audit chain busy", 503, { hintKey: "ops_audit_chain_lock_timeout" });
    expect(isOpsAuditLockTimeout(err)).toBe(true);
    expect(isOpsOtpChallengeConsumed(err)).toBe(false);
    expect(getApiErrorMessageWithHint(err)).toBe(getErrorMessage("ops_audit_chain_lock_timeout"));
    expect(isOpsAuditLockTimeout(new ApiError("INTERNAL_ERROR", "Down", 503))).toBe(false);
  });

  it("asks for a new code when the code belongs to another record or action", () => {
    for (const hintKey of ["ops_otp_target_mismatch", "ops_otp_action_mismatch", "ops_otp_challenge_not_found"]) {
      const err = new ApiError("FORBIDDEN", "Mismatch", 403, { hintKey });
      expect(isOpsOtpChallengeConsumed(err), hintKey).toBe(true);
      expect(getApiErrorMessageWithHint(err), hintKey).toContain("Send a new code");
    }
  });

  it("explains a blocked network at sign-in and in the console", () => {
    const err = new ApiError("FORBIDDEN", "Blocked", 403, { hintKey: "ops_ip_not_allowed" });
    expect(isOpsIpNotAllowed(err)).toBe(true);
    expect(isOpsSessionAuthFailure(err)).toBe(false);
    expect(getApiErrorMessage(err)).toContain("IP allowlist");
    expect(getOpsLoginErrorMessage(err)).toContain("IP allowlist");
  });
});

describe("getCancelOrderErrorMessage", () => {
  const contact = { contactPhone: "+91 98765 43210", contactEmail: "help@example.com" };
  const windowOver = new ApiError(
    "INVALID_STATUS_TRANSITION",
    "Orders can only be cancelled within 24 hours of placement",
    409,
  );

  it("gives the store's cancellation rule and how to reach the store", () => {
    expect(getCancelOrderErrorMessage(windowOver, contact)).toBe(
      "Orders can only be cancelled within 24 hours of placement. If you still need to cancel, contact us: +91 98765 43210 or help@example.com.",
    );
    expect(getCancelOrderErrorMessage(windowOver, { contactPhone: null, contactEmail: null })).toBe(
      "Orders can only be cancelled within 24 hours of placement. If you still need to cancel, contact us.",
    );
  });

  it("explains the refusal even without a server message", () => {
    expect(getCancelOrderErrorMessage(new ApiError("INVALID_STATUS_TRANSITION", "", 409), contact)).toContain(
      "This order can no longer be cancelled here.",
    );
  });

  it("leaves other errors to the usual copy", () => {
    expect(getCancelOrderErrorMessage(new TypeError("Failed to fetch"), contact)).toContain("could not reach");
  });
});
