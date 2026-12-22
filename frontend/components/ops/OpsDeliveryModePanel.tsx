"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CircleCheck, TriangleAlert } from "lucide-react";
import { OpsOtpDialog } from "@/components/ops/OpsOtpDialog";
import { useOpsCanWrite } from "@/components/ops/OpsSessionProvider";
import {
  OpsField,
  OpsLinesSkeleton,
  OpsLoadError,
  OpsReadOnlyNotice,
  formatRelativeTime,
} from "@/components/ops/ui/ops-ui";
import { ConsolePage, KeyValueList, Notice, PageHeader, Panel, StatusDot, StickyActions } from "@/components/ui/console";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useRequestSequence } from "@/hooks/use-request-sequence";
import { getApiErrorMessage } from "@/lib/error-messages";
import {
  getOpsDeliveryMode,
  isOpsUnauthorisedError,
  setOpsDeliveryMode,
  type OpsDeliveryMode,
} from "@/lib/ops-client-api";
import { deliverySwitchEffects, openDeliveryOrdersNote, wasSwitchApplied } from "@/lib/ops-delivery-mode";

const REASON_MIN = 10;
const REASON_MAX = 500;

/** Turns delivery on or off for new orders of this store. Agency-only; merchants never see it. */
export function OpsDeliveryModePanel() {
  const canWrite = useOpsCanWrite();
  const router = useRouter();
  const sequence = useRequestSequence();
  const [mode, setMode] = useState<OpsDeliveryMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [reasonTouched, setReasonTouched] = useState(false);
  // The value being confirmed. Fixed when the dialog opens, so a background reload cannot
  // reverse what the operator is about to approve.
  const [target, setTarget] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [result, setResult] = useState<{ tone: "success" | "warning"; text: string } | null>(null);

  /** Returns the fresh state, or null when it could not be read. */
  const load = useCallback(async (): Promise<OpsDeliveryMode | null> => {
    const ticket = sequence.begin();
    setError(null);
    try {
      const next = await getOpsDeliveryMode();
      if (sequence.isLatest(ticket)) setMode(next);
      return next;
    } catch (err) {
      if (!sequence.isLatest(ticket)) return null;
      if (isOpsUnauthorisedError(err)) {
        router.replace("/ops/login");
        return null;
      }
      setError(getApiErrorMessage(err));
      return null;
    }
  }, [router, sequence]);

  useEffect(() => {
    void load();
  }, [load]);

  const trimmedReason = reason.trim();
  const reasonValid = trimmedReason.length >= REASON_MIN;
  const reasonError =
    reasonTouched && !reasonValid ? `Write at least ${REASON_MIN} characters so the audit log explains the change.` : null;

  function openConfirm(next: boolean) {
    setReasonTouched(true);
    setResult(null);
    if (!reasonValid) {
      document.getElementById("delivery-mode-reason")?.focus();
      return;
    }
    setTarget(next);
    setDialogOpen(true);
  }

  return (
    <ConsolePage className="max-w-4xl">
      <PageHeader
        title="Delivery"
        description="Whether this store delivers its orders. Applies to new orders only, without a restart."
      />

      {error ? <OpsLoadError message={error} onRetry={() => void load()} /> : null}

      <CurrentDeliveryPanel mode={mode} failed={error !== null} />

      <div aria-live="polite" className="contents">
        {result ? (
          <Notice tone={result.tone} icon={result.tone === "success" ? CircleCheck : TriangleAlert}>
            {result.text}
          </Notice>
        ) : null}
      </div>

      {!canWrite ? (
        <OpsReadOnlyNotice>Switching delivery on or off needs write access (ops:write).</OpsReadOnlyNotice>
      ) : mode ? (
        <Panel
          title={mode.deliveryEnabled ? "Switch delivery off" : "Switch delivery on"}
          description="Applies as soon as you confirm with the code we email you."
        >
          <form
            className="flex min-w-0 flex-col gap-5"
            onSubmit={(event) => {
              event.preventDefault();
              openConfirm(!mode.deliveryEnabled);
            }}
            noValidate
          >
            <EffectList title="What changes" effects={deliverySwitchEffects(!mode.deliveryEnabled)} />

            {mode.deliveryEnabled ? (
              <Notice tone={mode.openDeliveryOrders > 0 ? "warning" : "info"}>
                {openDeliveryOrdersNote(mode.openDeliveryOrders)}
              </Notice>
            ) : null}

            <OpsField
              label="Reason"
              htmlFor="delivery-mode-reason"
              hint="Recorded in the audit log and shown to other operators."
              error={reasonError}
            >
              <Textarea
                id="delivery-mode-reason"
                value={reason}
                required
                maxLength={REASON_MAX}
                onChange={(event) => setReason(event.target.value)}
                onBlur={() => setReasonTouched(true)}
                placeholder={
                  mode.deliveryEnabled
                    ? "e.g. Client delivers by their own arrangement from today"
                    : "e.g. Courier account is live, client wants delivery back"
                }
                aria-invalid={reasonError ? true : undefined}
                aria-describedby={reasonError ? "delivery-mode-reason-error" : "delivery-mode-reason-hint"}
                rows={3}
              />
              <p className="text-right text-xs text-muted-foreground tabular">
                {trimmedReason.length}/{REASON_MAX}
              </p>
            </OpsField>

            <StickyActions>
              <Button type="submit" variant={mode.deliveryEnabled ? "destructive" : "default"}>
                {mode.deliveryEnabled ? "Switch delivery off" : "Switch delivery on"}
              </Button>
            </StickyActions>
          </form>
        </Panel>
      ) : null}

      <OpsOtpDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        action="delivery-mode"
        title={target ? "Switch delivery on?" : "Switch delivery off?"}
        description={
          target
            ? "New orders will be delivered by this store again."
            : "New orders will end at Confirmed, paid online, with no courier. The owner can set one delivery charge in Admin."
        }
        confirmLabel={target ? "Switch on" : "Switch off"}
        tone={target ? "default" : "danger"}
        onConfirm={async ({ challengeId, otpCode }) => {
          const state = target ? "on" : "off";
          try {
            const response = await setOpsDeliveryMode({
              deliveryEnabled: target,
              reason: trimmedReason,
              challengeId,
              otpCode,
            });
            setResult({
              tone: "success",
              text: response.updated
                ? `Delivery is now ${state} for new orders.`
                : `Delivery was already ${state} — nothing changed.`,
            });
            await load();
          } catch (err) {
            // The error may have come after the switch was saved: show the real state.
            if (!wasSwitchApplied(target, await load())) throw err;
            setResult({
              tone: "warning",
              text: `Delivery is now ${state} for new orders, but the server reported an error while recording it. Check that the audit log has this change.`,
            });
          }
          setReason("");
          setReasonTouched(false);
        }}
      >
        <KeyValueList
          items={[
            { label: "From", value: target ? "Delivery off" : "Delivery on" },
            { label: "To", value: target ? "Delivery on" : "Delivery off" },
            { label: "Reason", value: trimmedReason, wide: true },
          ]}
        />
        {!target && mode && mode.openDeliveryOrders > 0 ? (
          <Notice tone="warning" icon={TriangleAlert}>
            {openDeliveryOrdersNote(mode.openDeliveryOrders)}
          </Notice>
        ) : null}
      </OpsOtpDialog>
    </ConsolePage>
  );
}

