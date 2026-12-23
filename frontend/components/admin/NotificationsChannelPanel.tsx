"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Mail,
  MessageSquare,
  MessagesSquare,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  ShieldAlert,
} from "lucide-react";
import { SettingsLoadError } from "@/components/admin/SettingsLoadError";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { createIdempotencyKey } from "@/lib/idempotency";
import { changedFields } from "@/lib/admin-changed-fields";
import { getApiErrorMessage } from "@/lib/error-messages";
import { toast } from "@/lib/toast";
import type {
  AdminNotificationSettings,
  NotificationProviderAvailability,
} from "@/lib/admin-api";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Customer-facing templates where per-template routing makes sense.
// The password reset link always goes by EMAIL, so it is not listed.
// Internal/ops templates (LowStockAlert, AdminInvite, OpsActionOtp, etc.)
// are intentionally excluded — they always use EMAIL and are ops-controlled.
// ---------------------------------------------------------------------------
const CUSTOMER_TEMPLATES: Array<{ id: string; label: string; hint: string }> = [
  {
    id: "OrderConfirmed",
    label: "Order confirmed",
    hint: "Sent immediately after a successful order placement",
  },
  {
    id: "PaymentFailed",
    label: "Payment failed",
    hint: "Sent when a prepaid payment attempt fails",
  },
  {
    id: "OrderShipped",
    label: "Order shipped",
    hint: "Sent when admin marks the order as shipped",
  },
  {
    id: "OutForDelivery",
    label: "Out for delivery",
    hint: "Sent when the shipment reaches out-for-delivery status",
  },
  {
    id: "FailedDelivery",
    label: "Delivery attempt failed",
    hint: "Sent when the courier could not deliver the parcel",
  },
  {
    id: "OrderDelivered",
    label: "Order delivered",
    hint: "Sent when delivery is confirmed",
  },
  {
    id: "OrderCancelled",
    label: "Order cancelled",
    hint: "Sent when an order is cancelled by admin or customer",
  },
  {
    id: "ReturnRequestUpdate",
    label: "Return request update",
    hint: "Sent when you approve/decline a return, mark items picked up, or process the refund",
  },
  {
    id: "OtpVerification",
    label: "OTP / verification code",
    hint: "Delivery channel for login and identity verification OTPs",
  },
  {
    id: "CustomerOtpVerification",
    label: "Customer OTP",
    hint: "Customer-specific OTP messages",
  },
];

type Channel = "EMAIL" | "SMS" | "WHATSAPP";

// ---------------------------------------------------------------------------
// Provider badge — shows whether a provider is configured in ops or not
// ---------------------------------------------------------------------------
interface ProviderBadgeProps {
  provisioned: boolean;
  label: string;
}
function ProviderBadge({ provisioned, label }: ProviderBadgeProps) {
  if (provisioned) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-xs font-semibold text-success ring-1 ring-success/30">
        <CheckCircle2 className="size-3" aria-hidden />
        {label}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-xs font-semibold text-warning ring-1 ring-ring">
      <ShieldAlert className="size-3" aria-hidden />
      Not configured
    </span>
  );
}

