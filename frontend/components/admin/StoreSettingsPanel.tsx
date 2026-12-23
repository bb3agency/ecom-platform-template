"use client";

import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRefetchKey } from "@/hooks/use-refetch-key";
import { SettingsLoadError } from "@/components/admin/SettingsLoadError";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAdminDelivery } from "@/contexts/admin-delivery-context";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { createIdempotencyKey } from "@/lib/idempotency";
import type { AdminStoreProfile } from "@/lib/admin-api";
import {
  buildStoreProfileUpdate,
  checkStoreProfileUpdate,
  type StoreProfileField,
} from "@/lib/admin-store-profile";
import { useAdminFormValidation } from "@/hooks/use-admin-form-validation";
import { getApiErrorMessage } from "@/lib/error-messages";
import { toast } from "@/lib/toast";
import {
  Store,
  FileText,
  AlertTriangle,
  Info,
  Lock,
  Loader2,
  ReceiptText,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { BRAND_LOGO_SRC } from "@/lib/constants";

// Server-side cap for the stored logo (matches STORE_LOGO_MAX_BYTES on the backend).
const LOGO_MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
/**
 * Target size for the stored logo. The invoice prints it ~54pt tall (≈0.75 inch), so
 * 512px on the longest side is already ~2× what a 300 DPI print needs — anything
 * larger is pure weight. Brand PNGs are routinely multi-megabyte (one client's is
 * 7.5 MB), which is why the picked file is normalised here rather than shipped as-is.
 */
const LOGO_TARGET_MAX_DIMENSION = 512;

/** Client-side input problem (bad/undecodable image) — its message is safe to show as-is. */
class LogoInputError extends Error {}

/**
 * Normalise a picked/fetched logo for upload: preserve the ORIGINAL ASPECT RATIO
 * always, downscale to a print-appropriate size when larger, and keep PNG (lossless,
 * transparency intact) unless the result still exceeds the cap — then fall back to a
 * lightly-compressed JPEG. Small images that already fit are uploaded byte-for-byte.
 * Returns null when the image cannot be decoded, so the caller can report a clear
 * message instead of shipping something the server will reject.
 */
async function prepareLogoForUpload(source: Blob): Promise<Blob | null> {
  const isPng = source.type === "image/png";
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(source);
  } catch {
    // Undecodable (not an image, or too large for the decoder) — only pass through
    // when it is already small enough for the server to validate and reject clearly.
    return source.size <= LOGO_MAX_UPLOAD_BYTES ? source : null;
  }
  try {
    const longest = Math.max(bitmap.width, bitmap.height);
    if (longest <= LOGO_TARGET_MAX_DIMENSION && source.size <= LOGO_MAX_UPLOAD_BYTES) {
      return source;
    }
    const scale = Math.min(1, LOGO_TARGET_MAX_DIMENSION / longest);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return source.size <= LOGO_MAX_UPLOAD_BYTES ? source : null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    const toBlob = (type: string, quality?: number) =>
      new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
    // PNG first for PNG sources (keeps transparency); canvas PNG output is
    // unoptimised, so fall back to JPEG if it somehow still exceeds the cap.
    const preferred = await toBlob(isPng ? "image/png" : "image/jpeg", isPng ? undefined : 0.9);
    if (preferred && preferred.size <= LOGO_MAX_UPLOAD_BYTES) return preferred;
    const jpeg = await toBlob("image/jpeg", 0.85);
    if (jpeg && jpeg.size <= LOGO_MAX_UPLOAD_BYTES) return jpeg;
    return null;
  } finally {
    bitmap.close();
  }
}

// ---------------------------------------------------------------------------
// Deployment-time configuration set by the platform admin in the frontend env.
// ---------------------------------------------------------------------------
/** Suggested the first time, until the merchant saves a store name. */
const DEPLOYED_STORE_NAME = process.env.NEXT_PUBLIC_STORE_NAME ?? "";
const DEPLOYED_WEBSITE_URL = process.env.NEXT_PUBLIC_STOREFRONT_URL ?? "(not set)";

