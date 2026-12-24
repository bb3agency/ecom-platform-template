"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRefetchKey } from "@/hooks/use-refetch-key";
import { SettingsLoadError } from "@/components/admin/SettingsLoadError";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAdminDelivery } from "@/contexts/admin-delivery-context";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { createIdempotencyKey } from "@/lib/idempotency";
import { changedFields } from "@/lib/admin-changed-fields";
import type { AdminShippingSettings } from "@/lib/admin-api";
import { getApiErrorMessage } from "@/lib/error-messages";
import { toast } from "@/lib/toast";
import { Truck, MapPin, IndianRupee, AlertTriangle, Loader2, Package, Settings } from "lucide-react";
import { BoxPresetsPanel } from "@/components/admin/BoxPresetsPanel";

/** Paise → rupees for an input. Zero shows as empty; whole rupees show without decimals. */
function paiseToRupeesInput(paise: number): string {
  if (!paise) return "";
  return paise % 100 === 0 ? String(paise / 100) : (paise / 100).toFixed(2);
}

/** Rupees typed in the form → paise. Empty is 0. Rounded to avoid floating-point drift. */
function rupeesInputToPaise(rupees: string): number {
  return Math.round(parseFloat(rupees || "0") * 100);
}

export function ShippingSettingsPanel() {
  const api = useAuthenticatedApi();
  const { adminUser } = useAdminAuth();
  const canWrite = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.settingsWrite);
  const refetchKey = useRefetchKey();
  // While delivery is off only the pincode (GST place of supply), the order minimum and the
  // owner's own delivery charge apply.
  const { deliveryEnabled } = useAdminDelivery();

  const [settings, setSettings] = useState<AdminShippingSettings | null>(null);
  const [pickupPincode, setPickupPincode] = useState("");
  // Displayed and entered in rupees (₹). Multiplied ×100 on save, divided ÷100 on load.
  const [minOrderValueRupees, setMinOrderValueRupees] = useState("");
  const [deliveryChargeRupees, setDeliveryChargeRupees] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Surface transient error/success as global toast popups instead of large in-panel banners.
  useEffect(() => {
    if (error) toast.error(error);
  }, [error]);
  useEffect(() => {
    if (success) toast.success(success);
  }, [success]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  /** Set by typing, cleared by saving: a reload must not replace unsaved input. */
  const edited = useRef(false);

  const showSaved = useCallback((result: AdminShippingSettings) => {
    setSettings(result);
    setPickupPincode(result.pickupPincode);
    setMinOrderValueRupees(paiseToRupeesInput(result.minOrderValuePaise));
    setDeliveryChargeRupees(paiseToRupeesInput(result.selfDeliveryChargePaise));
  }, []);

  function retryLoad() {
    setError(null);
    setLoadAttempt((attempt) => attempt + 1);
  }

  useEffect(() => {
    let cancelled = false;
    void api<AdminShippingSettings>("/admin/settings/shipping")
      .then((result) => {
        if (!cancelled && !edited.current) showSaved(result);
      })
      .catch((err) => {
        if (!cancelled) setError(getApiErrorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [api, refetchKey, loadAttempt, showSaved]);

  async function onSave() {
    if (!canWrite || !settings) return;
    let changes: Partial<Pick<AdminShippingSettings, "pickupPincode" | "minOrderValuePaise" | "selfDeliveryChargePaise">> =
      changedFields(settings, {
        ...settings,
        pickupPincode,
        minOrderValuePaise: rupeesInputToPaise(minOrderValueRupees),
        // Editable only on the screen that shows it, so saving with delivery on never touches it.
        ...(deliveryEnabled ? {} : { selfDeliveryChargePaise: rupeesInputToPaise(deliveryChargeRupees) }),
      });
    // A pincode that is not stored yet is confirmed by pressing Save, as the note above it says.
    if (Object.keys(changes).length === 0 && settings.source !== "database") changes = { pickupPincode };
    if (Object.keys(changes).length === 0) {
      edited.current = false;
      toast.info("No changes to save.");
      return;
    }
    setIsSubmitting(true);
    setError(null);
    setSuccess(null);
    try {
      const updated = await api<AdminShippingSettings>("/admin/settings/shipping", {
        method: "PATCH",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify(changes),
      });
      edited.current = false;
      showSaved(updated);
      setSuccess(deliveryEnabled ? "Shipping settings updated successfully." : "Settings updated successfully.");
      setTimeout(() => setSuccess(null), 4000);
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setIsSubmitting(false);
    }
  }

  const inputClass = "block w-full rounded-lg border border-border bg-background/50 px-3.5 py-2 text-sm text-foreground placeholder-muted-foreground/60 transition-all focus:border-primary focus:bg-background focus:ring-2 focus:ring-primary/20 focus:outline-hidden disabled:opacity-50";

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium text-foreground">
          {deliveryEnabled ? "Shipping Settings" : "Delivery charge and order rules"}
        </h3>
        <p className="text-sm text-muted-foreground">
          {deliveryEnabled
            ? "Manage fulfillment parameters including the origin pickup pincode and free/minimum order value thresholds."
            : "Courier delivery is switched off for this store, so you deliver orders your own way. These settings apply to every new order."}
        </p>
      </div>

      {!settings && error ? (
        <SettingsLoadError message={error} onRetry={retryLoad} />
      ) : !settings ? (
        <div className="space-y-4">
          <div className="h-20 animate-pulse rounded-lg bg-muted/60" />
          <div className="h-20 animate-pulse rounded-lg bg-muted/60" />
        </div>
      ) : (
        <form
          onChange={() => { edited.current = true; }}
          onSubmit={(e) => { e.preventDefault(); void onSave(); }}
          className="space-y-6"
        >
          {settings?.source === "default" && (
            <div className="flex min-w-0 items-start gap-2.5 rounded-lg border border-warning-soft bg-warning-soft p-3.5 text-xs text-warning overflow-hidden">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden />
              <span className="break-words min-w-0">
                <strong>Using default placeholder pincode (500001).</strong>{" "}
                {deliveryEnabled
                  ? "This is not your real warehouse/farm origin. Shipping providers (Delhivery, Shiprocket) will compute incorrect serviceability and charges until you save your actual pickup pincode below."
                  : "This is not your store's real pincode. Invoices can show the wrong GST split (CGST and SGST, or IGST) until you save the correct one below."}
              </span>
            </div>
          )}
          {settings?.source === "environment" && (
            <div className="flex min-w-0 items-start gap-2.5 rounded-lg border border-info-soft bg-info-soft p-3.5 text-xs text-info overflow-hidden">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden />
              <span className="break-words min-w-0">
                Pincode is currently read from the deployment environment variable
                (SHIPROCKET_PICKUP_PINCODE / DELHIVERY_PICKUP_PINCODE). Save a value
                here to persist it in the database — environment values may change
                on deployment without warning.
              </span>
            </div>
          )}

          <div className="rounded-xl border border-border bg-muted/10 p-4 sm:p-5 space-y-4">
            <h4 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {deliveryEnabled ? (
                <Truck className="h-4 w-4 text-primary" aria-hidden />
              ) : (
                <MapPin className="h-4 w-4 text-primary" aria-hidden />
              )}
              {deliveryEnabled ? "Fulfillment & Delivery Origin" : "Order settings"}
            </h4>
            
            <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
              {deliveryEnabled ? null : (
                <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground sm:col-span-2">
                  Delivery charge per order (₹)
                  <div className="relative">
                    <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-muted-foreground/60 select-none">
                      <IndianRupee className="h-4 w-4" />
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={100000}
                      step="0.01"
                      placeholder="0"
                      className={`${inputClass} pl-10`}
                      value={deliveryChargeRupees}
                      onChange={(event) => setDeliveryChargeRupees(event.target.value)}
                    />
                  </div>
                  <span className="text-xs text-muted-foreground/80">
                    Added once to every order. Customers see it at checkout, pay it online with the order, and it
                    is shown on the invoice. Leave empty to charge nothing. Orders already placed do not change.
                  </span>
                </label>
              )}

              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                {deliveryEnabled ? "Pickup Pincode (Origin Pincode)" : "Store pincode"}
                <div className="relative">
                  <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-muted-foreground/60 select-none">
                    <MapPin className="h-4 w-4" />
                  </span>
                  <input
                    type="text"
                    maxLength={6}
                    required
                    placeholder="e.g. 560001"
                    className={`${inputClass} pl-10`}
                    value={pickupPincode}
                    onChange={(event) => setPickupPincode(event.target.value.replace(/\D/g, ""))}
                  />
                </div>
                <span className="text-xs text-muted-foreground/80">
                  {deliveryEnabled
                    ? "Used by shipping integrations to calculate dynamic courier charges from your warehouse/store."
                    : "Where you sell from. Decides whether an invoice shows CGST and SGST, or IGST."}
                </span>
              </label>

              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                Minimum Order Value (₹)
                <div className="relative">
                  <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-muted-foreground/60 select-none">
                    <IndianRupee className="h-4 w-4" />
                  </span>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    placeholder="500"
                    className={`${inputClass} pl-10`}
                    value={minOrderValueRupees}
                    onChange={(event) => setMinOrderValueRupees(event.target.value)}
                  />
                </div>
                <span className="text-xs text-muted-foreground/80">
                  Orders below this amount will be rejected at checkout. Enter in rupees (e.g. 500 for ₹500).
                </span>
              </label>
            </div>
          </div>

          {settings?.source && settings.source !== "default" && (
            <div className="text-xs text-muted-foreground px-1">
              Configuration Active Source: <span className="font-semibold text-foreground uppercase">{settings.source}</span>
            </div>
          )}

          {/* Provider Availability Card */}
          {deliveryEnabled && settings?.providerAvailability && (
            <div className="rounded-xl border border-border bg-muted/10 p-4 sm:p-5 space-y-3">
              <h4 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                <Package className="h-4 w-4 text-primary" />
                Shipping Provider Status
              </h4>
              {!settings.providerAvailability.hasAnyProvider && (
                <div className="flex min-w-0 items-start gap-2.5 rounded-lg border border-destructive/20 bg-destructive/10 p-3 text-xs text-destructive overflow-hidden">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden />
                  <span className="break-words min-w-0">
                    <strong>No shipping provider is configured.</strong> Customers cannot get delivery rates at checkout.
                    Configure Delhivery or Shiprocket credentials in the{" "}
                    <a href="/ops/config" className="underline font-medium">Ops Config panel</a>.
                  </span>
                </div>
              )}
              <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
                <div className={`flex items-center gap-2.5 rounded-lg border p-3 text-sm ${settings.providerAvailability.delhiveryConfigured ? "border-success/30 bg-success/10" : "border-border bg-muted/20"}`}>
                  <div className={`h-2 w-2 shrink-0 rounded-full ${settings.providerAvailability.delhiveryConfigured ? "bg-success" : "bg-muted-foreground/30"}`} />
                  <div className="min-w-0">
                    <div className="font-medium text-foreground text-xs">Delhivery</div>
                    <div className={`text-xs ${settings.providerAvailability.delhiveryConfigured ? "text-success" : "text-muted-foreground"}`}>
                      {settings.providerAvailability.delhiveryConfigured ? "Configured" : "Not configured"}
                    </div>
                  </div>
                  {!settings.providerAvailability.delhiveryConfigured && (
                    <Settings className="h-3.5 w-3.5 text-muted-foreground/50 ml-auto shrink-0" aria-hidden />
                  )}
                </div>
                <div className={`flex items-center gap-2.5 rounded-lg border p-3 text-sm ${settings.providerAvailability.shiprocketConfigured ? "border-success/30 bg-success/10" : "border-border bg-muted/20"}`}>
                  <div className={`h-2 w-2 shrink-0 rounded-full ${settings.providerAvailability.shiprocketConfigured ? "bg-success" : "bg-muted-foreground/30"}`} />
                  <div className="min-w-0">
                    <div className="font-medium text-foreground text-xs">Shiprocket</div>
                    <div className={`text-xs ${settings.providerAvailability.shiprocketConfigured ? "text-success" : "text-muted-foreground"}`}>
                      {settings.providerAvailability.shiprocketConfigured ? "Configured" : "Not configured"}
                    </div>
                  </div>
                  {!settings.providerAvailability.shiprocketConfigured && (
                    <Settings className="h-3.5 w-3.5 text-muted-foreground/50 ml-auto shrink-0" aria-hidden />
                  )}
                </div>
              </div>
              {settings.providerAvailability.hasAnyProvider && (
                <p className="text-xs text-muted-foreground">
                  {settings.providerAvailability.delhiveryConfigured && settings.providerAvailability.shiprocketConfigured
                    ? "Both providers active — cheapest rate auto-selected at checkout."
                    : "One provider active — rates fetched from configured provider."}
                  {" "}Configure credentials in the <a href="/ops/config" className="underline">Ops Config panel</a>.
                </p>
              )}
            </div>
          )}

          {/* Submit Action */}
          <div className="flex justify-end pt-2 border-t border-border">
            <button
              type="submit"
              disabled={isSubmitting || !canWrite}
              title={!canWrite ? "Requires settings:write permission" : undefined}
              className="flex w-full sm:w-auto min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/95 focus:outline-hidden focus:ring-2 focus:ring-primary/20 disabled:opacity-50 cursor-pointer"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Saving Changes...
                </>
              ) : (
                deliveryEnabled ? "Save Shipping Settings" : "Save settings"
              )}
            </button>
          </div>
        </form>
      )}

      {/* Box Presets Panel */}
      {deliveryEnabled ? <BoxPresetsPanel canWrite={canWrite} /> : null}
    </div>
  );
}

