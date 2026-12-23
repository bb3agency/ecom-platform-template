"use client";

import { useEffect, useRef, useState } from "react";
import {
  X,
  Tag,
  Percent,
  Banknote,
  Truck,
  Calendar,
  Users,
  ToggleLeft,
  AlertCircle,
  CheckCircle2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAdminDelivery } from "@/contexts/admin-delivery-context";
import { shouldOfferFreeShippingCoupon } from "@/lib/delivery-mode";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useModalFocus } from "@/hooks/use-modal-focus";
import type {
  AdminCouponListItem,
  AdminCreateCouponInput,
  AdminUpdateCouponInput,
} from "@/lib/admin-api";
import {
  couponUpdateLimits,
  couponValueError,
  MAX_COUPON_PERCENTAGE,
  minOrderError,
  usageLimitError,
} from "@/lib/admin-coupon-form";
import { changedFields } from "@/lib/admin-changed-fields";
import { parseRupeesToPaise } from "@/lib/admin-product-pricing";
import { getApiErrorMessage } from "@/lib/error-messages";
import { createIdempotencyKey } from "@/lib/idempotency";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { createRetryableAction } from "@/lib/retryable-action";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

// ── Helpers ──────────────────────────────────────────────────────────────────

function toLocalDatetimeValue(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalDatetimeValue(value: string): string {
  return new Date(value).toISOString();
}

/** Paise → display rupees string (no symbol) */
function paiseToRupees(paise: number): string {
  if (!paise) return "";
  return (paise / 100).toFixed(paise % 100 === 0 ? 0 : 2);
}

/**
 * The inputs of the form as they stand. The number boxes are text boxes: a number box hands over
 * text it cannot read as "", which here means "no minimum" or "unlimited".
 */
interface CouponInputs {
  code: string;
  type: AdminCreateCouponInput["type"];
  value: string;
  minOrderRupees: string;
  maxUsesTotal: string;
  maxUsesPerUser: string;
  validFrom: string;
  validUntil: string;
  isActive: boolean;
}

/** What the inputs show for a saved coupon. */
function couponInputsOf(coupon: AdminCouponListItem): CouponInputs {
  return {
    code: coupon.code,
    type: coupon.type as AdminCreateCouponInput["type"],
    value: coupon.type === "FLAT_AMOUNT_OFF" ? paiseToRupees(coupon.value) : String(coupon.value),
    minOrderRupees: paiseToRupees(coupon.minOrderPaise),
    maxUsesTotal: coupon.maxUsesTotal ? String(coupon.maxUsesTotal) : "",
    maxUsesPerUser: coupon.maxUsesPerUser ? String(coupon.maxUsesPerUser) : "",
    validFrom: toLocalDatetimeValue(coupon.validFrom),
    validUntil: toLocalDatetimeValue(coupon.validUntil),
    isActive: coupon.isActive,
  };
}

/** The inputs in the server's units. */
function couponFieldsOf(inputs: CouponInputs) {
  return {
    code: inputs.code.trim().toUpperCase(),
    type: inputs.type,
    value:
      inputs.type === "FREE_SHIPPING"
        ? 0
        : inputs.type === "FLAT_AMOUNT_OFF"
          ? (parseRupeesToPaise(inputs.value) ?? 0)
          : Number(inputs.value),
    minOrderPaise: parseRupeesToPaise(inputs.minOrderRupees) ?? 0,
    validFrom: inputs.validFrom ? fromLocalDatetimeValue(inputs.validFrom) : undefined,
    ...couponUpdateLimits({
      maxUsesTotal: inputs.maxUsesTotal,
      maxUsesPerUser: inputs.maxUsesPerUser,
      validUntil: inputs.validUntil ? fromLocalDatetimeValue(inputs.validUntil) : "",
    }),
    isActive: inputs.isActive,
  };
}

/**
 * The PATCH body: only what differs from the coupon the form was filled from, so a pause or a
 * limit another admin saved meanwhile is not undone. Type and value go together, because the
 * type says whether the number is a percentage or paise.
 */
function couponChanges(coupon: AdminCouponListItem, inputs: CouponInputs): AdminUpdateCouponInput {
  const fields = couponFieldsOf(inputs);
  const changes = changedFields(couponFieldsOf(couponInputsOf(coupon)), fields);
  return changes.type !== undefined || changes.value !== undefined
    ? { ...changes, type: fields.type, value: fields.value }
    : changes;
}

// ── Sub-components ───────────────────────────────────────────────────────────

interface FieldProps {
  /** Id of the one box this label belongs to. Left out for a group of buttons. */
  inputId?: string;
  label: string;
  hint?: string;
  required?: boolean;
  error?: string;
  children: React.ReactNode;
}

function Field({ inputId, label, hint, required, error, children }: FieldProps) {
  const text = (
    <>
      {label}
      {required && <span className="text-destructive">*</span>}
    </>
  );
  const textClass = "flex items-center gap-1 text-sm font-medium text-foreground";
  return (
    <div className="flex flex-col gap-1.5" {...(inputId ? {} : { role: "group", "aria-label": label })}>
      {inputId ? (
        <label htmlFor={inputId} className={textClass}>
          {text}
        </label>
      ) : (
        <span className={textClass}>{text}</span>
      )}
      {children}
      {hint && !error && (
        <p className="text-xs text-muted-foreground">{hint}</p>
      )}
      {error && (
        <p className="flex items-center gap-1 text-xs text-destructive">
          <AlertCircle className="h-3 w-3 shrink-0" />
          {error}
        </p>
      )}
    </div>
  );
}

const inputCls = (hasError?: boolean) =>
  cn(
    "h-9 w-full rounded-lg border bg-background px-3 text-sm transition-colors",
    "focus:outline-none focus:ring-2 focus:ring-offset-0",
    hasError
      ? "border-destructive focus:ring-destructive/20"
      : "border-input focus:border-ring focus:ring-ring/40",
  );

// ── Type Option Cards ────────────────────────────────────────────────────────

interface TypeCardProps {
  active: boolean;
  icon: React.ElementType;
  label: string;
  desc: string;
  onClick: () => void;
}

function TypeCard({ active, icon: Icon, label, desc, onClick }: TypeCardProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex min-w-0 flex-col items-start gap-1.5 rounded-xl border-2 p-2.5 text-left transition-all sm:p-3",
        active
          ? "border-primary bg-primary text-primary-foreground shadow-md"
          : "border-border bg-card text-foreground hover:border-ring",
      )}
    >
      <Icon className={cn("h-5 w-5", active ? "text-primary-foreground" : "text-muted-foreground")} />
      <span className="text-xs font-semibold leading-none">{label}</span>
      <span className={cn("text-xs leading-tight", active ? "text-primary-foreground/70" : "text-muted-foreground")}>
        {desc}
      </span>
    </button>
  );
}

