-- Money owed back on orders that were not cancelled (approved returns, admin partial
-- refunds). Existing rows start at 0 unless a refund is with the provider right now (below):
-- nothing recorded whether past COD returns were already paid by hand, and inventing a debt
-- invites a second payout.
ALTER TABLE "Payment" ADD COLUMN "refundOwedPaise" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Payment" ADD COLUMN "refundOwedSince" TIMESTAMP(3);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_refundOwedPaise_nonnegative" CHECK ("refundOwedPaise" >= 0);

-- A refund that is with the provider at deploy time IS a known debt. Without this its
-- refund.processed would be taken off a LATER debt of the same order, and that customer
-- would never be paid. Cancelled orders derive their debt from the balance instead.
UPDATE "Payment" AS p
SET "refundOwedPaise" = LEAST(p."refundPendingAmountPaise", p."amount" - p."refundedAmountPaise"),
    "refundOwedSince" = timezone('UTC', now())
FROM "Order" AS o
WHERE o."id" = p."orderId"
  AND o."status" <> 'CANCELLED'
  AND p."status" IN ('CAPTURED', 'PARTIALLY_REFUNDED')
  AND p."refundPendingAmountPaise" > 0
  AND p."amount" > p."refundedAmountPaise";

-- Refunds the merchant paid outside the gateway. The unique idempotencyKey is what stops
-- a retried request from recording the same payout twice.
CREATE TYPE "ManualRefundMethod" AS ENUM ('CASH', 'UPI', 'BANK_TRANSFER', 'OTHER');

CREATE TABLE "ManualRefund" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "method" "ManualRefundMethod" NOT NULL,
    "reference" TEXT NOT NULL,
    "adminUserId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ManualRefund_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ManualRefund_amountPaise_positive" CHECK ("amountPaise" > 0)
);

CREATE UNIQUE INDEX "ManualRefund_idempotencyKey_key" ON "ManualRefund"("idempotencyKey");
CREATE INDEX "ManualRefund_orderId_idx" ON "ManualRefund"("orderId");

ALTER TABLE "ManualRefund" ADD CONSTRAINT "ManualRefund_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Outbox dispatch lease (NULL = unclaimed). Existing PENDING rows stay claimable.
ALTER TABLE "OutboxMessage" ADD COLUMN "lockedUntil" TIMESTAMP(3);
