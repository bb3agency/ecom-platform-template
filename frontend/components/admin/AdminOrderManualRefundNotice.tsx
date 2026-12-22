"use client";

import { useRef, useState, type FormEvent } from "react";
import { Banknote } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/console";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { notifyAdminDataChanged } from "@/lib/admin-data-refresh";
import { formatPaise } from "@/lib/admin-format";
import {
  MANUAL_REFUND_METHODS,
  buildManualRefund,
  type ManualRefundMethod,
} from "@/lib/admin-manual-refund";
import { getApiErrorMessage } from "@/lib/error-messages";
import { createIdempotencyKey } from "@/lib/idempotency";
import { createMutationGate } from "@/lib/mutation-gate";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { toast } from "@/lib/toast";

interface AdminOrderManualRefundNoticeProps {
  orderId: string;
  owedPaise: number;
  onUpdated: () => void;
}

/**
 * Money owed on a cash on delivery order. There is no online payment to reverse, so the
 * merchant pays the customer and records it here. Nothing is sent to Razorpay.
 */
export function AdminOrderManualRefundNotice({ orderId, owedPaise, onUpdated }: AdminOrderManualRefundNoticeProps) {
  const api = useAuthenticatedApi();
  const { adminUser } = useAdminAuth();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<ManualRefundMethod>("UPI");
  const [reference, setReference] = useState("");
  const [errors, setErrors] = useState<{ amount?: string; reference?: string; form?: string }>({});
  const [gate] = useState(() => createMutationGate((active) => setSaving(active !== null)));
  // Same key while the details are unchanged, so retrying after a timeout records one payment.
  const pendingKey = useRef<{ payload: string; key: string } | null>(null);

  const owed = formatPaise(owedPaise);
  const canRefund = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.ordersRefund);
  const referenceHint = MANUAL_REFUND_METHODS.find((item) => item.value === method)?.referenceHint ?? "";

  function openForm() {
    setAmount(String(owedPaise / 100));
    setReference("");
    setErrors({});
    setOpen(true);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const result = buildManualRefund({ amount, method, reference }, { amountPaise: owedPaise, label: owed });
    if (!result.ok) {
      setErrors(result.errors);
      return;
    }
    setErrors({});
    const payload = JSON.stringify(result.payload);
    if (pendingKey.current?.payload !== payload) {
      pendingKey.current = { payload, key: createIdempotencyKey() };
    }
    const { key } = pendingKey.current;
    const sent = await gate.run("manual-refund", () =>
      api(`/admin/orders/${orderId}/refund/manual`, { method: "POST", idempotencyKey: key, body: payload }),
    );
    if (sent.ok) {
      pendingKey.current = null;
      setOpen(false);
      toast.success(`Refund of ${formatPaise(result.payload.amountPaise)} recorded.`);
      notifyAdminDataChanged(["orders", "dashboard", "payments"]);
      onUpdated();
    } else if (sent.reason === "error") {
      setErrors({ form: getApiErrorMessage(sent.error) });
    }
  }

  return (
    <>
      <Notice
        tone="danger"
        icon={Banknote}
        title={`You owe the customer ${owed}`}
        action={
          canRefund ? (
            <Button type="button" size="lg" variant="outline" onClick={openForm}>
              Record refund paid
            </Button>
          ) : null
        }
      >
        <p>
          This order was paid in cash on delivery, so it can&apos;t be refunded online. Pay the customer by UPI, bank
          transfer or cash, then record it here.
        </p>
      </Notice>

      <Dialog open={open} onOpenChange={(next) => (saving ? undefined : setOpen(next))}>
        <DialogContent>
          <form noValidate onSubmit={(event) => void submit(event)} className="flex min-h-0 flex-col">
            <DialogHeader>
              <DialogTitle>Record refund paid</DialogTitle>
              <DialogDescription>
                Only record money you have already sent. This doesn&apos;t pay the customer.
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-4">
              {errors.form ? (
                <p role="alert" className="text-sm text-destructive">
                  {errors.form}
                </p>
              ) : null}
              <div className="flex flex-col gap-1.5">
                <label htmlFor="manual-refund-amount" className="text-sm font-medium text-foreground">
                  Amount paid (₹)
                </label>
                <Input
                  id="manual-refund-amount"
                  inputMode="decimal"
                  autoComplete="off"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  disabled={saving}
                  aria-invalid={errors.amount ? true : undefined}
                  aria-describedby="manual-refund-amount-help"
                />
                <p
                  id="manual-refund-amount-help"
                  className={errors.amount ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
                >
                  {errors.amount ?? `${owed} is owed. You can record it in parts.`}
                </p>
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="manual-refund-method" className="text-sm font-medium text-foreground">
                  Paid by
                </label>
                <select
                  id="manual-refund-method"
                  value={method}
                  onChange={(event) => setMethod(event.target.value as ManualRefundMethod)}
                  disabled={saving}
                  className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  {MANUAL_REFUND_METHODS.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="manual-refund-reference" className="text-sm font-medium text-foreground">
                  Reference
                </label>
                <Input
                  id="manual-refund-reference"
                  autoComplete="off"
                  maxLength={120}
                  value={reference}
                  onChange={(event) => setReference(event.target.value)}
                  disabled={saving}
                  aria-invalid={errors.reference ? true : undefined}
                  aria-describedby="manual-refund-reference-help"
                />
                <p
                  id="manual-refund-reference-help"
                  className={errors.reference ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
                >
                  {errors.reference ?? `${referenceHint}. The customer sees this on their order.`}
                </p>
              </div>
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={saving}>
                Cancel
              </Button>
              <Button type="submit" loading={saving}>
                Record refund
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
