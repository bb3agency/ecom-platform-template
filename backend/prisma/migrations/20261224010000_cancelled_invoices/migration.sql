-- An order whose items change before dispatch gets a new invoice under the next number. The
-- invoice it replaces is kept here: its number stays used and is reported as cancelled in
-- GSTR-1 (documents issued). Additive: nothing reads or writes this table before the new code.
CREATE TABLE "CancelledInvoice" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "invoiceNumber" TEXT NOT NULL,
  "replacedByInvoiceNumber" TEXT NOT NULL,
  "pdfUrl" TEXT NOT NULL,
  "documentSnapshot" JSONB,
  "issuedAt" TIMESTAMP(3) NOT NULL,
  "cancelledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "CancelledInvoice_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CancelledInvoice_invoiceNumber_key" ON "CancelledInvoice"("invoiceNumber");
CREATE INDEX "CancelledInvoice_orderId_idx" ON "CancelledInvoice"("orderId");

ALTER TABLE "CancelledInvoice" ADD CONSTRAINT "CancelledInvoice_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
