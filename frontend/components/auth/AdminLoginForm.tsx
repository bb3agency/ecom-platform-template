"use client";

import { useEffect, useState, useCallback } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { z } from "zod";
import {
  getAdminOtpChannelConfig,
  requestAdminLoginOtp,
  verifyAdminLoginOtp,
} from "@/lib/admin-auth-api";
import {
  getAdminLoginErrorMessage,
  getApiErrorMessageWithHint,
  isApiErrorWithCode,
} from "@/lib/error-messages";
import { createCountdown } from "@/lib/countdown";
import { createMutationGate } from "@/lib/mutation-gate";
import { isCompleteOtpCode, normalizeOtpCodeInput } from "@/lib/otp-code";
import { getServerClockOffsetMs } from "@/lib/server-clock";
import { emailSchema, otpSchema, passwordSchema } from "@/lib/validators";
import { AuthErrorBanner } from "@/components/auth/AuthErrorBanner";
import { TurnstileChallenge } from "@/components/auth/TurnstileChallenge";
import {
  TURNSTILE_MISCONFIGURED_MESSAGE,
  useAuthTurnstile,
} from "@/hooks/use-auth-turnstile";
import { Eye, EyeOff, Loader2, Send } from "lucide-react";
import type { AuthSession } from "@/types/user";
import { getAuthDevOtpHint, isAuthDevBypassUiEnabled } from "@/lib/dev-auth";

const credentialsSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
});

const verifySchema = z.object({
  email: emailSchema,
  otp: otpSchema,
});

type CredentialsValues = z.infer<typeof credentialsSchema>;

interface AdminLoginFormProps {
  onSuccess: (session: AuthSession) => Promise<void> | void;
  enrollmentHint?: boolean;
}

const RESEND_COOLDOWN_SEC = 60;

function TurnstileField({
  widgetKey,
  onTokenChange,
  loadError,
  onLoadError,
  required,
  misconfigured,
  siteKey,
}: {
  widgetKey: string;
  onTokenChange: (token: string | null) => void;
  onLoadError: (message: string) => void;
  loadError: string | null;
  /** From useAuthTurnstile() — the SERVER's answer, not this build's env. */
  required: boolean;
  misconfigured: boolean;
  siteKey: string | null;
}) {
  if (!required) {
    return null;
  }
  return (
    <>
      <TurnstileChallenge
        siteKey={siteKey}
        key={widgetKey}
        onTokenChange={onTokenChange}
        onLoadError={onLoadError}
      />
      {misconfigured ? (
        <p className="text-xs text-destructive" role="alert">
          {TURNSTILE_MISCONFIGURED_MESSAGE}
        </p>
      ) : null}
      {loadError ? (
        <p className="text-xs text-destructive" role="alert">
          {loadError}
        </p>
      ) : null}
    </>
  );
}

