"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { consumeAdminInvite, sendAdminSetupOtp } from "@/lib/admin-setup-api";
import { createCountdown } from "@/lib/countdown";
import { getInviteSetupErrorMessage } from "@/lib/error-messages";
import { isCompleteOtpCode, normalizeOtpCodeInput } from "@/lib/otp-code";
import { getServerClockOffsetMs } from "@/lib/server-clock";
import { Eye, EyeOff, Loader2, CheckCircle2, Lock, User, Phone } from "lucide-react";

const RESEND_COOLDOWN_SEC = 60;

interface AdminSetupFormProps {
  token: string;
}

export function AdminSetupForm({ token }: AdminSetupFormProps) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [otp, setOtp] = useState("");
  const [step, setStep] = useState<"details" | "otp">("details");
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [otpRemainingSec, setOtpRemainingSec] = useState(0);
  /** Codes sent so far: each new one restarts the resend cooldown. */
  const [codesSent, setCodesSent] = useState(0);
  const [resendCooldown, setResendCooldown] = useState(0);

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

  async function requestOtp() {
    setError(null);
    setIsLoading(true);
    try {
      const response = await sendAdminSetupOtp({
        token,
        name: name.trim(),
        password,
        ...(phone.trim() ? { phone } : {}),
      });
      setStep("otp");
      setExpiresAt(response.expiresAt);
      setCodesSent((n) => n + 1);
    } catch (err) {
      setError(getInviteSetupErrorMessage(err));
    } finally {
      setIsLoading(false);
    }
  }

  async function handleResendOtp() {
    if (resendCooldown > 0) return;
    setError(null);
    setIsLoading(true);
    try {
      const response = await sendAdminSetupOtp({
        token,
        name: name.trim(),
        password,
        ...(phone.trim() ? { phone } : {}),
      });
      setExpiresAt(response.expiresAt);
      setCodesSent((n) => n + 1);
    } catch (err) {
      setError(getInviteSetupErrorMessage(err));
    } finally {
      setIsLoading(false);
    }
  }

  async function consumeInvite() {
    setError(null);
    setIsLoading(true);
    try {
      await consumeAdminInvite({ token, otp: normalizeOtpCodeInput(otp) });
      router.replace("/admin/login");
    } catch (err) {
      setError(getInviteSetupErrorMessage(err));
    } finally {
      setIsLoading(false);
    }
  }

  const canSubmitDetails =
    name.trim().length > 0 && password.trim().length >= 8;

  return (
    <section className="mx-auto grid w-full max-w-xl gap-5 rounded-xl border border-border bg-white p-6 shadow-sm">
      <div>
        <h1 className="font-heading text-2xl font-semibold text-primary">Admin setup</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Complete your invite onboarding using OTP via email.
        </p>
      </div>

      {/* Step progress */}
      <div className="flex items-center gap-2">
        <div
          className={`flex h-7 w-7 items-center justify-center rounded-full text-xs font-semibold ${
 step === "details"
              ? "bg-primary text-white"
              : "bg-primary text-white"
          }`}
        >
          {step === "otp" ? <CheckCircle2 className="h-4 w-4" /> : "1"}
        </div>
        <div className="h-0.5 flex-1 bg-border">
          <div
            className={`h-full bg-primary transition-all ${
 step === "otp" ? "w-full" : "w-0"
            }`}
          />
        </div>
        <div
          className={`flex h-7 w-7 items-center justify-center rounded-full text-xs font-semibold ${
 step === "otp"
              ? "bg-primary text-white"
              : "border border-border text-muted-foreground"
          }`}
        >
          2
        </div>
      </div>
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>Account details</span>
        <span>Verify OTP</span>
      </div>

      {step === "details" ? (
        <div className="grid min-w-0 grid-cols-1 gap-4">
          <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-primary">
            <span className="flex items-center gap-1.5">
              <User className="h-3.5 w-3.5 text-muted-foreground" />
              Full name
            </span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="John Doe"
              className="h-11 rounded-lg border border-border bg-muted/30 px-3 text-sm text-primary placeholder:text-muted-foreground/60 focus:border-ring focus:outline-none"
              required
            />
          </label>

          <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-primary">
            <span className="flex items-center gap-1.5">
              <Phone className="h-3.5 w-3.5 text-muted-foreground" />
              Phone (optional)
            </span>
            <input
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              placeholder="+91 98765 43210"
              className="h-11 rounded-lg border border-border bg-muted/30 px-3 text-sm text-primary placeholder:text-muted-foreground/60 focus:border-ring focus:outline-none"
            />
          </label>

          <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-primary">
            <span className="flex items-center gap-1.5">
              <Lock className="h-3.5 w-3.5 text-muted-foreground" />
              Password
            </span>
            <div className="relative">
              <input
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                type={showPassword ? "text" : "password"}
                placeholder="Min. 8 characters"
                minLength={8}
                className="h-11 w-full rounded-lg border border-border bg-muted/30 px-3 pr-10 text-sm text-primary placeholder:text-muted-foreground/60 focus:border-ring focus:outline-none"
                required
              />
              <button
                type="button"
                tabIndex={-1}
                onClick={() => setShowPassword((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-primary"
                aria-label={showPassword ? "Hide password" : "Show password"}
              >
                {showPassword ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </button>
            </div>
          </label>

          <button
            type="button"
            onClick={requestOtp}
            disabled={isLoading || !canSubmitDetails}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-white transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isLoading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Sending OTP…
              </>
            ) : (
              "Send OTP"
            )}
          </button>
        </div>
      ) : (
        <div className="grid min-w-0 grid-cols-1 gap-4">
          <p className="text-sm text-muted-foreground">
            Enter the 6-digit OTP sent to your email.
            {otpRemainingSec > 0 ? (
              <span className="ml-1 text-warning">
                Expires in {Math.floor(otpRemainingSec / 60)}:
                {(otpRemainingSec % 60).toString().padStart(2, "0")}
              </span>
            ) : expiresAt ? (
              <span className="ml-1 text-destructive">Expired</span>
            ) : null}
          </p>

          <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-primary">
            OTP code
            <input
              value={otp}
              onChange={(event) => setOtp(normalizeOtpCodeInput(event.target.value))}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
              minLength={6}
              maxLength={6}
              className="h-11 rounded-lg border border-border bg-muted/30 px-3 text-center text-sm tracking-[0.3em] text-primary placeholder:text-muted-foreground/60 focus:border-ring focus:outline-none"
              required
            />
          </label>

          <div className="flex items-center justify-between">
            <button
              type="button"
              className="text-sm text-muted-foreground underline-offset-4 hover:underline"
              onClick={() => setStep("details")}
            >
              Back to details
            </button>
            <button
              type="button"
              disabled={resendCooldown > 0}
              onClick={() => void handleResendOtp()}
              className="text-sm text-primary underline-offset-4 hover:underline disabled:text-muted-foreground disabled:no-underline"
            >
              {resendCooldown > 0
                ? `Resend in ${resendCooldown}s`
                : "Resend OTP"}
            </button>
          </div>

          <button
            type="button"
            onClick={consumeInvite}
            disabled={isLoading || !isCompleteOtpCode(otp)}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-white transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isLoading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Completing setup…
              </>
            ) : (
              <>
                <CheckCircle2 className="h-4 w-4" />
                Complete setup
              </>
            )}
          </button>
        </div>
      )}

      {error ? (
        <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}
