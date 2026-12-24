"use client";

import { useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { registerWithEmail } from "@/lib/auth-api";
import { getApiErrorMessage } from "@/lib/error-messages";
import { emailRegisterInputSchema } from "@/lib/validators";
import { AuthErrorBanner } from "@/components/auth/AuthErrorBanner";
import { TurnstileChallenge } from "@/components/auth/TurnstileChallenge";
import {
  TURNSTILE_MISCONFIGURED_MESSAGE,
  useAuthTurnstile,
} from "@/hooks/use-auth-turnstile";
import type { AuthSession } from "@/types/user";

const formSchema = emailRegisterInputSchema;
type FormValues = z.infer<typeof formSchema>;

interface EmailRegisterFormProps {
  onSuccess: (session: AuthSession) => Promise<void> | void;
}

export function EmailRegisterForm({ onSuccess }: EmailRegisterFormProps) {
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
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
    resolver: zodResolver(formSchema),
    defaultValues: {
      firstName: "",
      lastName: "",
      phone: "",   // optional — empty string is treated as absent
      email: "",
      password: "",
    },
  });

  const handleSubmit = form.handleSubmit(async (values) => {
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
      setInfo("Creating account...");
      // Strip empty phone so the backend receives undefined (not an empty string).
      const phone = values.phone?.trim() || undefined;
      const session = await registerWithEmail({ ...values, phone, ...turnstileField });
      await onSuccess(session);
    } catch (err) {
      setInfo(null);
      setError(getApiErrorMessage(err));
      bumpTurnstileWidget(); // the token was used up by this request
    }
  });

  return (
    <form method="post" onSubmit={handleSubmit} className="grid gap-5">
      <div className="grid gap-4 md:grid-cols-2">
        <div className="grid gap-1.5">
          <label htmlFor="firstName" className="text-sm font-bold text-primary">
            First Name
          </label>
          <input
            id="firstName"
            type="text"
            className="h-12 w-full rounded-full border border-border bg-muted px-4 text-sm font-medium text-primary placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
            aria-invalid={form.formState.errors.firstName ? true : undefined}
            aria-describedby={form.formState.errors.firstName ? "firstName-error" : undefined}
            {...form.register("firstName")}
          />
          <p id="firstName-error" className="text-xs font-bold text-destructive">
            {form.formState.errors.firstName?.message}
          </p>
        </div>

        <div className="grid gap-1.5">
          <label htmlFor="lastName" className="text-sm font-bold text-primary">
            Last Name
          </label>
          <input
            id="lastName"
            type="text"
            className="h-12 w-full rounded-full border border-border bg-muted px-4 text-sm font-medium text-primary placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
            aria-invalid={form.formState.errors.lastName ? true : undefined}
            aria-describedby={form.formState.errors.lastName ? "lastName-error" : undefined}
            {...form.register("lastName")}
          />
          <p id="lastName-error" className="text-xs font-bold text-destructive">
            {form.formState.errors.lastName?.message}
          </p>
        </div>
      </div>

      <div className="grid gap-1.5">
        <label htmlFor="phone-reg" className="text-sm font-bold text-primary">
          Phone Number{" "}
          <span className="font-normal text-muted-foreground">(optional)</span>
        </label>
        <input
          id="phone-reg"
          type="tel"
          autoComplete="tel"
          placeholder="9876543210"
          className="h-12 w-full rounded-full border border-border bg-muted px-4 text-sm font-medium text-primary placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
          aria-invalid={form.formState.errors.phone ? true : undefined}
          aria-describedby={form.formState.errors.phone ? "phone-reg-error" : undefined}
          {...form.register("phone")}
        />
        <p id="phone-reg-error" className="text-xs font-bold text-destructive">{form.formState.errors.phone?.message}</p>
      </div>

      <div className="grid gap-1.5">
        <label htmlFor="email-reg" className="text-sm font-bold text-primary">
          Email
        </label>
        <input
          id="email-reg"
          type="email"
          autoComplete="email"
          className="h-12 w-full rounded-full border border-border bg-muted px-4 text-sm font-medium text-primary placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
          aria-invalid={form.formState.errors.email ? true : undefined}
          aria-describedby={form.formState.errors.email ? "email-reg-error" : undefined}
          {...form.register("email")}
        />
        <p id="email-reg-error" className="text-xs font-bold text-destructive">{form.formState.errors.email?.message}</p>
      </div>

      <div className="grid gap-1.5">
        <label htmlFor="password-reg" className="text-sm font-bold text-primary">
          Password
        </label>
        <input
          id="password-reg"
          type="password"
          autoComplete="new-password"
          className="h-12 w-full rounded-full border border-border bg-muted px-4 text-sm font-medium text-primary placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
          aria-invalid={form.formState.errors.password ? true : undefined}
          aria-describedby={form.formState.errors.password ? "password-reg-error" : undefined}
          {...form.register("password")}
        />
        <p id="password-reg-error" className="text-xs font-bold text-destructive">
          {form.formState.errors.password?.message}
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
        <p className="text-xs font-bold text-destructive" role="alert">
          {turnstileLoadError}
        </p>
      ) : null}

      {info && !error ? <p className="text-xs font-bold text-success" role="status">{info}</p> : null}
      <AuthErrorBanner message={error} />

      <button
        type="submit"
        className="mt-2 h-12 w-full rounded-full bg-primary px-8 text-sm font-bold text-white transition-transform hover:-translate-y-1 hover:bg-accent/90 hover:shadow-lg disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:translate-y-0"
        disabled={form.formState.isSubmitting || (turnstileRequired && !turnstileReady)}
      >
        {form.formState.isSubmitting ? "Processing..." : "Create account"}
      </button>
    </form>
  );
}
