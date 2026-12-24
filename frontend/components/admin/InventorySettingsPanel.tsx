"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRefetchKey } from "@/hooks/use-refetch-key";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { createIdempotencyKey } from "@/lib/idempotency";
import type { AdminInventorySettings } from "@/lib/admin-api";
import { getApiErrorMessage, isApiErrorWithCode } from "@/lib/error-messages";
import { createMutationGate } from "@/lib/mutation-gate";
import { notifyAdminDataChanged } from "@/lib/admin-data-refresh";
import { parseStockInteger } from "@/lib/inventory-status";
import { useAdminFormValidation } from "@/hooks/use-admin-form-validation";
import { toast } from "@/lib/toast";
import { Notice } from "@/components/ui/console";
import { Button } from "@/components/ui/button";
import { Package, Loader2, AlertCircle, RotateCcw } from "lucide-react";

const THRESHOLD_FIELD = "defaultLowStockThreshold";
/** Store-wide alerting is off at 0, so the panel refuses to write it. */
const MIN_THRESHOLD = 1;

export function InventorySettingsPanel() {
  const api = useAuthenticatedApi();
  const { adminUser } = useAdminAuth();
  const canWrite = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.settingsWrite);
  const refetchKey = useRefetchKey();

  // Kept as a string so the input never shows a fabricated number: until the
  // GET lands there is nothing to show, and a failed load must not render an
  // editable "0" that one Save click would persist store-wide.
  const [threshold, setThreshold] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [savedThreshold, setSavedThreshold] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [gate] = useState(() => createMutationGate());
  const { fieldClassName, getFieldError, applyFieldErrors, clearFieldErrors, handleSubmitError } =
    useAdminFormValidation();

  // Same idempotency key while the payload is unchanged, so a retry after a
  // timeout/5xx cannot apply the change twice.
  const pendingKeyRef = useRef<{ payload: string; key: string } | null>(null);

  // Surface transient error/success as global toast popups instead of large in-panel banners.
  useEffect(() => {
    if (error) toast.error(error);
  }, [error]);
  useEffect(() => {
    if (success) toast.success(success);
  }, [success]);

  const [reloadTick, setReloadTick] = useState(0);
  /** Set by typing, cleared by saving: a reload must not replace unsaved input. */
  const edited = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    void api<AdminInventorySettings>("/admin/settings/inventory")
      .then((result) => {
        if (cancelled || edited.current) return;
        setThreshold(String(result.defaultLowStockThreshold));
        setSavedThreshold(result.defaultLowStockThreshold);
        setLoaded(true);
      })
      .catch((err) => {
        if (cancelled || edited.current) return;
        setLoaded(false);
        setLoadError(getApiErrorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [api, refetchKey, reloadTick]);

  const retry = useCallback(() => {
    setReloadTick((tick) => tick + 1);
  }, []);

  async function onSave() {
    if (!canWrite) return;
    // Never write from a state that was never loaded.
    if (!loaded) {
      setError("Inventory settings could not be loaded. Reload before saving.");
      return;
    }
    clearFieldErrors();
    const parsed = parseStockInteger(threshold, {
      label: "Default low-stock threshold",
      min: MIN_THRESHOLD,
    });
    if (!parsed.ok) {
      applyFieldErrors({ [THRESHOLD_FIELD]: parsed.message });
      setError(parsed.message);
      return;
    }

    if (parsed.value === savedThreshold) {
      edited.current = false;
      toast.info("No changes to save.");
      return;
    }

    const payload = JSON.stringify({ defaultLowStockThreshold: parsed.value });
    if (pendingKeyRef.current?.payload !== payload) {
      pendingKeyRef.current = { payload, key: createIdempotencyKey() };
    }
    const idempotencyKey = pendingKeyRef.current.key;

    setIsSubmitting(true);
    setError(null);
    setSuccess(null);
    const result = await gate.run("save", () =>
      api<AdminInventorySettings>("/admin/settings/inventory", {
        method: "PATCH",
        idempotencyKey,
        body: payload,
      }),
    );
    setIsSubmitting(false);

    if (result.ok) {
      pendingKeyRef.current = null;
      edited.current = false;
      setThreshold(String(result.value.defaultLowStockThreshold));
      setSavedThreshold(result.value.defaultLowStockThreshold);
      setSuccess("Inventory settings updated successfully.");
      setTimeout(() => setSuccess(null), 4000);
      // Low-stock badges and the dashboard "running low" counts are derived
      // from this threshold — refresh them instead of waiting for a reload.
      notifyAdminDataChanged(["inventory", "dashboard"]);
      return;
    }
    if (result.reason === "busy") return;

    if (isApiErrorWithCode(result.error, "VALIDATION_ERROR")) {
      setError(handleSubmitError(result.error));
      return;
    }
    if (isApiErrorWithCode(result.error, "CONFLICT")) {
      setError("Someone else just changed these settings. Reload and try again.");
      edited.current = false;
      retry();
      return;
    }
    setError(getApiErrorMessage(result.error));
  }

  const inputClass = "block w-full rounded-lg border border-border bg-background/50 px-3.5 py-2 text-sm text-foreground placeholder-muted-foreground/60 transition-all focus:border-primary focus:bg-background focus:ring-2 focus:ring-primary/20 focus:outline-hidden disabled:opacity-50";
  const thresholdError = getFieldError(THRESHOLD_FIELD);

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium text-foreground">Inventory Settings</h3>
        <p className="text-sm text-muted-foreground">
          Define global default parameters for stock management and dashboard alerts.
        </p>
      </div>

      {loadError ? (
        <Notice
          tone="danger"
          icon={AlertCircle}
          title="Could not load inventory settings"
          action={
            <Button type="button" size="sm" variant="outline" onClick={retry}>
              <RotateCcw aria-hidden />
              Retry
            </Button>
          }
        >
          {loadError} The form stays hidden until the current threshold is known, so a save
          cannot overwrite it with a placeholder.
        </Notice>
      ) : !loaded ? (
        <div className="space-y-4">
          <div className="h-24 animate-pulse rounded-lg bg-muted/60" />
        </div>
      ) : (
        <form
          onChange={() => { edited.current = true; }}
          onSubmit={(e) => { e.preventDefault(); void onSave(); }}
          className="space-y-6"
        >
          <div className="rounded-xl border border-border bg-muted/10 p-4 sm:p-5 space-y-4">
            <h4 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              <Package className="h-4 w-4 text-primary" />
              Stock Alerts & Thresholds
            </h4>

            <div className="space-y-4">
              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                Default Low-Stock Threshold
                <input
                  type="number"
                  min={MIN_THRESHOLD}
                  step={1}
                  required
                  inputMode="numeric"
                  data-admin-field={THRESHOLD_FIELD}
                  aria-label="Default low-stock threshold"
                  aria-invalid={thresholdError ? true : undefined}
                  placeholder="e.g. 5"
                  className={fieldClassName(THRESHOLD_FIELD, inputClass)}
                  value={threshold}
                  onChange={(event) => setThreshold(event.target.value)}
                />
                {thresholdError ? (
                  <span className="text-xs text-destructive">{thresholdError}</span>
                ) : null}
                <span className="text-xs text-muted-foreground/80 max-w-xl">
                  Products with stock quantity falling equal to or below this number will be
                  flagged as &quot;Low Stock&quot; in tables and trigger automatic notifications.
                  Whole numbers only, minimum {MIN_THRESHOLD} — 0 would switch store-wide
                  low-stock alerting off.
                </span>
              </label>
            </div>
          </div>

          {/* Submit Action */}
          <div className="flex justify-end pt-2 border-t border-border">
            <button
              type="submit"
              disabled={isSubmitting || !canWrite || !loaded}
              title={!canWrite ? "Requires settings:write permission" : undefined}
              className="flex w-full sm:w-auto min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/95 focus:outline-hidden focus:ring-2 focus:ring-primary/20 disabled:opacity-50 cursor-pointer"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Saving Changes...
                </>
              ) : (
                "Save Inventory Settings"
              )}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