// ---------------------------------------------------------------------------
// "Channel not configured" callout — shown when a channel selected in routing
// is not provisioned in ops
// ---------------------------------------------------------------------------
interface UnconfiguredCalloutProps {
  channel: Channel;
  smsProvider: string | null;
}
function UnconfiguredCallout({ channel, smsProvider }: UnconfiguredCalloutProps) {
  const msgs: Record<Channel, string> = {
    EMAIL:
      "Email is not configured. The platform admin needs to set RESEND_API_KEY and enable NOTIFY_EMAIL_ENABLED in the ops config before email notifications will send.",
    SMS:
      smsProvider
        ? `SMS (${smsProvider}) is not configured. The platform admin needs to provision the API key for this provider in ops config.`
        : "SMS is not configured. The platform admin needs to set the SMS provider and its API key in ops config before SMS notifications will send.",
    WHATSAPP:
      "WhatsApp is not configured. The platform admin needs to provision META_WHATSAPP_ACCESS_TOKEN and META_WHATSAPP_PHONE_NUMBER_ID in ops config.",
  };

  return (
    <div className="mt-1.5 flex items-start gap-2 rounded-lg border border-warning-soft bg-warning-soft p-3 text-xs text-warning">
      <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
      <p>{msgs[channel]}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Channel toggle card
// ---------------------------------------------------------------------------
interface ChannelCardProps {
  icon: React.ReactNode;
  title: string;
  description: string;
  enabled: boolean;
  provisioned: boolean;
  providerLabel: string;
  disabled: boolean;
  onChange: (val: boolean) => void;
  providerNote?: string;
}
function ChannelCard({
  icon,
  title,
  description,
  enabled,
  provisioned,
  providerLabel,
  disabled,
  onChange,
  providerNote,
}: ChannelCardProps) {
  return (
    <div
      className={cn(
        "rounded-xl border p-4 sm:p-5 transition-colors",
        enabled && provisioned
          ? "border-success/30 bg-success/10"
          : enabled && !provisioned
          ? "border-warning-soft bg-warning-soft"
          : "border-border bg-card"
      )}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <div
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-lg",
              provisioned ? "bg-success/10 text-success" : "bg-muted text-muted-foreground"
            )}
          >
            {icon}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-foreground">{title}</span>
              <ProviderBadge provisioned={provisioned} label={providerLabel} />
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
            {providerNote && (
              <p className="mt-1 text-xs text-muted-foreground/70">{providerNote}</p>
            )}
          </div>
        </div>

        {/* Toggle */}
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          disabled={disabled}
          onClick={() => onChange(!enabled)}
          className={cn(
            "relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50",
            enabled ? "bg-primary" : "bg-input"
          )}
        >
          <span
            className={cn(
              "pointer-events-none inline-block size-5 rounded-full bg-background shadow-lg ring-0 transition-transform",
              enabled ? "translate-x-5" : "translate-x-0"
            )}
          />
        </button>
      </div>

      {/* Warn when enabled but not provisioned */}
      {enabled && !provisioned && (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-warning-soft bg-white px-3 py-2.5 text-xs text-warning">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
          <span>
            This channel is enabled in your store settings but{" "}
            <strong>has not been configured by your platform admin</strong>. Notifications using
            this channel will silently fail until ops configures the provider keys.
          </span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main panel
// ---------------------------------------------------------------------------
const CHANNEL_ORDER: Channel[] = ["EMAIL", "SMS", "WHATSAPP"];

/** The channels of every listed notification, in one fixed order. Email when none is stored. */
function savedChannels(settings: AdminNotificationSettings): Record<string, Channel[]> {
  const channels: Record<string, Channel[]> = {};
  for (const { id } of CUSTOMER_TEMPLATES) {
    // Older rows hold one channel as plain text.
    const stored = settings.primaryChannels[id] as Channel[] | Channel | undefined;
    const list = CHANNEL_ORDER.filter((ch) => (Array.isArray(stored) ? stored.includes(ch) : stored === ch));
    channels[id] = list.length > 0 ? list : ["EMAIL"];
  }
  return channels;
}

export function NotificationsChannelPanel() {
  const api = useAuthenticatedApi();
  const { adminUser } = useAdminAuth();
  const canWrite = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.settingsWrite);

  const [settings, setSettings] = useState<AdminNotificationSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);

  function retryLoad() {
    setError(null);
    setLoadAttempt((attempt) => attempt + 1);
  }

  // Surface transient error/success as global toast popups instead of large in-panel banners.
  useEffect(() => {
    if (error) toast.error(error);
  }, [error]);
  useEffect(() => {
    if (success) toast.success(success);
  }, [success]);

  // Local form state
  const [emailEnabled, setEmailEnabled] = useState(true);
  const [smsEnabled, setSmsEnabled] = useState(false);
  const [whatsappEnabled, setWhatsappEnabled] = useState(false);
  const [channelSelections, setChannelSelections] = useState<Record<string, Channel[]>>({});

  const showSaved = useCallback((result: AdminNotificationSettings) => {
    setSettings(result);
    setEmailEnabled(result.emailEnabled);
    setSmsEnabled(result.smsEnabled);
    setWhatsappEnabled(result.whatsappEnabled);
    setChannelSelections(savedChannels(result));
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void api<AdminNotificationSettings>("/admin/settings/notifications")
      .then((result) => {
        if (cancelled) return;
        showSaved(result);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(getApiErrorMessage(err));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [api, loadAttempt, showSaved]);

  const availability: NotificationProviderAvailability = settings?.providerAvailability ?? {
    emailProvisioned: false,
    smsProvisioned: false,
    whatsappProvisioned: false,
    otpWhatsappEnabled: false,
    smsProvider: null,
  };

  // OTP rows: WhatsApp carries an extra platform gate (ops OTP_WHATSAPP_ENABLED). A merchant can
  // toggle WhatsApp for OTP, but it only actually sends once ops enables the kill-switch.
  const OTP_TEMPLATE_IDS = new Set(["OtpVerification", "CustomerOtpVerification"]);

  function isChannelAvailable(ch: Channel): boolean {
    if (ch === "EMAIL") return availability.emailProvisioned;
    if (ch === "SMS") return availability.smsProvisioned;
    if (ch === "WHATSAPP") return availability.whatsappProvisioned;
    return false;
  }

  function toggleChannel(templateId: string, ch: Channel) {
    if (!canWrite) return;
    setChannelSelections((prev) => {
      const cur = prev[templateId] ?? ["EMAIL"];
      const next = CHANNEL_ORDER.filter((c) => (c === ch ? !cur.includes(ch) : cur.includes(c)));
      return { ...prev, [templateId]: next };
    });
  }

  // Count templates that have a selected channel which is not provisioned
  const misconfiguredTemplates = CUSTOMER_TEMPLATES.filter((t) =>
    (channelSelections[t.id] ?? ["EMAIL"]).some((ch) => !isChannelAvailable(ch))
  ).length;

  async function handleSave() {
    if (!canWrite || !settings) return;
    // The backend sends by email when no channel is chosen, so "none" cannot be saved.
    const withoutChannel = CUSTOMER_TEMPLATES.filter((t) => channelSelections[t.id]?.length === 0);
    if (withoutChannel.length > 0) {
      toast.error(`Choose at least one channel for: ${withoutChannel.map((t) => t.label).join(", ")}.`);
      return;
    }
    const primaryChannels = changedFields(savedChannels(settings), channelSelections);
    const changes = {
      ...changedFields(
        {
          emailEnabled: settings.emailEnabled,
          smsEnabled: settings.smsEnabled,
          whatsappEnabled: settings.whatsappEnabled,
        },
        { emailEnabled, smsEnabled, whatsappEnabled },
      ),
      ...(Object.keys(primaryChannels).length > 0 ? { primaryChannels } : {}),
    };
    if (Object.keys(changes).length === 0) {
      toast.info("No changes to save.");
      return;
    }
    setIsSubmitting(true);
    setError(null);
    setSuccess(null);

    try {
      const updated = await api<AdminNotificationSettings>("/admin/settings/notifications", {
        method: "PATCH",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify(changes),
      });
      showSaved(updated);
      setSuccess("Notification settings saved.");
      setTimeout(() => setSuccess(null), 4000);
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setIsSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!settings) {
    return (
      <SettingsLoadError
        message={error ?? "Check your connection and try again."}
        onRetry={retryLoad}
      />
    );
  }

  const smsProviderLabel =
    availability.smsProvider === "msg91"
      ? "MSG91"
      : availability.smsProvider === "fast2sms"
      ? "Fast2SMS"
      : availability.smsProvider === "noop"
      ? "SMS (noop)"
      : "SMS";

  return (
    <div className="flex flex-col gap-6 sm:gap-8">
      {/* Header */}
      <div>
        <h2 className="font-heading text-base sm:text-lg font-semibold text-foreground">
          Notification Channels
        </h2>
        <p className="mt-1 text-xs sm:text-sm text-muted-foreground">
          Control which channels your store uses for customer notifications. Provider keys are
          managed by your platform admin in the Ops panel.
        </p>
      </div>

      {/* Errors now surface as global toast popups (see the mirror effect above). */}

      {/* Channel availability cards */}
      <section>
        <h3 className="mb-3 text-xs font-bold uppercase tracking-widest text-muted-foreground">
          Channel availability
        </h3>
        <div className="flex flex-col gap-3">
          <ChannelCard
            icon={<Mail className="size-4" />}
            title="Email"
            description="Transactional emails via Resend. Recommended for all order lifecycle notifications."
            enabled={emailEnabled}
            provisioned={availability.emailProvisioned}
            providerLabel={availability.emailProvisioned ? "Resend" : "Email"}
            disabled={!canWrite}
            onChange={setEmailEnabled}
          />
          <ChannelCard
            icon={<MessageSquare className="size-4" />}
            title="SMS"
            description="Short message delivery via your configured SMS provider."
            enabled={smsEnabled}
            provisioned={availability.smsProvisioned}
            providerLabel={availability.smsProvisioned ? smsProviderLabel : "SMS"}
            disabled={!canWrite}
            onChange={setSmsEnabled}
            providerNote={
              availability.smsProvider === "noop"
                ? "SMS provider is set to 'noop' — messages will be logged but not delivered. Switch provider in ops config for live delivery."
                : undefined
            }
          />
          <ChannelCard
            icon={<MessagesSquare className="size-4" />}
            title="WhatsApp"
            description="WhatsApp Business messages via Meta Cloud API."
            enabled={whatsappEnabled}
            provisioned={availability.whatsappProvisioned}
            providerLabel={availability.whatsappProvisioned ? "Meta WhatsApp" : "WhatsApp"}
            disabled={!canWrite}
            onChange={setWhatsappEnabled}
          />
        </div>
      </section>

      {/* Per-template routing */}
      <section>
        <div className="mb-3 flex items-center justify-between gap-3">
          <h3 className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
            Per-template routing
          </h3>
          {misconfiguredTemplates > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2.5 py-0.5 text-xs font-semibold text-warning">
              <AlertTriangle className="size-3" aria-hidden />
              {misconfiguredTemplates} misconfigured
            </span>
          )}
        </div>
        <p className="mb-4 text-xs text-muted-foreground">
          Turn channels on/off for each notification — a notification is sent to <strong>every</strong>{" "}
          channel you enable (e.g. email <em>and</em> WhatsApp). Only configured channels can be enabled.
        </p>

        <div className="flex flex-col gap-2">
          {CUSTOMER_TEMPLATES.map((tmpl) => {
            const selected: Channel[] = channelSelections[tmpl.id] ?? ["EMAIL"];
            const isOtpRow = OTP_TEMPLATE_IDS.has(tmpl.id);
            const firstUnavailable = selected.find((ch) => !isChannelAvailable(ch));
            // OTP over WhatsApp is selected here but only actually sends when ops enables the gate.
            const otpWhatsappSelectedButGated =
              isOtpRow && selected.includes("WHATSAPP") && !availability.otpWhatsappEnabled;

            return (
              <div
                key={tmpl.id}
                className={cn(
                  "rounded-xl border p-3 sm:p-4",
                  !firstUnavailable ? "border-border bg-card" : "border-warning-soft bg-warning-soft"
                )}
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">{tmpl.label}</p>
                    <p className="text-xs text-muted-foreground">{tmpl.hint}</p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-muted/40 p-1">
                    {(["EMAIL", "SMS", "WHATSAPP"] as Channel[]).map((ch) => {
                      const avail = isChannelAvailable(ch);
                      const isOn = selected.includes(ch);
                      return (
                        <button
                          key={ch}
                          type="button"
                          aria-pressed={isOn}
                          disabled={!canWrite || (!avail && !isOn)}
                          onClick={() => {
                            if (!avail && !isOn) return; // can't turn ON an unprovisioned channel
                            toggleChannel(tmpl.id, ch);
                          }}
                          title={
                            avail
                              ? `${isOn ? "Stop sending via" : "Also send via"} ${ch}`
                              : `${ch} is not configured — set up the provider in ops first`
                          }
                          className={cn(
                            "rounded-md px-2.5 py-1 text-xs font-bold uppercase tracking-wider transition-colors",
                            isOn && avail
                              ? "bg-primary text-primary-foreground shadow-sm"
                              : isOn && !avail
                              ? "bg-warning text-white shadow-sm"
                              : "text-muted-foreground hover:bg-background disabled:cursor-not-allowed disabled:opacity-40"
                          )}
                        >
                          {ch === "EMAIL" ? "Email" : ch === "SMS" ? "SMS" : "WA"}
                        </button>
                      );
                    })}
                  </div>
                </div>
                {otpWhatsappSelectedButGated ? (
                  <p className="mt-2 text-xs text-warning">
                    WhatsApp OTP won&apos;t send until a platform operator enables{" "}
                    <code>OTP_WHATSAPP_ENABLED</code> in Ops → Config (paid-feature gate).
                  </p>
                ) : null}

                {/* Inline callout when a selected channel is not provisioned */}
                {firstUnavailable && (
                  <UnconfiguredCallout
                    channel={firstUnavailable}
                    smsProvider={availability.smsProvider}
                  />
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Summary of issues */}
      {((!availability.emailProvisioned && emailEnabled) ||
        (!availability.smsProvisioned && smsEnabled) ||
        (!availability.whatsappProvisioned && whatsappEnabled) ||
        misconfiguredTemplates > 0) && (
        <div className="rounded-xl border border-warning-soft bg-warning-soft p-4 text-sm">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
            <div className="space-y-1.5">
              <p className="font-semibold text-warning">
                Some notifications won&apos;t send
              </p>
              <ul className="space-y-1 text-xs text-warning">
                {!availability.emailProvisioned && emailEnabled && (
                  <li>
                    • Email is enabled but RESEND_API_KEY is not set in ops config. All email
                    notifications will fail silently.
                  </li>
                )}
                {!availability.smsProvisioned && smsEnabled && (
                  <li>
                    • SMS is enabled but{" "}
                    {availability.smsProvider
                      ? `the ${smsProviderLabel} API key is not set`
                      : "no SMS provider is configured"}{" "}
                    in ops config. All SMS notifications will fail silently.
                  </li>
                )}
                {!availability.whatsappProvisioned && whatsappEnabled && (
                  <li>
                    • WhatsApp is enabled but Meta Cloud API credentials are not set in ops config.
                    All WhatsApp notifications will fail silently.
                  </li>
                )}
                {misconfiguredTemplates > 0 && (
                  <li>
                    • {misconfiguredTemplates} notification template
                    {misconfiguredTemplates !== 1 ? "s are" : " is"} routed to an unprovisioned
                    channel. Those notifications will fail silently.
                  </li>
                )}
              </ul>
              <p className="text-xs text-warning">
                Ask your platform admin to configure the missing provider keys in the Ops panel
                under Settings → Notifications.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* All-good banner */}
      {availability.emailProvisioned &&
        availability.smsProvisioned === smsEnabled &&
        availability.whatsappProvisioned === whatsappEnabled &&
        misconfiguredTemplates === 0 && (
          <div className="flex items-center gap-2 rounded-xl border border-success/30 bg-success/10 p-4 text-sm text-success">
            <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden />
            <span className="font-medium">All active channels are configured and ready to send.</span>
          </div>
        )}

      {/* Save */}
      {canWrite && (
        <div className="flex flex-col gap-3 border-t border-border pt-5 sm:flex-row sm:items-center sm:justify-between">
          {/* Success now surfaces as a global toast popup (see the mirror effect above). */}
          <span />
          <button
            type="button"
            onClick={handleSave}
            disabled={isSubmitting || !canWrite}
            className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-primary px-5 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="size-4 animate-spin" aria-hidden />
                Saving…
              </>
            ) : (
              "Save notification settings"
            )}
          </button>
        </div>
      )}

      {!canWrite && (
        <p className="text-xs text-muted-foreground">
          You don&apos;t have permission to change notification settings. Contact your admin.
        </p>
      )}
    </div>
  );
}
