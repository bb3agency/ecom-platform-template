"use client";

import { useState, useEffect, useCallback } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { RefreshCw } from "lucide-react";
import {
  getApiErrorMessage,
  getCustomerOtpErrorMessage,
  getRetryAfterSeconds,
} from "@/lib/error-messages";
import { customerCodeChannel } from "@/lib/customer-code-channel";
import { getOtpChannelConfig, sendOtp, verifyOtpAndSignup, type OtpChannelConfigResponse } from "@/lib/auth-api";
import { signupPhoneInputSchema } from "@/lib/validators";
import { AuthErrorBanner } from "@/components/auth/AuthErrorBanner";
import { TurnstileChallenge } from "@/components/auth/TurnstileChallenge";
import {
  TURNSTILE_MISCONFIGURED_MESSAGE,
  useAuthTurnstile,
} from "@/hooks/use-auth-turnstile";
import type { AuthSession } from "@/types/user";

/** Used unless the store says it sends codes by email. */
const SIGNUP_OTP_CHANNEL = "whatsapp" as const;

const OTP_RESEND_COOLDOWN = 60;

type FormValues = z.infer<typeof signupPhoneInputSchema>;

interface SignupPhoneFormProps {
  onSuccess: (session: AuthSession) => Promise<void> | void;
}