export function StoreSettingsPanel() {
  const api = useAuthenticatedApi();
  const { adminUser } = useAdminAuth();
  const { deliveryEnabled } = useAdminDelivery();
  const canWrite = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.settingsWrite);

  const refetchKey = useRefetchKey();

  const [gstin, setGstin] = useState("");
  const [fssaiNumber, setFssaiNumber] = useState("");
  const [storeName, setStoreName] = useState("");
  // The suggested name is only in the form until it is saved, so say so.
  const [storeNameSaved, setStoreNameSaved] = useState(true);
  const [sellerLegalName, setSellerLegalName] = useState("");
  const [sellerAddress, setSellerAddress] = useState("");
  const [sellerState, setSellerState] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [logoUrl, setLogoUrl] = useState("");
  // Uploaded invoice/brand logo (stored server-side in StoreSettings; wins over
  // any legacy logoUrl). logoBust cache-busts the preview after each upload.
  const [hasUploadedLogo, setHasUploadedLogo] = useState(false);
  const [logoBusy, setLogoBusy] = useState<null | "upload" | "storefront" | "remove">(null);
  const [logoBust, setLogoBust] = useState(0);
  // A broken preview must never leave a half-rendered box in the layout.
  const [logoPreviewFailed, setLogoPreviewFailed] = useState(false);
  const [facebookUrl, setFacebookUrl] = useState("");
  const [instagramUrl, setInstagramUrl] = useState("");
  /** The profile as last loaded or saved; null until it has loaded. */
  const [savedProfile, setSavedProfile] = useState<AdminStoreProfile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  /** Set by typing, cleared by saving: a reload must not replace unsaved input. */
  const edited = useRef(false);

  const { applyFieldErrors, clearFieldError, clearFieldErrors, fieldClassName, getFieldError, handleSubmitError } =
    useAdminFormValidation();

  const showSaved = useCallback((result: AdminStoreProfile) => {
    const savedName = result.storeName?.trim() ?? "";
    setStoreName(savedName || DEPLOYED_STORE_NAME);
    setStoreNameSaved(savedName !== "");
    setGstin(result.gstin ?? "");
    setFssaiNumber(result.fssaiNumber ?? "");
    setSellerLegalName(result.sellerLegalName ?? "");
    setSellerAddress(result.sellerAddress ?? "");
    setSellerState(result.sellerState ?? "");
    setContactPhone(result.contactPhone ?? "");
    setContactEmail(result.contactEmail ?? "");
    setLogoUrl(result.logoUrl ?? "");
    setHasUploadedLogo(result.hasUploadedLogo === true);
    setFacebookUrl(result.facebookUrl ?? "");
    setInstagramUrl(result.instagramUrl ?? "");
    setSavedProfile(result);
  }, []);

  function retryLoad() {
    setError(null);
    setLoadAttempt((attempt) => attempt + 1);
  }
  // Merchant GST invoicing toggle (StoreSettings.gstInvoicingEnabled via the COD settings
  // endpoint). Turning it on/off takes effect live — no backend restart.
  const [gstInvoicingEnabled, setGstInvoicingEnabled] = useState(false);
  const [gstToggleLoaded, setGstToggleLoaded] = useState(false);
  const [gstToggleSaving, setGstToggleSaving] = useState(false);
  // GST BILLING toggle — whether invoices show a GST breakdown (carved out of the
  // GST-inclusive prices) and are titled "TAX INVOICE". Off → plain "INVOICE",
  // no tax columns. Never changes what the customer pays. Default (until the
  // merchant sets it): on only when a GSTIN is configured.
  const [gstBillingEnabled, setGstBillingEnabled] = useState(false);
  const [gstBillingSaving, setGstBillingSaving] = useState(false);

  // Surface transient error/success as global toast popups instead of large in-panel banners.
  useEffect(() => {
    if (error) toast.error(error);
  }, [error]);
  useEffect(() => {
    if (success) toast.success(success);
  }, [success]);

  useEffect(() => {
    let cancelled = false;
    void api<{ gstInvoicingEnabled: boolean; gstBillingEnabled: boolean }>("/admin/settings/cod")
      .then((config) => {
        if (!cancelled) {
          setGstInvoicingEnabled(config.gstInvoicingEnabled);
          setGstBillingEnabled(config.gstBillingEnabled);
          setGstToggleLoaded(true);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(getApiErrorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [api, refetchKey, loadAttempt]);

  async function onToggleGstInvoicing(next: boolean) {
    if (!canWrite || gstToggleSaving) return;
    setGstToggleSaving(true);
    setError(null);
    try {
      const res = await api<{ gstInvoicingEnabled: boolean }>("/admin/settings/cod", {
        method: "PATCH",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify({ gstInvoicingEnabled: next }),
      });
      setGstInvoicingEnabled(res.gstInvoicingEnabled);
      setSuccess(
        res.gstInvoicingEnabled
          ? "GST invoicing enabled. Invoices are issued as TAX INVOICES with a GST breakdown."
          : "GST invoicing disabled. Invoices are still issued for every order — as a plain INVOICE with no GST.",
      );
      setTimeout(() => setSuccess(null), 4000);
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setGstToggleSaving(false);
    }
  }

  async function onToggleGstBilling(next: boolean) {
    if (!canWrite || gstBillingSaving) return;
    setGstBillingSaving(true);
    setError(null);
    try {
      const res = await api<{ gstBillingEnabled: boolean }>("/admin/settings/cod", {
        method: "PATCH",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify({ gstBillingEnabled: next }),
      });
      setGstBillingEnabled(res.gstBillingEnabled);
      setSuccess(
        res.gstBillingEnabled
          ? "GST billing enabled — checkout and invoices show the GST included in your prices; invoices are titled TAX INVOICE."
          : "GST billing disabled — your price is billed as-is: no GST rows at checkout, and invoices render as a plain INVOICE.",
      );
      setTimeout(() => setSuccess(null), 4000);
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setGstBillingSaving(false);
    }
  }

  async function uploadLogoBlob(blob: Blob, busy: "upload" | "storefront", fileName: string) {
    if (!canWrite || logoBusy) return;
    setLogoBusy(busy);
    setError(null);
    try {
      const prepared = await prepareLogoForUpload(blob);
      if (!prepared) {
        throw new LogoInputError(
          "That image could not be prepared for upload. Use a PNG or JPG logo under 2 MB.",
        );
      }
      const preparedType = prepared.type || blob.type || "image/png";
      const uploadName = preparedType === "image/jpeg" ? fileName.replace(/\.[^.]+$/, "") + ".jpg" : fileName;
      const form = new FormData();
      form.append("file", new File([prepared], uploadName, { type: preparedType }));
      await api<{ hasUploadedLogo: boolean }>("/admin/settings/store/logo", {
        method: "POST",
        body: form,
      });
      setHasUploadedLogo(true);
      setLogoUrl("");
      setLogoBust(Date.now());
      setLogoPreviewFailed(false);
      setSuccess("Logo saved — it will print on every invoice and credit note.");
      setTimeout(() => setSuccess(null), 4000);
    } catch (err) {
      // Client-side input problems carry their own actionable text; anything else is
      // an API error whose backend message (4xx) is already actionable.
      setError(err instanceof LogoInputError ? err.message : getApiErrorMessage(err));
    } finally {
      setLogoBusy(null);
    }
  }

  /** One-click: pull the storefront's own brand logo (same asset the site header uses). */
  async function onUseStorefrontLogo() {
    if (!canWrite || logoBusy) return;
    setError(null);
    try {
      // Same-origin public asset (BRAND_LOGO_SRC, the logo the storefront header shows).
      const response = await fetch(BRAND_LOGO_SRC);
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok || !contentType.startsWith("image/")) {
        // A missing asset returns the SPA's HTML 404 page — uploading that would fail
        // server-side validation with a confusing message, so name the real problem.
        throw new LogoInputError(
          `The storefront logo asset (${BRAND_LOGO_SRC}) could not be loaded. Upload the logo file instead.`,
        );
      }
      await uploadLogoBlob(await response.blob(), "storefront", BRAND_LOGO_SRC.split("/").pop() || "logo.png");
    } catch (err) {
      setError(err instanceof LogoInputError ? err.message : getApiErrorMessage(err));
    }
  }

  async function onRemoveLogo() {
    if (!canWrite || logoBusy) return;
    setLogoBusy("remove");
    setError(null);
    try {
      await api<{ hasUploadedLogo: boolean }>("/admin/settings/store/logo", { method: "DELETE" });
      // Also clear any legacy URL-mode logo so "remove" really means text-only invoices.
      if (logoUrl.trim()) {
        await api<AdminStoreProfile>("/admin/settings/store", {
          method: "PATCH",
          idempotencyKey: createIdempotencyKey(),
          body: JSON.stringify({ logoUrl: null }),
        });
        setLogoUrl("");
      }
      setHasUploadedLogo(false);
      setLogoPreviewFailed(false);
      setSuccess("Logo removed — invoices will use a text-only header.");
      setTimeout(() => setSuccess(null), 4000);
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setLogoBusy(null);
    }
  }

  useEffect(() => {
    let cancelled = false;
    void api<AdminStoreProfile>("/admin/settings/store")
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
    if (!canWrite || !savedProfile) return;
    const update = buildStoreProfileUpdate(savedProfile, {
      storeName,
      sellerLegalName,
      sellerAddress,
      sellerState,
      contactPhone,
      contactEmail,
      gstin,
      fssaiNumber,
      facebookUrl,
      instagramUrl,
    });
    clearFieldErrors();
    if (Object.keys(update).length === 0) {
      edited.current = false;
      toast.info("No changes to save.");
      return;
    }
    const problems = checkStoreProfileUpdate(update);
    if (Object.keys(problems).length > 0) {
      applyFieldErrors(problems);
      toast.error(Object.values(problems).join(" "));
      return;
    }
    setIsSubmitting(true);
    setError(null);
    setSuccess(null);
    try {
      const saved = await api<AdminStoreProfile>("/admin/settings/store", {
        method: "PATCH",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify(update),
      });
      edited.current = false;
      showSaved(saved);
      setSuccess("Store settings saved successfully.");
      setTimeout(() => setSuccess(null), 4000);
    } catch (err) {
      setError(handleSubmitError(err));
    } finally {
      setIsSubmitting(false);
    }
  }

  const inputClass =
    "block w-full rounded-lg border border-border bg-background/50 px-3.5 py-2 text-sm text-foreground placeholder-muted-foreground/60 transition-all focus:border-primary focus:bg-background focus:ring-2 focus:ring-primary/20 focus:outline-hidden disabled:opacity-50";

  /** Class, name and error state of a field the server checks. */
  const checked = (field: StoreProfileField) => ({
    className: fieldClassName(field, inputClass),
    "data-admin-field": field,
    "aria-invalid": getFieldError(field) ? true : undefined,
  });
  const fieldError = (field: StoreProfileField) => {
    const message = getFieldError(field);
    return message ? <span className="text-xs font-normal text-destructive">{message}</span> : null;
  };

  const loaded = savedProfile !== null && gstToggleLoaded;
  const missingSellerDetails =
    (!sellerLegalName.trim() && !storeName.trim()) || !sellerAddress.trim() || !sellerState.trim();

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium text-foreground">Store Profile</h3>
        <p className="text-sm text-muted-foreground">
          Your store address (shown on the storefront footer) and the compliance IDs used on GST
          invoices. The website address is set at deployment time by your platform admin.
        </p>
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Read-only: Deployment-time brand identity                           */}
      {/* ------------------------------------------------------------------ */}
      <div className="rounded-xl border border-border bg-muted/10 p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            <Lock className="h-4 w-4 text-muted-foreground/70" aria-hidden />
            Brand Identity
          </h4>
          <span className="rounded-full bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground/70 whitespace-nowrap">
            Read only — deployment config
          </span>
        </div>

        <div className="flex min-w-0 items-start gap-2.5 rounded-lg border border-info-soft bg-info-soft p-3 text-xs text-info overflow-hidden">
          <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-info" aria-hidden />
          <span className="break-words min-w-0">
            The website address and the name in the page titles are set by your platform admin
            when the store is deployed. To change them, ask your platform admin.
          </span>
        </div>

        <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="grid min-w-0 grid-cols-1 gap-1.5 min-w-0">
            <span className="text-sm font-medium text-foreground">Website URL</span>
            <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-muted/40 px-3.5 py-2">
              <span className="text-sm text-foreground truncate">{DEPLOYED_WEBSITE_URL}</span>
            </div>
            <span className="text-xs text-muted-foreground/70 truncate">
              From <code className="font-mono text-xs">NEXT_PUBLIC_STOREFRONT_URL</code>
            </span>
          </div>
        </div>
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Editable: Compliance IDs (GSTIN + FSSAI)                           */}
      {/* ------------------------------------------------------------------ */}
      {!loaded && error ? (
        <SettingsLoadError message={error} onRetry={retryLoad} />
      ) : (
      <form
        onChange={() => { edited.current = true; }}
        onSubmit={(e) => {
          e.preventDefault();
          void onSave();
        }}
        className="space-y-6"
      >
        {/* ------------------------------------------------------------------ */}
        {/* Always editable: Store details (footer address + invoice seller)    */}
        {/* ------------------------------------------------------------------ */}
        <div className="rounded-xl border border-border bg-muted/10 p-4 sm:p-5 space-y-4">
          <h4 className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            <Store className="h-4 w-4 text-primary" aria-hidden />
            Store Details &amp; Address
            <span className="ml-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">
              Shown on storefront
            </span>
          </h4>

          {!loaded ? (
            <div className="space-y-3">
              <div className="h-14 animate-pulse rounded-lg bg-muted/60" />
              <div className="h-20 animate-pulse rounded-lg bg-muted/60" />
            </div>
          ) : (
            <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground sm:col-span-2">
                Store Name
                <input
                  type="text"
                  placeholder="The name customers know you by"
                  maxLength={150}
                  className={inputClass}
                  value={storeName}
                  onChange={(e) => setStoreName(e.target.value)}
                  disabled={!canWrite}
                />
                <span className="text-xs font-normal text-muted-foreground">
                  Used in customer emails and messages, and on invoices.
                  {storeNameSaved ? "" : " Not saved yet: check it and press Save."}
                </span>
              </label>

              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground sm:col-span-2">
                Seller Legal Name
                <input
                  type="text"
                  placeholder="Registered business / store name"
                  maxLength={200}
                  className={inputClass}
                  value={sellerLegalName}
                  onChange={(e) => setSellerLegalName(e.target.value)}
                  disabled={!canWrite}
                />
              </label>

              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground sm:col-span-2">
                Store Address
                <textarea
                  rows={3}
                  placeholder="e.g. D.No.4-15, Tadikonda Mandalam, Bandarupalle, Guntur, Andhra Pradesh, 522018"
                  maxLength={500}
                  className={inputClass}
                  value={sellerAddress}
                  onChange={(e) => setSellerAddress(e.target.value)}
                  disabled={!canWrite}
                />
                <span className="text-xs font-normal text-muted-foreground">
                  Shown to customers in the storefront footer (and printed on tax invoices when GST
                  invoicing is on). Updates appear within ~a minute of saving.
                </span>
              </label>

              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                Contact Phone
                <input
                  type="tel"
                  inputMode="tel"
                  placeholder="+91 98765 43210"
                  maxLength={30}
                  {...checked("contactPhone")}
                  value={contactPhone}
                  onChange={(e) => {
                    setContactPhone(e.target.value);
                    clearFieldError("contactPhone");
                  }}
                  disabled={!canWrite}
                />
                {fieldError("contactPhone")}
                <span className="text-xs font-normal text-muted-foreground">
                  Shown as the &ldquo;Call Us&rdquo; number in the storefront header &amp; footer.
                  Leave blank to hide it.
                </span>
              </label>

              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                Contact Email
                <input
                  type="email"
                  inputMode="email"
                  placeholder="support@yourstore.com"
                  maxLength={200}
                  className={inputClass}
                  value={contactEmail}
                  onChange={(e) => setContactEmail(e.target.value)}
                  disabled={!canWrite}
                />
                <span className="text-xs font-normal text-muted-foreground">
                  Shown to customers in the storefront footer and used for merchant shipment
                  notifications. Leave blank to hide it.
                </span>
              </label>

              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground sm:col-span-2">
                Operating State
                <input
                  type="text"
                  placeholder="Andhra Pradesh"
                  maxLength={100}
                  className={inputClass}
                  value={sellerState}
                  onChange={(e) => setSellerState(e.target.value)}
                  disabled={!canWrite}
                />
                <span className="text-xs text-muted-foreground/80">
                  State where the business is registered — also used for GST place-of-supply on
                  invoices.
                </span>
              </label>

              <div className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground sm:col-span-2">
                Invoice Logo
                <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-background/50 p-3">
                  {/* Fixed-size preview box: the image is merchant-supplied and can be huge
                      (multi-megapixel brand PNGs), so the box owns the dimensions and clips —
                      never the intrinsic image size driving the panel layout. */}
                  <span className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-background">
                    {(hasUploadedLogo || logoUrl.trim()) && !logoPreviewFailed ? (
                      /* Merchant-supplied bytes served by the API (or a legacy URL on any host):
                         `unoptimized` loads them as they are, so no remotePatterns entry is needed. */
                      <Image
                        unoptimized
                        width={56}
                        height={56}
                        src={
                          hasUploadedLogo
                            ? `${process.env.NEXT_PUBLIC_API_BASE_URL}/store/logo?v=${logoBust}`
                            : logoUrl.trim()
                        }
                        alt="Invoice logo preview"
                        className="h-full w-full object-contain p-1"
                        onError={() => setLogoPreviewFailed(true)}
                      />
                    ) : (
                      <span className="text-xs font-normal text-muted-foreground">
                        {logoPreviewFailed ? "?" : "No logo"}
                      </span>
                    )}
                  </span>
                  {canWrite ? (
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void onUseStorefrontLogo()}
                        disabled={logoBusy !== null}
                        className="flex h-9 items-center gap-1.5 rounded-lg border border-border bg-muted px-3 text-xs font-semibold transition-colors hover:bg-primary/10 hover:text-primary disabled:opacity-50 cursor-pointer"
                        aria-label="Use the storefront's brand logo on invoices"
                      >
                        {logoBusy === "storefront" ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5" />
                        )}
                        Use storefront logo
                      </button>
                      <label className="flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-muted px-3 text-xs font-semibold transition-colors hover:bg-primary/10 hover:text-primary">
                        {logoBusy === "upload" ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Upload className="h-3.5 w-3.5" />
                        )}
                        Upload file
                        <input
                          type="file"
                          accept="image/png,image/jpeg"
                          className="sr-only"
                          disabled={logoBusy !== null}
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            e.target.value = "";
                            if (file) void uploadLogoBlob(file, "upload", file.name);
                          }}
                        />
                      </label>
                      {hasUploadedLogo || logoUrl.trim() ? (
                        <button
                          type="button"
                          onClick={() => void onRemoveLogo()}
                          disabled={logoBusy !== null}
                          className="flex h-9 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50 cursor-pointer"
                          aria-label="Remove the invoice logo"
                        >
                          {logoBusy === "remove" ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                          Remove
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <span className="text-xs font-normal text-muted-foreground">
                  Printed at the top-left of every invoice and credit note in its original
                  proportions. PNG or JPG; large images are lightly compressed automatically.
                  &ldquo;Use storefront logo&rdquo; copies the same logo your site header shows.
                </span>
              </div>

              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                Facebook Link
                <input
                  type="url"
                  inputMode="url"
                  placeholder="https://facebook.com/yourpage"
                  maxLength={1000}
                  {...checked("facebookUrl")}
                  value={facebookUrl}
                  onChange={(e) => {
                    setFacebookUrl(e.target.value);
                    clearFieldError("facebookUrl");
                  }}
                  disabled={!canWrite}
                />
                {fieldError("facebookUrl")}
                <span className="text-xs font-normal text-muted-foreground">
                  Shown as the Facebook icon in the storefront footer. Leave blank to hide it.
                </span>
              </label>

              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                Instagram Link
                <input
                  type="url"
                  inputMode="url"
                  placeholder="https://instagram.com/yourhandle"
                  maxLength={1000}
                  {...checked("instagramUrl")}
                  value={instagramUrl}
                  onChange={(e) => {
                    setInstagramUrl(e.target.value);
                    clearFieldError("instagramUrl");
                  }}
                  disabled={!canWrite}
                />
                {fieldError("instagramUrl")}
                <span className="text-xs font-normal text-muted-foreground">
                  Shown as the Instagram icon in the storefront footer. The WhatsApp icon needs no
                  link — it opens a chat with the Contact Phone above. Leave blank to hide it.
                </span>
              </label>
            </div>
          )}
        </div>

        {/* ------------------------------------------------------------------ */}
        {/* GST invoicing master toggle — merchant-controlled, takes effect live */}
        {/* ------------------------------------------------------------------ */}
        <label className="flex min-h-11 cursor-pointer items-center justify-between gap-4 rounded-xl border border-border bg-muted/10 p-4">
          <span className="flex items-start gap-3">
            <ReceiptText className="mt-0.5 h-5 w-5 text-primary" aria-hidden />
            <span>
              <span className="block text-sm font-medium text-foreground">GST invoicing</span>
              <span className="block text-xs text-muted-foreground">
                Controls what the invoice looks like, not whether it exists: on = a
                &ldquo;TAX INVOICE&rdquo; with the GST breakdown; off = a plain
                &ldquo;INVOICE&rdquo; with no tax columns. Every order gets a downloadable
                invoice either way. Requires the seller details below (name, address, state);
                GSTIN and FSSAI are optional and print only when provided.
                Takes effect immediately — no restart.
              </span>
            </span>
          </span>
          <input
            type="checkbox"
            className="h-5 w-5 accent-primary"
            checked={gstInvoicingEnabled}
            disabled={!canWrite || !loaded || gstToggleSaving}
            onChange={(e) => void onToggleGstInvoicing(e.target.checked)}
            aria-label="Enable GST invoicing"
          />
        </label>

        {/* Shown with GST invoicing on or off: every invoice needs the seller identity.
            GSTIN and FSSAI are OPTIONAL — they print on invoices when provided but never
            block generation. */}
        {loaded && missingSellerDetails && (
          <div className="flex min-w-0 items-start gap-2.5 rounded-lg border border-warning-soft bg-warning-soft p-3.5 text-xs text-warning overflow-hidden">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-warning" aria-hidden />
            <span>
              <strong>Invoices cannot be created yet.</strong> Fill in the store name (or seller
              legal name), store address and operating state above, then save. (GSTIN and FSSAI
              are optional.)
            </span>
          </div>
        )}

        {/* ------------------------------------------------------------------ */}
        {/* GST-only: Compliance IDs (GSTIN + FSSAI) — gated by invoicing flag  */}
        {/* ------------------------------------------------------------------ */}
        {gstInvoicingEnabled ? (
          <>
        {/* GST BILLING — whether invoices carry a GST breakdown. Presentation-only:
            the GST shown is carved out of the GST-inclusive prices; totals never change. */}
        <label className="flex items-start justify-between gap-4 rounded-xl border border-border bg-muted/10 p-4 sm:p-5">
          <span className="flex items-start gap-3">
            <span>
              <span className="block text-sm font-medium text-foreground">GST billing</span>
              <span className="block text-xs text-muted-foreground">
                When on, the checkout summary and invoices show the CGST/SGST (or IGST)
                included in your GST-inclusive prices, carved out per line — the grand total
                always stays exactly what the customer paid, and invoices are titled TAX
                INVOICE. Within-state vs out-of-state is classified automatically from your
                store pincode (Settings, {deliveryEnabled ? "Shipping" : "Delivery charge & order rules"})
                against the pincode the customer enters at checkout. When off, your price is billed as-is with no tax rows anywhere and
                invoices render as a plain INVOICE. Until you set it, this follows your
                GSTIN: on when a GSTIN is filled in below, off otherwise.
              </span>
            </span>
          </span>
          <input
            type="checkbox"
            className="h-5 w-5 accent-primary"
            checked={gstBillingEnabled}
            disabled={!canWrite || !loaded || gstBillingSaving}
            onChange={(e) => void onToggleGstBilling(e.target.checked)}
            aria-label="Enable GST billing on invoices"
          />
        </label>
        <div className="rounded-xl border border-border bg-muted/10 p-4 sm:p-5 space-y-4">
          <h4 className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            <FileText className="h-4 w-4 text-primary" aria-hidden />
            Taxation &amp; Compliance IDs
            <span className="ml-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">
              Required for invoices
            </span>
          </h4>

          {!loaded ? (
            <div className="space-y-3">
              <div className="h-14 animate-pulse rounded-lg bg-muted/60" />
              <div className="h-14 animate-pulse rounded-lg bg-muted/60" />
            </div>
          ) : (
            <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                GSTIN
                <input
                  type="text"
                  placeholder="29AAAAA1111A1Z1"
                  maxLength={15}
                  {...checked("gstin")}
                  value={gstin}
                  onChange={(e) => {
                    setGstin(e.target.value.toUpperCase());
                    clearFieldError("gstin");
                  }}
                  disabled={!canWrite}
                />
                {fieldError("gstin")}
                <span className="text-xs text-muted-foreground/80">
                  15-character Goods &amp; Services Tax Identification Number. Printed on every
                  GST invoice.
                </span>
              </label>

              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                FSSAI License Number (optional)
                <input
                  type="text"
                  placeholder="14-digit number"
                  maxLength={14}
                  {...checked("fssaiNumber")}
                  value={fssaiNumber}
                  onChange={(e) => {
                    setFssaiNumber(e.target.value.replace(/\D/g, ""));
                    clearFieldError("fssaiNumber");
                  }}
                  disabled={!canWrite}
                />
                {fieldError("fssaiNumber")}
                <span className="text-xs text-muted-foreground/80">
                  Food Safety and Standards Authority of India license. Optional — printed on
                  invoices when provided; leaving it blank never blocks invoice generation.
                </span>
              </label>
            </div>
          )}
        </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            GSTIN &amp; FSSAI fields are hidden because GST invoicing is turned off above.
            Invoices are still generated for every order — as a plain INVOICE with no GST
            breakdown. Turn GST invoicing on to enter your tax details and issue TAX INVOICES.
            Your store address is saved and shown on the storefront either way.
          </p>
        )}

        {/* Error/success now surface as global toast popups (see the mirror effects above). */}

        {canWrite && (
          <div className="flex justify-end pt-2 border-t border-border">
            <button
              type="submit"
              disabled={isSubmitting || !loaded}
              className="flex w-full sm:w-auto min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/95 focus:outline-hidden focus:ring-2 focus:ring-primary/20 disabled:opacity-50 cursor-pointer"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  Saving…
                </>
              ) : (
                "Save Store Settings"
              )}
            </button>
          </div>
        )}

        {!canWrite && loaded && (
          <p className="text-xs text-muted-foreground">
            You don&apos;t have permission to update store settings. Contact your admin.
          </p>
        )}
      </form>
      )}
    </div>
  );
}
