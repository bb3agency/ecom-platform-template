-- Issued invoices and credit notes keep everything they print, so a later change to a product,
-- a GST rate or the seller profile can never alter a document that was already issued.
-- Invoices issued before this migration keep NULL: their values are not known and not invented.
ALTER TABLE "Invoice" ADD COLUMN "documentSnapshot" JSONB;
ALTER TABLE "CreditNote" ADD COLUMN "documentSnapshot" JSONB;

-- One credit note per refund, enforced by the database.
ALTER TABLE "CreditNote" ADD COLUMN "refundKey" TEXT;
CREATE UNIQUE INDEX "CreditNote_refundKey_key" ON "CreditNote"("refundKey");

-- Until now an issued credit note was recorded only as a 'CREDIT_NOTE|{json}' order history row.
-- Copy those into the table. Every value is one that was recorded at the time (the number, the
-- invoice, the refund id, the amount in the reason text, the row's timestamp); rows that lack
-- any of them are left alone. The PDF was stored next to the invoice's under the note's number.
INSERT INTO "CreditNote" (
  "id", "invoiceId", "orderId", "creditNoteNumber", "amountPaise", "reason", "pdfUrl", "issuedAt", "refundKey"
)
SELECT
  parsed."id",
  invoice."id",
  parsed."orderId",
  parsed.credit_note_number,
  parsed.amount_paise::INTEGER,
  'Refund processed',
  regexp_replace(invoice."pdfUrl", '[^/]+$', parsed.credit_note_number || '.pdf'),
  parsed."createdAt",
  parsed.provider_refund_id
FROM (
  SELECT
    history."id",
    history."orderId",
    history."createdAt",
    substring(history."note" FROM '"creditNoteNumber":"([A-Za-z0-9-]+)"') AS credit_note_number,
    substring(history."note" FROM '"originalInvoiceNumber":"([A-Za-z0-9-]+)"') AS invoice_number,
    substring(history."note" FROM 'Refund processed \(([0-9]{1,9}) paise\)') AS amount_paise,
    substring(history."note" FROM '"providerRefundId":"([A-Za-z0-9_-]+)"') AS provider_refund_id
  FROM "OrderStatusHistory" AS history
  WHERE left(history."note", 12) = 'CREDIT_NOTE|'
) AS parsed
JOIN "Invoice" AS invoice
  ON invoice."orderId" = parsed."orderId" AND invoice."invoiceNumber" = parsed.invoice_number
WHERE parsed.credit_note_number IS NOT NULL AND parsed.amount_paise IS NOT NULL
ORDER BY parsed."createdAt"
ON CONFLICT DO NOTHING;