export function AdminLoginForm({ onSuccess, enrollmentHint }: AdminLoginFormProps) {
  const [step, setStep] = useState<"credentials" | "otp">("credentials");
  const [error, setError] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [otpChannel, setOtpChannel] = useState<"sms" | "whatsapp" | "email">("email");
  const [showPassword, setShowPassword] = useState(false);
  /** Codes sent so far: each new one restarts the resend cooldown. */
  const [codesSent, setCodesSent] = useState(0);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [otpRemainingSec, setOtpRemainingSec] = useState(0);
  /** Bump to remount Turnstile (tokens are single-use; widget unmount clears state). */
  const [turnstileWidgetKey, setTurnstileWidgetKey] = useState(0);
  const credentialsForm = useForm<CredentialsValues>({
    resolver: zodResolver(credentialsSchema),
    defaultValues: { email: "", password: "" },
  });
  const [otp, setOtp] = useState("");
  const [devOtpHint, setDevOtpHint] = useState<string | null>(null);
  /** "verify" or "resend" while one runs: a code works once, and a new code ends the old one. */
  const [codeStep, setCodeStep] = useState<string | null>(null);
  const [codeGate] = useState(() => createMutationGate(setCodeStep));
  const {
    required: turnstileRequired,
    ready: turnstileReady,
    misconfigured: turnstileMisconfigured,
    siteKey: turnstileSiteKey,
    turnstileField,
    onTurnstileTokenChange,
    turnstileLoadError,
    setTurnstileLoadError,
  } = useAuthTurnstile();

  const applyDevOtpHint = useCallback((apiDevOtp?: string) => {
    if (apiDevOtp) {
      setDevOtpHint(apiDevOtp);
      setOtp(apiDevOtp);
      return;
    }
    if (isAuthDevBypassUiEnabled()) {
      const hint = getAuthDevOtpHint();
      setDevOtpHint(hint);
      setOtp((current) => current || hint);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void getAdminOtpChannelConfig()
      .then((response) => {
        if (!cancelled) {
          setOtpChannel(response.channel);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setOtpChannel("email");
        }
      })
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (step === "otp") {
      applyDevOtpHint();
    }
  }, [step, applyDevOtpHint]);

  useEffect(() => {
    if (turnstileRequired) {
      setTurnstileWidgetKey((k) => k + 1);
    }
  }, [step, turnstileRequired]);

  const bumpTurnstileWidget = useCallback(() => {
    setTurnstileWidgetKey((k) => k + 1);
  }, []);

  // One timer per countdown, restarted when a new code is sent and stopped on unmount.
  useEffect(() => {
    if (!expiresAt) return;
    const countdown = createCountdown(setOtpRemainingSec);
    const expiryMs = new Date(expiresAt).getTime();
    countdown.start(expiryMs);
    let cancelled = false;
    // Then line it up with the server clock, so a wrong device clock can't expire a fresh code.
    void getServerClockOffsetMs().then((offsetMs) => {
      if (!cancelled) countdown.start(expiryMs - offsetMs);
    });
    return () => {
      cancelled = true;
      countdown.stop();
    };
  }, [expiresAt]);

  useEffect(() => {
    if (codesSent === 0) return;
    const countdown = createCountdown(setResendCooldown);
    countdown.start(Date.now() + RESEND_COOLDOWN_SEC * 1000);
    return countdown.stop;
  }, [codesSent]);

  const handleRequestOtp = credentialsForm.handleSubmit(async (values) => {
    if (turnstileMisconfigured) {
      setError(TURNSTILE_MISCONFIGURED_MESSAGE);
      return;
    }
    if (turnstileRequired && !turnstileReady) {
      // The "not configured at all" case is handled above by turnstileMisconfigured,
      // so reaching here means the widget exists and simply has not been solved yet.
      setError("Complete the security check below, then try again.");
      return;
    }
    try {
      setError(null);
      const response = await requestAdminLoginOtp({ ...values, ...turnstileField });
      setExpiresAt(response.expiresAt);
      applyDevOtpHint(response.devOtp);
      setStep("otp");
      setCodesSent((n) => n + 1);
    } catch (err) {
      if (isApiErrorWithCode(err, "UNAUTHORISED")) {
        setStep("credentials");
        setOtp("");
        setError(
          "This admin account is deactivated. Ask Ops to send a merchant admin invite for this email (Invites → merchant admin section) to restore access."
        );
      } else if (isApiErrorWithCode(err, "INVALID_CREDENTIALS")) {
        setStep("credentials");
        setOtp("");
        setError(getAdminLoginErrorMessage(err, "credentials"));
      } else {
        setError(getApiErrorMessageWithHint(err));
      }
      bumpTurnstileWidget(); // the token was used up by this request
    }
  });

  async function handleResendOtp() {
    if (resendCooldown > 0) return;
    if (turnstileMisconfigured) {
      setError(TURNSTILE_MISCONFIGURED_MESSAGE);
      return;
    }
    if (turnstileRequired && !turnstileReady) {
      setError("Complete the security check below before resending the code.");
      return;
    }
    const email = credentialsForm.getValues("email");
    const password = credentialsForm.getValues("password");
    try {
      setError(null);
      const response = await requestAdminLoginOtp({ email, password, ...turnstileField });
      setExpiresAt(response.expiresAt);
      applyDevOtpHint(response.devOtp);
      setCodesSent((n) => n + 1);
    } catch (err) {
      if (isApiErrorWithCode(err, "UNAUTHORISED")) {
        setStep("credentials");
        setOtp("");
        setError(
          "This admin account is deactivated. Ask Ops to send a merchant admin invite for this email (Invites → merchant admin section) to restore access."
        );
      } else if (isApiErrorWithCode(err, "INVALID_CREDENTIALS")) {
        setStep("credentials");
        setOtp("");
        setError(getAdminLoginErrorMessage(err, "credentials"));
      } else {
        setError(getApiErrorMessageWithHint(err));
      }
    } finally {
      bumpTurnstileWidget(); // the token was used up by this request
    }
  }

  function handleVerifySubmit(event: React.FormEvent) {
    event.preventDefault();
    void codeGate.run("verify", handleVerifyOtp);
  }

  async function handleVerifyOtp() {
    const email = credentialsForm.getValues("email");
    const parsed = verifySchema.safeParse({ email, otp });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Invalid OTP.");
      return;
    }

    try {
      setError(null);
      const session = await verifyAdminLoginOtp(parsed.data);
      await onSuccess(session);
    } catch (err) {
      if (isApiErrorWithCode(err, "UNAUTHORISED")) {
        setStep("credentials");
        setOtp("");
        setError(
          "This account has been deactivated. Contact your administrator if you believe this is an error."
        );
      } else {
        setError(getAdminLoginErrorMessage(err, "otp"));
      }
    }
  }

  return (
    <div className="grid gap-4">
      {enrollmentHint ? (
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          After invite setup, sign in with your admin email. A one-time code will be sent to your
          email.
        </p>
      ) : null}

      {step === "credentials" ? (
        <form method="post" onSubmit={handleRequestOtp} className="grid gap-4">
          <div className="grid gap-1">
            <label htmlFor="admin-email" className="text-sm font-medium">
              Admin email
            </label>
            <input
              id="admin-email"
              type="email"
              autoComplete="username"
              className="h-11 rounded-md border border-border bg-background px-3 text-sm"
              aria-invalid={Boolean(credentialsForm.formState.errors.email)}
              {...credentialsForm.register("email")}
            />
            {credentialsForm.formState.errors.email ? (
              <p className="text-xs text-destructive">
                {credentialsForm.formState.errors.email.message}
              </p>
            ) : null}
          </div>
          <div className="grid gap-1">
            <label htmlFor="admin-password" className="text-sm font-medium">
              Password
            </label>
            <div className="relative">
              <input
                id="admin-password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                className="h-11 w-full rounded-md border border-border bg-background px-3 pr-10 text-sm"
                aria-invalid={Boolean(credentialsForm.formState.errors.password)}
                {...credentialsForm.register("password")}
              />
              <button
                type="button"
                tabIndex={-1}
                onClick={() => setShowPassword((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label={showPassword ? "Hide password" : "Show password"}
              >
                {showPassword ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </button>
            </div>
            {credentialsForm.formState.errors.password ? (
              <p className="text-xs text-destructive">
                {credentialsForm.formState.errors.password.message}
              </p>
            ) : null}
          </div>
          <TurnstileField
            required={turnstileRequired}
            misconfigured={turnstileMisconfigured}
            siteKey={turnstileSiteKey}
            widgetKey={`admin-login-creds-${turnstileWidgetKey}`}
            onTokenChange={onTurnstileTokenChange}
            onLoadError={setTurnstileLoadError}
            loadError={turnstileLoadError}
          />
          <button
            type="submit"
            className="inline-flex h-11 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-60"
            disabled={credentialsForm.formState.isSubmitting}
          >
            {credentialsForm.formState.isSubmitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Sending code…
              </>
            ) : (
              <>
                <Send className="h-4 w-4" />
                Send login code
              </>
            )}
          </button>
        </form>
      ) : (
        <form method="post" onSubmit={handleVerifySubmit} className="grid gap-4">
          {devOtpHint ? (
            <p
              className="rounded-md border border-warning-soft bg-warning-soft px-3 py-2 text-sm text-warning"
              role="status"
            >
              Development mode: use OTP{" "}
              <span className="font-mono font-semibold">{devOtpHint}</span> (no email/SMS
              sent). Ensure the API is running with{" "}
              <code className="text-xs">AUTH_DEV_BYPASS=true</code> and restart it after
              changing <code className="text-xs">backend/.env</code>.
            </p>
          ) : null}
          <p className="text-sm text-muted-foreground">
            Enter the 6-digit code sent via{" "}
            {otpChannel === "sms" ? "SMS" : otpChannel === "whatsapp" ? "WhatsApp" : "email"} to{" "}
            {otpChannel === "email" ? credentialsForm.getValues("email") : "your registered phone"}.
            {otpRemainingSec > 0 ? (
              <span className="ml-1 text-warning">
                Expires in {Math.floor(otpRemainingSec / 60)}:
                {(otpRemainingSec % 60).toString().padStart(2, "0")}
              </span>
            ) : expiresAt ? (
              <span className="ml-1 text-destructive">Expired</span>
            ) : null}
          </p>
          <label className="grid gap-1 text-sm" htmlFor="admin-otp">
            Login code
            <input
              id="admin-otp"
              value={otp}
              onChange={(event) => setOtp(normalizeOtpCodeInput(event.target.value))}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="000000"
              className="h-11 rounded-md border border-border bg-background px-3 text-center text-sm tracking-[0.3em]"
            />
          </label>
          <TurnstileField
            required={turnstileRequired}
            misconfigured={turnstileMisconfigured}
            siteKey={turnstileSiteKey}
            widgetKey={`admin-login-otp-${turnstileWidgetKey}`}
            onTokenChange={onTurnstileTokenChange}
            onLoadError={setTurnstileLoadError}
            loadError={turnstileLoadError}
          />
          <div className="flex items-center justify-between">
            <button
              type="button"
              className="text-sm text-muted-foreground underline-offset-4 hover:underline"
              onClick={() => setStep("credentials")}
            >
              Use different email
            </button>
            <button
              type="button"
              disabled={codeStep !== null || resendCooldown > 0 || (turnstileRequired && !turnstileReady)}
              onClick={() => void codeGate.run("resend", handleResendOtp)}
              className="text-sm text-primary underline-offset-4 hover:underline disabled:text-muted-foreground disabled:no-underline"
            >
              {codeStep === "resend"
                ? "Sending code…"
                : resendCooldown > 0
                  ? `Resend in ${resendCooldown}s`
                  : turnstileRequired && !turnstileReady
                    ? "Complete security check to resend"
                    : "Resend code"}
            </button>
          </div>
          <button
            type="submit"
            className="inline-flex h-11 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-60"
            disabled={codeStep !== null || !isCompleteOtpCode(otp)}
          >
            {codeStep === "verify" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
            {codeStep === "verify" ? "Signing in…" : "Verify and sign in"}
          </button>
        </form>
      )}

      <AuthErrorBanner message={error} />
    </div>
  );
}