export function SignupPhoneForm({ onSuccess }: SignupPhoneFormProps) {
  const [error, setError] = useState<string | null>(null);
  const [otpSent, setOtpSent] = useState(false);
  const [otpInfo, setOtpInfo] = useState<string | null>(null);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [resending, setResending] = useState(false);
  const [codeChannel, setCodeChannel] = useState<OtpChannelConfigResponse["channel"] | null>(null);
  /** The store sends its codes only by email, so the address is needed before a code can be sent. */
  const codeByEmail = codeChannel === "email";

  const {
    required: turnstileRequired,
    ready: turnstileReady,
    misconfigured: turnstileMisconfigured,
    siteKey: turnstileSiteKey,
    widgetKey,
    turnstileField,
    onTurnstileTokenChange,
    bumpTurnstileWidget,
    turnstileLoadError,
    setTurnstileLoadError,
  } = useAuthTurnstile();

  useEffect(() => {
    getOtpChannelConfig()
      .then((config) => setCodeChannel(customerCodeChannel(config)))
      .catch(() => {/* non-fatal: the server still refuses a code it cannot send */ });
  }, []);

  // Countdown timer
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const id = setTimeout(() => setResendCooldown((c) => c - 1), 1000);
    return () => clearTimeout(id);
  }, [resendCooldown]);

  const form = useForm<FormValues>({
    resolver: zodResolver(signupPhoneInputSchema),
    defaultValues: { phone: "", otp: "", firstName: "", lastName: "", email: "" },
  });

  const doSendOtp = useCallback(async () => {
    const { phone, email } = form.getValues();
    const result = await sendOtp({
      phone,
      channel: codeByEmail ? "email" : SIGNUP_OTP_CHANNEL,
      ...(email ? { email } : {}),
      ...turnstileField,
    });
    return result;
  }, [codeByEmail, form, turnstileField]);

  const send = async () => {
    if (turnstileMisconfigured) {
      setError(TURNSTILE_MISCONFIGURED_MESSAGE);
      return;
    }
    if (turnstileRequired && !turnstileReady) {
      setError("Complete the security check below before requesting an OTP.");
      return;
    }
    const isValid = await form.trigger(["phone", "email"]);
    if (!isValid) return;
    if (codeByEmail && !form.getValues("email")) {
      form.setError("email", { message: "Enter your email address. The code is sent there." });
      return;
    }

    try {
      setError(null);
      setOtpInfo("Sending OTP…");
      const result = await doSendOtp();
      setOtpInfo(result.message);
      setOtpSent(true);
      setResendCooldown(OTP_RESEND_COOLDOWN);
    } catch (err) {
      setOtpInfo(null);
      setError(getApiErrorMessage(err));
    } finally {
      bumpTurnstileWidget(); // the token was used up by this request
    }
  };

  const handleResend = async () => {
    if (resendCooldown > 0 || resending) return;
    setResending(true);
    setError(null);
    setOtpInfo(null);
    bumpTurnstileWidget();
    await new Promise((r) => setTimeout(r, 300));
    try {
      const result = await doSendOtp();
      setOtpInfo(`OTP resent. ${result.message}`);
      setResendCooldown(OTP_RESEND_COOLDOWN);
      form.resetField("otp");
    } catch (err) {
      const retryAfter = getRetryAfterSeconds(err);
      if (retryAfter !== null) setResendCooldown(retryAfter);
      setError(getApiErrorMessage(err));
    } finally {
      setResending(false);
    }
  };

  const submit = form.handleSubmit(async (values) => {
    try {
      setError(null);
      const session = await verifyOtpAndSignup({
        phone: values.phone,
        otp: values.otp,
        firstName: values.firstName || undefined,
        lastName: values.lastName || undefined,
        email: values.email || undefined,
      });
      await onSuccess(session);
    } catch (err) {
      setError(getCustomerOtpErrorMessage(err));
    }
  });

  return (
    <form method="post" onSubmit={submit} className="grid gap-5">
      <p className="text-sm font-medium text-muted-foreground">
        {codeByEmail
          ? "Enter your mobile number and email address. A one-time code will be sent to your email."
          : `Enter your mobile number. A one-time code will be sent ${codeChannel === "whatsapp" ? "via WhatsApp" : codeChannel === "sms" ? "by SMS" : "to it"}.`}
      </p>

      <div className="grid gap-1.5">
        <label htmlFor="phone" className="text-sm font-bold text-primary">
          Mobile Number <span className="font-normal text-destructive">*</span>
        </label>
        <input
          id="phone"
          type="tel"
          autoComplete="tel"
          placeholder="9876543210"
          className="h-12 w-full rounded-full border border-border bg-muted px-4 text-sm font-medium text-primary placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
          aria-invalid={form.formState.errors.phone ? true : undefined}
          aria-describedby={form.formState.errors.phone ? "phone-error" : undefined}
          {...form.register("phone")}
        />
        {form.formState.errors.phone && (
          <p id="phone-error" className="text-xs font-bold text-destructive">{form.formState.errors.phone.message}</p>
        )}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div className="grid gap-1.5">
          <label htmlFor="otp-firstName" className="text-sm font-bold text-primary">
            First Name <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <input
            id="otp-firstName"
            type="text"
            placeholder="Ravi"
            autoComplete="given-name"
            className="h-12 w-full rounded-full border border-border bg-muted px-4 text-sm font-medium text-primary placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
            {...form.register("firstName")}
          />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor="otp-lastName" className="text-sm font-bold text-primary">
            Last Name <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <input
            id="otp-lastName"
            type="text"
            placeholder="Kumar"
            autoComplete="family-name"
            className="h-12 w-full rounded-full border border-border bg-muted px-4 text-sm font-medium text-primary placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
            {...form.register("lastName")}
          />
        </div>
      </div>

      <div className="grid gap-1.5">
        <label htmlFor="signup-email" className="text-sm font-bold text-primary">
          Email{" "}
          {codeByEmail ? (
            <span className="font-normal text-destructive">*</span>
          ) : (
            <span className="font-normal text-muted-foreground">(optional)</span>
          )}
        </label>
        <input
          id="signup-email"
          type="email"
          autoComplete="email"
          className="h-12 w-full rounded-full border border-border bg-muted px-4 text-sm font-medium text-primary placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
          aria-invalid={form.formState.errors.email ? true : undefined}
          aria-describedby={form.formState.errors.email ? "signup-email-error" : undefined}
          {...form.register("email")}
        />
        {form.formState.errors.email && (
          <p id="signup-email-error" className="text-xs font-bold text-destructive">{form.formState.errors.email.message}</p>
        )}
      </div>

      {/* Turnstile for send-otp call */}
      <TurnstileChallenge
        siteKey={turnstileSiteKey}
        key={widgetKey}
        onTokenChange={onTurnstileTokenChange}
        onLoadError={setTurnstileLoadError}
      />
      {turnstileMisconfigured ? (
        <p className="text-xs text-destructive" role="alert">
          {TURNSTILE_MISCONFIGURED_MESSAGE}
        </p>
      ) : null}
      {turnstileLoadError && (
        <p className="text-xs font-bold text-destructive" role="alert">{turnstileLoadError}</p>
      )}

      <div className="flex items-center gap-3">
        <button
          type="button"
          className="h-12 flex-1 rounded-full border-2 border-border bg-white px-6 text-sm font-bold text-primary transition-colors hover:border-ring disabled:cursor-not-allowed disabled:opacity-60"
          onClick={() => void send()}
          disabled={
            form.formState.isSubmitting ||
            (turnstileRequired && !turnstileReady)
          }
        >
          Send OTP
        </button>

        {otpSent && (
          <button
            type="button"
            onClick={() => void handleResend()}
            disabled={resendCooldown > 0 || resending || (turnstileRequired && !turnstileReady)}
            className="flex items-center gap-1.5 text-xs font-bold text-accent transition-colors hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className="size-3" aria-hidden />
            {resending ? "Resending…" : resendCooldown > 0 ? `${resendCooldown}s` : "Resend"}
          </button>
        )}
      </div>

      {otpInfo && <p className="text-xs font-bold text-success" role="status">{otpInfo}</p>}

      <div className="grid gap-1.5">
        <label htmlFor="signup-otp" className="text-sm font-bold text-primary">OTP</label>
        <input
          id="signup-otp"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          className="h-12 w-full rounded-full border border-border bg-muted px-4 text-center text-lg font-bold tracking-[0.5em] text-primary focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
          aria-invalid={form.formState.errors.otp ? true : undefined}
          aria-describedby={form.formState.errors.otp ? "signup-otp-error" : undefined}
          {...form.register("otp")}
        />
        {form.formState.errors.otp && (
          <p id="signup-otp-error" className="text-xs font-bold text-destructive">{form.formState.errors.otp?.message}</p>
        )}
      </div>

      <AuthErrorBanner message={error} />

      <button
        type="submit"
        className="mt-2 h-12 w-full rounded-full bg-primary px-8 text-sm font-bold text-white transition-transform hover:-translate-y-1 hover:bg-accent/90 hover:shadow-lg disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:translate-y-0"
        disabled={form.formState.isSubmitting}
      >
        {form.formState.isSubmitting ? "Creating account…" : "Create account"}
      </button>
    </form>
  );
}