function EffectList({ title, effects }: { title: string; effects: string[] }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm text-muted-foreground">
        {effects.map((effect) => (
          <li key={effect}>{effect}</li>
        ))}
      </ul>
    </section>
  );
}

function CurrentDeliveryPanel({ mode, failed }: { mode: OpsDeliveryMode | null; failed: boolean }) {
  if (!mode && failed) return null;
  return (
    <Panel title="Current state">
      {!mode ? (
        <OpsLinesSkeleton lines={2} />
      ) : (
        <div className="flex min-w-0 flex-col gap-4">
          <div className="flex min-w-0 flex-col gap-1">
            <StatusDot tone={mode.deliveryEnabled ? "success" : "neutral"} className="text-xl font-semibold">
              {mode.deliveryEnabled ? "Delivery is on" : "Delivery is off"}
            </StatusDot>
            <p className="text-sm text-muted-foreground">
              {mode.deliveryEnabled
                ? "New orders are shipped by courier or delivered locally."
                : "New orders are paid online and end at Confirmed."}
            </p>
          </div>
          <KeyValueList
            items={[
              { label: "Open delivery orders", value: mode.openDeliveryOrders.toLocaleString("en-IN") },
              ...(mode.setAt ? [{ label: "Last changed", value: formatRelativeTime(mode.setAt) }] : []),
              ...(mode.setByOpsUserId ? [{ label: "Changed by", value: mode.setByOpsUserId }] : []),
              ...(mode.reason ? [{ label: "Last reason", value: mode.reason, wide: true }] : []),
            ]}
          />
          {!mode.deliveryEnabled && mode.openDeliveryOrders > 0 ? (
            <Notice tone="info">{openDeliveryOrdersNote(mode.openDeliveryOrders)}</Notice>
          ) : null}
        </div>
      )}
    </Panel>
  );
}
