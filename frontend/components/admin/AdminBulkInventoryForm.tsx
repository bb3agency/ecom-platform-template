"use client";

import { useRef, useState } from "react";
import { AdminSection } from "@/components/admin/AdminSection";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import type { AdminBulkInventoryResult } from "@/lib/admin-api";
import { getApiErrorMessage, isApiErrorWithCode } from "@/lib/error-messages";
import { extractAdminValidationFields } from "@/lib/admin-form-validation";
import { createIdempotencyKey } from "@/lib/idempotency";
import { createMutationGate } from "@/lib/mutation-gate";
import { notifyAdminDataChanged } from "@/lib/admin-data-refresh";
import {
  composeStockReason,
  parseStockInteger,
  STOCK_REASON_CODES,
  STOCK_REASON_NOTE_MAX,
} from "@/lib/inventory-status";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Notice } from "@/components/ui/console";
import { Boxes, CheckCircle2, Loader2, Plus, X } from "lucide-react";

const inputClass =
  "h-9 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary";
const inputErrorClass = "!border-destructive ring-2 ring-destructive/25";

const VARIANT_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface BulkRow {
  /** What the merchant knows the variant by: its SKU, or its variant ID. */
  item: string;
  quantity: string;
  lowStockThreshold: string;
}

type BulkRowErrors = Partial<Record<keyof BulkRow, string>>;

interface BulkUpdate {
  sku?: string;
  variantId?: string;
  quantity?: number;
  lowStockThreshold?: number;
}

function emptyRow(): BulkRow {
  return { item: "", quantity: "", lowStockThreshold: "" };
}