// ── Main Form ────────────────────────────────────────────────────────────────

export interface AdminCouponFormProps {
  coupon?: AdminCouponListItem | null;
  open: boolean;
  onSaved: () => void;
  onClose: () => void;
}

export function AdminCouponForm({
  coupon,
  open,
  onSaved,
  onClose,
}: AdminCouponFormProps) {
  const api = useAuthenticatedApi();
  const { adminUser } = useAdminAuth();
  const { deliveryEnabled } = useAdminDelivery();
  const canWrite = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.couponsWrite);
  const isEdit = Boolean(coupon);
  const firstInputRef = useRef<HTMLInputElement>(null);
  const { panelRef, trapFocus } = useModalFocus<HTMLElement>(canWrite && open);

  // Form state
  const [code, setCode] = useState("");
  const [type, setType] = useState<AdminCreateCouponInput["type"]>("PERCENTAGE_OFF");
  const showFreeShippingType = shouldOfferFreeShippingCoupon({
    deliveryEnabled,
    savedType: coupon?.type,
    selectedType: type,
  });
  const [value, setValue] = useState("");          // % or ₹ depending on type
  const [minOrderRupees, setMinOrderRupees] = useState(""); // displayed as ₹
  const [maxUsesTotal, setMaxUsesTotal] = useState("");
  const [maxUsesPerUser, setMaxUsesPerUser] = useState("");
  const [validFrom, setValidFrom] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // Pressing Create again after a timeout or a server error repeats the same create request.
  const [createAction] = useState(() => createRetryableAction());

  // Populate on edit
  useEffect(() => {
    if (!open) return;
    setSaved(false);
    setErrors({});
    setSubmitError(null);
    if (coupon) {
      const inputs = couponInputsOf(coupon);
      setCode(inputs.code);
      setType(inputs.type);
      setValue(inputs.value);
      setMinOrderRupees(inputs.minOrderRupees);
      setMaxUsesTotal(inputs.maxUsesTotal);
      setMaxUsesPerUser(inputs.maxUsesPerUser);
      setValidFrom(inputs.validFrom);
      setValidUntil(inputs.validUntil);
      setIsActive(inputs.isActive);
    } else {
      setCode("");
      setType("PERCENTAGE_OFF");
      setValue("");
      setMinOrderRupees("");
      setMaxUsesTotal("");
      setMaxUsesPerUser("");
      setValidFrom(toLocalDatetimeValue(new Date().toISOString()));
      setValidUntil("");
      setIsActive(true);
    }
    setTimeout(() => firstInputRef.current?.focus(), 100);
  }, [open, coupon]);

  // Close on Esc
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!canWrite || !open) return null;

  function validate(): boolean {
    const next: Record<string, string> = {};
    if (!code.trim()) next.code = "Coupon code is required";
    else if (code.trim().length < 3) next.code = "Code must be at least 3 characters";
    const valueError = couponValueError(type, value);
    if (valueError) next.value = valueError;
    if (!validFrom.trim()) next.validFrom = "Start date is required";
    if (validUntil && validFrom && new Date(validUntil) <= new Date(validFrom)) {
      next.validUntil = "End date must be after start date";
    }
    const minimumError = minOrderError(minOrderRupees);
    if (minimumError) next.minOrder = minimumError;
    const maxUsesTotalError = usageLimitError(maxUsesTotal);
    if (maxUsesTotalError) next.maxUsesTotal = maxUsesTotalError;
    const maxUsesPerUserError = usageLimitError(maxUsesPerUser);
    if (maxUsesPerUserError) next.maxUsesPerUser = maxUsesPerUserError;
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  async function onSubmit() {
    if (!validate()) return;
    const inputs: CouponInputs = {
      code,
      type,
      value,
      minOrderRupees,
      maxUsesTotal,
      maxUsesPerUser,
      validFrom,
      validUntil,
      isActive,
    };
    const changes = coupon ? couponChanges(coupon, inputs) : null;
    if (changes && Object.keys(changes).length === 0) {
      setSubmitError(null);
      toast.info("No changes to save.");
      return;
    }
    setSaving(true);
    setSubmitError(null);

    try {
      if (coupon) {
        await api(`/admin/coupons/${coupon.id}`, {
          method: "PATCH",
          idempotencyKey: createIdempotencyKey(),
          body: JSON.stringify(changes),
        });
      } else {
        const fields = couponFieldsOf(inputs);
        const payload: AdminCreateCouponInput = {
          code: fields.code,
          type,
          value: fields.value,
          validFrom: fromLocalDatetimeValue(validFrom),
          minOrderPaise: fields.minOrderPaise,
          isActive,
          ...(maxUsesTotal.trim() ? { maxUsesTotal: Number(maxUsesTotal) } : {}),
          ...(maxUsesPerUser.trim() ? { maxUsesPerUser: Number(maxUsesPerUser) } : {}),
          ...(validUntil ? { validUntil: fromLocalDatetimeValue(validUntil) } : {}),
        };
        await createAction.run(payload, (idempotencyKey) =>
          api("/admin/coupons", {
            method: "POST",
            idempotencyKey,
            body: JSON.stringify(payload),
          }),
        );
      }
      setSaved(true);
      setTimeout(() => {
        onSaved();
      }, 800);
    } catch (err: unknown) {
      setSubmitError(getApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const valuePlaceholder =
    type === "PERCENTAGE_OFF" ? "e.g. 20" : type === "FLAT_AMOUNT_OFF" ? "e.g. 100" : "";
  const valueLabel =
    type === "PERCENTAGE_OFF"
      ? "Discount Percentage"
      : type === "FLAT_AMOUNT_OFF"
        ? "Discount Amount (₹)"
        : "Discount Value";
  const valueHint =
    type === "PERCENTAGE_OFF"
      ? `Enter a whole number from 1 to ${MAX_COUPON_PERCENTAGE}`
      : type === "FLAT_AMOUNT_OFF"
        ? "Enter amount in rupees — will be converted to paise"
        : null;

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden
      />

      {/* Drawer — slides from right on desktop, bottom sheet on mobile */}
      <aside
        ref={panelRef}
        onKeyDown={trapFocus}
        className={cn(
          "fixed z-50 flex flex-col bg-card shadow-2xl",
          // Mobile: full-width bottom sheet
          "inset-x-0 bottom-0 max-h-[92vh] rounded-t-2xl",
          // Desktop: right side drawer
          "sm:inset-x-auto sm:right-0 sm:top-0 sm:bottom-0 sm:w-[480px] sm:max-h-full sm:rounded-none sm:rounded-l-2xl",
        )}
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? `Edit coupon ${coupon?.code}` : "Create coupon"}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-border/40 px-5 py-4">
          <div>
            <h2 className="text-base font-bold text-foreground">
              {isEdit ? `Edit ${coupon?.code}` : "Create Coupon"}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {isEdit
                ? "Update the coupon settings below"
                : "Set up a new discount code for customers"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground transition-colors"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          noValidate
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void onSubmit();
          }}
        >
        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {/* ── Submit error ── */}
          {submitError && (
            <div className="mb-4 flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              <p className="text-sm text-destructive">{submitError}</p>
            </div>
          )}

          {/* ── Success flash ── */}
          {saved && (
            <div className="mb-4 flex items-center gap-2.5 rounded-xl border border-success/30 bg-success/10 px-4 py-3">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-success " />
              <p className="text-sm font-medium text-success ">
                Coupon {isEdit ? "updated" : "created"} successfully!
              </p>
            </div>
          )}

          <div className="flex flex-col gap-6">
            {/* ── Section 1: Code & Type ── */}
            <section>
              <div className="mb-3 flex items-center gap-2">
                <Tag className="h-4 w-4 text-muted-foreground" />
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Code & Type
                </h3>
              </div>
              <div className="flex flex-col gap-4">
                <Field inputId="coupon-code" label="Coupon Code" required error={errors.code}
                  hint="Customers enter this code at checkout — will be uppercased automatically">
                  <input
                    id="coupon-code"
                    ref={firstInputRef}
                    className={cn(inputCls(Boolean(errors.code)), "font-mono tracking-widest uppercase placeholder:normal-case placeholder:tracking-normal")}
                    placeholder="e.g. SUMMER20"
                    value={code}
                    maxLength={50}
                    onChange={(e) => {
                      setCode(e.target.value.toUpperCase());
                      if (errors.code) setErrors((p) => ({ ...p, code: "" }));
                    }}
                  />
                </Field>

                <Field label="Discount Type" required>
                  <div className={cn("grid gap-2", showFreeShippingType ? "grid-cols-3" : "grid-cols-2")}>
                    <TypeCard
                      active={type === "PERCENTAGE_OFF"}
                      icon={Percent}
                      label="Percentage"
                      desc="e.g. 20% off"
                      onClick={() => { setType("PERCENTAGE_OFF"); setValue(""); }}
                    />
                    <TypeCard
                      active={type === "FLAT_AMOUNT_OFF"}
                      icon={Banknote}
                      label="Flat Amount"
                      desc="e.g. ₹100 off"
                      onClick={() => { setType("FLAT_AMOUNT_OFF"); setValue(""); }}
                    />
                    {showFreeShippingType ? (
                      <TypeCard
                        active={type === "FREE_SHIPPING"}
                        icon={Truck}
                        label="Free Ship"
                        desc={deliveryEnabled ? "Waive shipping" : "Not usable while delivery is off"}
                        onClick={() => { setType("FREE_SHIPPING"); setValue("0"); }}
                      />
                    ) : null}
                  </div>
                </Field>
              </div>
            </section>

            {/* ── Section 2: Value & Limits ── */}
            <section>
              <div className="mb-3 flex items-center gap-2">
                <Percent className="h-4 w-4 text-muted-foreground" />
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Value & Limits
                </h3>
              </div>
              <div className="grid grid-cols-2 gap-4">
                {type !== "FREE_SHIPPING" && (
                  <div className="col-span-2">
                    <Field inputId="coupon-value" label={valueLabel} required error={errors.value} hint={valueHint ?? undefined}>
                      <div className="relative">
                        <span className="absolute inset-y-0 left-3 flex items-center text-sm font-medium text-muted-foreground pointer-events-none">
                          {type === "PERCENTAGE_OFF" ? "%" : "₹"}
                        </span>
                        <input
                          id="coupon-value"
                          type="text"
                          inputMode={type === "FLAT_AMOUNT_OFF" ? "decimal" : "numeric"}
                          className={cn(inputCls(Boolean(errors.value)), "pl-8")}
                          placeholder={valuePlaceholder}
                          value={value}
                          onChange={(e) => {
                            setValue(e.target.value);
                            if (errors.value) setErrors((p) => ({ ...p, value: "" }));
                          }}
                        />
                      </div>
                    </Field>
                  </div>
                )}

                <Field inputId="coupon-min-order" label="Min Order Amount (₹)" hint="Leave blank for no minimum" error={errors.minOrder}>
                  <div className="relative">
                    <span className="absolute inset-y-0 left-3 flex items-center text-sm font-medium text-muted-foreground pointer-events-none">₹</span>
                    <input
                      id="coupon-min-order"
                      type="text"
                      inputMode="decimal"
                      className={cn(inputCls(Boolean(errors.minOrder)), "pl-8")}
                      placeholder="0"
                      value={minOrderRupees}
                      onChange={(e) => {
                        setMinOrderRupees(e.target.value);
                        if (errors.minOrder) setErrors((p) => ({ ...p, minOrder: "" }));
                      }}
                    />
                  </div>
                </Field>

                <Field inputId="coupon-max-uses-total" label="Max Uses Total" hint="Leave blank for unlimited" error={errors.maxUsesTotal}>
                  <div className="relative">
                    <span className="absolute inset-y-0 left-3 flex items-center pointer-events-none">
                      <Users className="h-3.5 w-3.5 text-muted-foreground" />
                    </span>
                    <input
                      id="coupon-max-uses-total"
                      type="text"
                      inputMode="numeric"
                      className={cn(inputCls(Boolean(errors.maxUsesTotal)), "pl-8")}
                      placeholder="∞"
                      value={maxUsesTotal}
                      onChange={(e) => {
                        setMaxUsesTotal(e.target.value);
                        if (errors.maxUsesTotal) setErrors((p) => ({ ...p, maxUsesTotal: "" }));
                      }}
                    />
                  </div>
                </Field>

                <Field inputId="coupon-max-uses-per-user" label="Max Uses Per User" hint="Leave blank for unlimited" error={errors.maxUsesPerUser}>
                  <input
                    id="coupon-max-uses-per-user"
                    type="text"
                    inputMode="numeric"
                    className={cn(inputCls(Boolean(errors.maxUsesPerUser)))}
                    placeholder="∞"
                    value={maxUsesPerUser}
                    onChange={(e) => {
                      setMaxUsesPerUser(e.target.value);
                      if (errors.maxUsesPerUser) setErrors((p) => ({ ...p, maxUsesPerUser: "" }));
                    }}
                  />
                </Field>
              </div>
            </section>

            {/* ── Section 3: Validity ── */}
            <section>
              <div className="mb-3 flex items-center gap-2">
                <Calendar className="h-4 w-4 text-muted-foreground" />
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Validity Period
                </h3>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <Field inputId="coupon-valid-from" label="Start Date & Time" required error={errors.validFrom}>
                  <input
                    id="coupon-valid-from"
                    type="datetime-local"
                    className={inputCls(Boolean(errors.validFrom))}
                    value={validFrom}
                    onChange={(e) => {
                      setValidFrom(e.target.value);
                      if (errors.validFrom) setErrors((p) => ({ ...p, validFrom: "" }));
                    }}
                  />
                </Field>
                <Field inputId="coupon-valid-until" label="End Date & Time" hint="Leave blank for no expiry" error={errors.validUntil}>
                  <input
                    id="coupon-valid-until"
                    type="datetime-local"
                    className={inputCls(Boolean(errors.validUntil))}
                    value={validUntil}
                    onChange={(e) => {
                      setValidUntil(e.target.value);
                      if (errors.validUntil) setErrors((p) => ({ ...p, validUntil: "" }));
                    }}
                  />
                </Field>
              </div>
            </section>

            {/* ── Section 4: Status ── */}
            <section>
              <div className="mb-3 flex items-center gap-2">
                <ToggleLeft className="h-4 w-4 text-muted-foreground" />
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Status
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsActive((v) => !v)}
                className={cn(
                  "flex w-full items-center justify-between rounded-xl border-2 px-4 py-3 transition-all",
                  isActive
                    ? "border-success/30 bg-success/10"
                    : "border-border bg-card",
                )}
              >
                <div className="flex flex-col items-start gap-0.5">
                  <span className={cn("text-sm font-semibold", isActive ? "text-success " : "text-muted-foreground")}>
                    {isActive ? "Active" : "Paused"}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {isActive
                      ? "Coupon is live and can be used by customers"
                      : "Coupon is paused — customers cannot use it"}
                  </span>
                </div>
                <div className={cn(
                  "relative h-6 w-11 rounded-full transition-colors",
                  isActive ? "bg-success" : "bg-muted",
                )}>
                  <div className={cn(
                    "absolute top-0.5 h-5 w-5 rounded-full bg-background shadow-sm transition-transform",
                    isActive ? "translate-x-5" : "translate-x-0.5",
                  )} />
                </div>
              </button>
            </section>
          </div>
        </div>

        {/* Footer */}
        <div className="shrink-0 border-t border-border/40 px-5 py-4">
          <div className="flex gap-3">
            <Button
              type="button"
              variant="outline"
              size="lg"
              className="flex-1"
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="lg"
              className={cn(
                "flex-1 font-semibold",
                saved && "bg-success text-white hover:bg-success",
              )}
              loading={saving}
              disabled={saving || saved}
            >
              {saving ? (
                "Saving…"
              ) : saved ? (
                <>
                  <CheckCircle2 className="h-4 w-4" />
                  Saved!
                </>
              ) : isEdit ? (
                "Update Coupon"
              ) : (
                "Create Coupon"
              )}
            </Button>
          </div>
        </div>
        </form>
      </aside>
    </>
  );
}
