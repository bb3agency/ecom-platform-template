"use client";

import { useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { requestPasswordReset } from "@/lib/auth-api";
import { getApiErrorMessage } from "@/lib/error-messages";
import { forgotPasswordInputSchema } from "@/lib/validators";
import { AuthErrorBanner } from "@/components/auth/AuthErrorBanner";
import { TurnstileChallenge } from "@/components/auth/TurnstileChallenge";
import {
  TURNSTILE_MISCONFIGURED_MESSAGE,
  useAuthTurnstile,
} from "@/hooks/use-auth-turnstile";

type FormValues = z.infer<typeof forgotPasswordInputSchema>;

export function ForgotPasswordForm() {
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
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
  const form = useForm<FormValues>({
    resolver: zodResolver(forgotPasswordInputSchema),
    defaultValues: { email: "" },
  });

  const submit = form.handleSubmit(async (values) => {
    if (turnstileMisconfigured) {
      setError(TURNSTILE_MISCONFIGURED_MESSAGE);
      return;
    }
    if (turnstileRequired && !turnstileReady) {
      setError("Complete the security check below, then try again.");
      return;
    }
    try {
      setError(null);
      const result = await requestPasswordReset({ ...values, ...turnstileField });
      setSuccessMessage(result.message);
    } catch (err) {
      setSuccessMessage(null);
      setError(getApiErrorMessage(err));
    } finally {
      bumpTurnstileWidget(); // the token was used up by this request
    }
  });

  return (
    <form method="post" onSubmit={submit} className="grid gap-4">
      <div className="grid gap-1">
        <label htmlFor="email" className="text-sm font-medium">
          Account email
        </label>
        <input
          id="email"
          type="email"
          autoComplete="email"
          className="h-11 rounded-md border border-border bg-background px-3 text-sm"
          aria-invalid={form.formState.errors.email ? true : undefined}
          aria-describedby={form.formState.errors.email ? "email-error" : undefined}
          {...form.register("email")}
        />
        <p id="email-error" className="text-xs text-destructive">
          {form.formState.errors.email?.message}
        </p>
      </div>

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
      {turnstileLoadError ? (
        <p className="text-xs text-destructive" role="alert">
          {turnstileLoadError}
        </p>
      ) : null}

      <AuthErrorBanner message={error} />

      {successMessage ? (
        <p
          className="rounded-md border border-success/30 bg-success/10 px-3 py-2 text-sm text-success"
          role="status"
        >
          {successMessage}
        </p>
      ) : null}

      <button
        type="submit"
        className="h-11 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-60"
        disabled={form.formState.isSubmitting || (turnstileRequired && !turnstileReady)}
      >
        {form.formState.isSubmitting ? "Submitting..." : "Send reset link"}
      </button>
    </form>
  );
}