function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function AdminBulkInventoryForm() {
  const api = useAuthenticatedApi();
  const { adminUser } = useAdminAuth();
  const canWrite = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.inventoryWrite);

  const [rows, setRows] = useState<BulkRow[]>([emptyRow()]);
  const [rowErrors, setRowErrors] = useState<Record<number, BulkRowErrors>>({});
  // One reason for the whole batch — it is recorded on every movement of the run.
  const [reasonCode, setReasonCode] = useState("");
  const [reasonNote, setReasonNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<(AdminBulkInventoryResult & { failedRows: string[] }) | null>(null);
  const [gate] = useState(() => createMutationGate());
  /** Same idempotency key while the payload is unchanged (retry safety). */
  const pendingKeyRef = useRef<{ payload: string; key: string } | null>(null);

  if (!canWrite) return null;

  function patchRow(index: number, patch: Partial<BulkRow>) {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
    setRowErrors((prev) => {
      if (!prev[index]) return prev;
      const next = { ...prev };
      delete next[index];
      return next;
    });
  }

  async function onSubmit() {
    // Every non-blank row is validated and reported. A mistyped number is never
    // silently dropped (that used to report "Updated 0 variant(s)" and look fine).
    const nextRowErrors: Record<number, BulkRowErrors> = {};
    const updates: BulkUpdate[] = [];
    /** The row each update came from; empty rows are not sent. */
    const sentRows: number[] = [];
    const rowByItem = new Map<string, number>();

    rows.forEach((row, index) => {
      const isBlank =
        !row.item.trim() && !row.quantity.trim() && !row.lowStockThreshold.trim();
      if (isBlank) return;

      const errors: BulkRowErrors = {};
      const item = row.item.trim();
      const update: BulkUpdate = VARIANT_ID.test(item) ? { variantId: item } : { sku: item };

      if (!item) {
        errors.item = "Enter a SKU or a variant ID.";
      } else {
        // Capitals make another SKU, but not another ID.
        const name = update.variantId?.toLowerCase() ?? item;
        const earlier = rowByItem.get(name);
        if (earlier !== undefined) errors.item = `Already entered in row ${earlier + 1}.`;
        else rowByItem.set(name, index);
      }
      if (row.quantity.trim()) {
        const parsed = parseStockInteger(row.quantity, { label: "Quantity", min: 0 });
        if (parsed.ok) update.quantity = parsed.value;
        else errors.quantity = parsed.message;
      }
      if (row.lowStockThreshold.trim()) {
        const parsed = parseStockInteger(row.lowStockThreshold, {
          label: "Low stock threshold",
          min: 0,
        });
        if (parsed.ok) update.lowStockThreshold = parsed.value;
        else errors.lowStockThreshold = parsed.message;
      }
      if (
        Object.keys(errors).length === 0 &&
        update.quantity === undefined &&
        update.lowStockThreshold === undefined
      ) {
        errors.quantity = "Enter a quantity or a threshold for this row.";
      }

      if (Object.keys(errors).length > 0) {
        nextRowErrors[index] = errors;
        return;
      }
      updates.push(update);
      sentRows.push(index);
    });

    const badRows = Object.keys(nextRowErrors).map((index) => Number(index) + 1);
    if (badRows.length > 0) {
      setRowErrors(nextRowErrors);
      setResult(null);
      setError(
        `Fix ${badRows.length === 1 ? "row" : "rows"} ${badRows.join(", ")} before applying — nothing was sent.`,
      );
      return;
    }

    setRowErrors({});
    if (updates.length === 0) {
      setError("Add at least one row with a SKU or variant ID and a quantity or threshold.");
      return;
    }

    const reason = composeStockReason(reasonCode, reasonNote);
    const payload = JSON.stringify({ updates, ...(reason ? { reason } : {}) });
    if (pendingKeyRef.current?.payload !== payload) {
      pendingKeyRef.current = { payload, key: createIdempotencyKey() };
    }
    const idempotencyKey = pendingKeyRef.current.key;

    setSaving(true);
    setError(null);
    setResult(null);
    const outcome = await gate.run("bulk-inventory", () =>
      api<AdminBulkInventoryResult>("/admin/inventory/bulk-update", {
        method: "POST",
        idempotencyKey,
        body: payload,
      }),
    );
    setSaving(false);

    if (outcome.ok) {
      pendingKeyRef.current = null;
      const { failed } = outcome.value;
      const failedRows = sentRows
        .filter((_, i) => failed.includes(updates[i]!.sku ?? updates[i]!.variantId!))
        .map((index) => rows[index]!);
      // Saved rows go: sent again with the next batch, they would undo what was sold since.
      const done = new Set(rows.filter((row) => !failedRows.includes(row)));
      setRows((current) => {
        const left = current.filter((row) => !done.has(row));
        return left.length > 0 ? left : [emptyRow()];
      });
      setRowErrors(
        Object.fromEntries(failedRows.map((_, index) => [index, { item: "No variant has this SKU or ID." }])),
      );
      setResult({
        ...outcome.value,
        failedRows: failedRows.map((row, index) => `row ${index + 1} (${row.item.trim()})`),
      });
      notifyAdminDataChanged(["inventory", "products", "dashboard"]);
      return;
    }
    if (outcome.reason === "busy") return;

    if (isApiErrorWithCode(outcome.error, "CONFLICT")) {
      setError(
        "A concurrent inventory change blocked this batch. Reload the inventory list and apply it again.",
      );
      notifyAdminDataChanged(["inventory"]);
      return;
    }
    if (isApiErrorWithCode(outcome.error, "VALIDATION_ERROR")) {
      const fields = extractAdminValidationFields(outcome.error);
      // Field paths look like `updates/3/quantity` — map them back onto the row.
      const mapped: Record<number, BulkRowErrors> = {};
      for (const entry of fields) {
        const match = entry.field.match(/^updates\/(\d+)\/(variantId|sku|quantity|lowStockThreshold)$/);
        if (!match) continue;
        const index = sentRows[Number(match[1])] ?? Number(match[1]);
        const key = match[2] === "variantId" || match[2] === "sku" ? "item" : match[2];
        mapped[index] = { ...mapped[index], [key]: entry.message };
      }
      if (Object.keys(mapped).length > 0) {
        setRowErrors(mapped);
        setError(
          `The server rejected ${Object.keys(mapped).length === 1 ? "row" : "rows"} ${Object.keys(mapped)
            .map((index) => Number(index) + 1)
            .join(", ")}. Fix the highlighted field and apply again.`,
        );
        return;
      }
      setError(getApiErrorMessage(outcome.error));
      return;
    }
    setError(getApiErrorMessage(outcome.error));
  }

  return (
    <AdminSection
      title="Bulk inventory update"
      description="Update up to 100 variants in one request."
    >
      <div className="grid min-w-0 grid-cols-1 gap-4 rounded-2xl border border-border bg-card p-5">
        <p className="text-sm font-semibold text-foreground">Variant updates</p>
        {rows.length === 0 ? (
          <EmptyState
            icon={Boxes}
            headline="No rows yet"
            description="Add a row for each variant whose stock or threshold you want to change."
            action={
              <Button type="button" variant="outline" onClick={() => setRows([emptyRow()])}>
                <Plus aria-hidden />
                Add row
              </Button>
            }
          />
        ) : (
          <div className="grid min-w-0 grid-cols-1 gap-2">
            {rows.map((row, index) => {
              const errors = rowErrors[index] ?? {};
              return (
                <div
                  key={index}
                  className="grid min-w-0 grid-cols-2 items-start gap-2 rounded-xl border border-border bg-muted/30 p-3 md:grid-cols-[1fr_1fr_1fr_auto]"
                >
                  <label className="col-span-2 grid min-w-0 gap-1 text-xs font-medium text-muted-foreground md:col-span-1">
                    SKU or variant ID
                    <input
                      className={errors.item ? `${inputClass} ${inputErrorClass}` : inputClass}
                      placeholder="As in the stock table above"
                      maxLength={100}
                      aria-label={`SKU or variant ID, row ${index + 1}`}
                      aria-invalid={errors.item ? true : undefined}
                      value={row.item}
                      onChange={(event) => patchRow(index, { item: event.target.value })}
                    />
                    {errors.item ? (
                      <span className="text-destructive">{errors.item}</span>
                    ) : null}
                  </label>
                  <label className="grid min-w-0 gap-1 text-xs font-medium text-muted-foreground">
                    Quantity
                    <input
                      className={errors.quantity ? `${inputClass} ${inputErrorClass}` : inputClass}
                      placeholder="Whole number"
                      inputMode="numeric"
                      aria-label={`Quantity, row ${index + 1}`}
                      aria-invalid={errors.quantity ? true : undefined}
                      value={row.quantity}
                      onChange={(event) => patchRow(index, { quantity: event.target.value })}
                    />
                    {errors.quantity ? (
                      <span className="text-destructive">{errors.quantity}</span>
                    ) : null}
                  </label>
                  <label className="grid min-w-0 gap-1 text-xs font-medium text-muted-foreground">
                    Low stock threshold
                    <input
                      className={
                        errors.lowStockThreshold ? `${inputClass} ${inputErrorClass}` : inputClass
                      }
                      placeholder="Whole number"
                      inputMode="numeric"
                      aria-label={`Low stock threshold, row ${index + 1}`}
                      aria-invalid={errors.lowStockThreshold ? true : undefined}
                      value={row.lowStockThreshold}
                      onChange={(event) =>
                        patchRow(index, { lowStockThreshold: event.target.value })
                      }
                    />
                    {errors.lowStockThreshold ? (
                      <span className="text-destructive">{errors.lowStockThreshold}</span>
                    ) : null}
                  </label>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Remove row ${index + 1}`}
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                    onClick={() => {
                      setRows(rows.filter((_, i) => i !== index));
                      setRowErrors({});
                    }}
                  >
                    <X aria-hidden />
                  </Button>
                </div>
              );
            })}
          </div>
        )}
        <div className="grid min-w-0 grid-cols-1 gap-2 rounded-xl border border-border bg-muted/20 p-3 sm:grid-cols-[auto_1fr]">
          <label className="grid min-w-0 gap-1 text-xs font-medium text-muted-foreground">
            Reason for this batch
            <select
              className={inputClass}
              value={reasonCode}
              aria-label="Reason for this batch"
              onChange={(event) => setReasonCode(event.target.value)}
            >
              <option value="">No reason given</option>
              {STOCK_REASON_CODES.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
          </label>
          <label className="grid min-w-0 gap-1 text-xs font-medium text-muted-foreground">
            Note (optional)
            <input
              className={inputClass}
              value={reasonNote}
              maxLength={STOCK_REASON_NOTE_MAX}
              placeholder="e.g. quarterly stock count, aisle 3"
              aria-label="Batch note"
              onChange={(event) => setReasonNote(event.target.value)}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={rows.length >= 100}
            onClick={() => setRows([...rows, emptyRow()])}
          >
            <Plus aria-hidden />
            Add row
          </Button>
          <Button
            type="button"
            loading={saving}
            disabled={rows.length === 0}
            onClick={() => void onSubmit()}
          >
            Apply bulk update
          </Button>
          {saving ? (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              Applying updates…
            </span>
          ) : null}
        </div>
        {error ? <Notice tone="danger">{error}</Notice> : null}
        {result ? (
          <div className="grid min-w-0 gap-1 text-sm text-foreground">
            {result.failed.length > 0 ? (
              <Notice
                tone={result.updated > 0 ? "warning" : "danger"}
                title={
                  result.updated > 0
                    ? `${countLabel(result.updated, "variant")} updated, ${countLabel(result.failed.length, "row")} not updated`
                    : "Nothing was updated"
                }
              >
                No variant was found for{" "}
                {(result.failedRows.length > 0 ? result.failedRows : result.failed).join(", ")}.
              </Notice>
            ) : (
              <p className="flex items-center gap-1.5">
                <CheckCircle2 className="size-4 text-success" aria-hidden />
                {countLabel(result.updated, "variant")} updated.
              </p>
            )}
            {result.batchId && result.updated > 0 ? (
              // Every movement of this run shares the batch ID, so an operator can
              // identify it later in a variant's adjustment history.
              <p className="text-xs text-muted-foreground">
                Batch ID <span className="font-mono text-foreground">{result.batchId}</span> — shown
                against each movement in the adjustment history.
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </AdminSection>
  );
}
