import { type Prisma, type PrismaClient } from '@prisma/client';
import { AppError } from '@common/errors/app-error';
import { apportion, computeInclusiveGstSplit } from '@common/gst/inclusive-gst';
import { resolveSupplySideState } from '@common/gst/pincode-state';
import { type InvoiceStorageAdapter } from '@common/interfaces/invoice-storage.interface';
import {
  REISSUED_DOCUMENT_NOTICE,
  amountPaiseToIndianWords,
  ensureInvoiceSnapshot,
  formatPlaceOfSupply,
  generateInvoiceForOrder,
  indianCalendarYear,
  isInvoiceEligibleOrderStatus,
  isUniqueConstraintViolation,
  resolveDocumentLogo,
  type InvoiceDocumentSnapshot
} from '@modules/invoices/generate-invoice';
import { readReturnRefunds, readReturnedQuantities } from '@modules/invoices/return-pricing';
import {
  renderCreditNotePdfBuffer,
  type CreditNoteLine,
  type CreditNotePdfPayload
} from '@modules/invoices/invoice-renderer';

/**
 * Credit notes: one per refund against an issued invoice.
 *
 * Legal basis (CGST Act 2017):
 *  - Section 34(1): a supplier may issue one or more credit notes for an invoice when the
 *    taxable value or tax charged exceeds what is payable, goods are returned, or the supply
 *    is deficient.
 *  - Rule 53(1A): the note carries the supplier's name, address and GSTIN; the nature of the
 *    document; a consecutive serial number of at most 16 characters, unique for a financial
 *    year; its date; the recipient's name and address with the State and its code; the number
 *    and date of the original invoice; the taxable value, rate and tax credited.
 *    https://gstzen.in/a/revised-tax-invoice-and-credit-or-debit-notes-cgst-rule-53.html
 *    https://taxguru.in/goods-and-service-tax/credit-note-debit-note-section-34-rule-53-cgst-act-2017.html
 *
 * The note mirrors the ORIGINAL invoice (its rates, HSN codes, seller and GST mode come from
 * the invoice snapshot), so an invoice without GST gets a plain note without tax columns.
 */

/** Everything a credit note prints, except the logo image. Kept on `CreditNote.documentSnapshot`. */
export type CreditNoteDocument = Omit<CreditNotePdfPayload, 'logo'>;

export type CreditNoteRefund = {
  orderId: string;
  reason: string;
  refundAmountPaise?: number;
  providerRefundId?: string;
  /** The refund's identity when the provider gave none. */
  refundKey?: string;
  /** Set when the refund pays for an approved return: those lines are credited first. */
  returnRequestId?: string;
};

/** What is still uncredited on an invoice. */
type InvoiceBalance = {
  lines: Array<{ totalPaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number }>;
  shippingPaise: number;
};

type CreditedAmounts = { lines: CreditNoteLine[]; shippingPaise: number; otherPaise: number };

const MAX_ALLOCATION_ATTEMPTS = 5;

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** Spread `amount` over `limits` in proportion, never exceeding any of them. */
function takeFrom(amount: number, limits: number[]): number[] {
  return amount >= sum(limits) ? [...limits] : apportion(amount, limits);
}

/**
 * Credit `amountPaise` against what is left of the invoice and reduce `balance` by it.
 *
 * Returned goods are credited first when the refund is for a return. Any other refund is spread
 * over the goods and the untaxed delivery charge in proportion to what is left of each. Tax is
 * carved out at the line's invoiced rate; the note that uses up a line takes exactly the tax
 * still on it, so the notes of a fully refunded invoice add up to the invoice to the paisa.
 */
export function creditAgainstInvoice(
  balance: InvoiceBalance,
  invoice: InvoiceDocumentSnapshot['document'],
  amountPaise: number,
  returnedValues?: number[]
): CreditedAmounts {
  const goods = balance.lines.map((line) => line.totalPaise);
  const credited = goods.map(() => 0);
  let left = amountPaise;
  let shippingPaise = 0;
  if (returnedValues) {
    const returnedGoods = goods.map((total, index) => Math.min(total, returnedValues[index] ?? 0));
    for (const limits of [returnedGoods, null]) {
      const taken = takeFrom(left, limits ?? goods.map((total, index) => total - (credited[index] ?? 0)));
      taken.forEach((value, index) => (credited[index] = (credited[index] ?? 0) + value));
      left -= sum(taken);
    }
    shippingPaise = Math.min(left, balance.shippingPaise);
    left -= shippingPaise;
  } else {
    const taken = takeFrom(left, [...goods, balance.shippingPaise]);
    shippingPaise = taken.pop() ?? 0;
    taken.forEach((value, index) => (credited[index] = value));
    left -= sum(taken) + shippingPaise;
  }

  const lines: CreditNoteLine[] = [];
  credited.forEach((creditedPaise, index) => {
    const remaining = balance.lines[index];
    const invoiced = invoice.lineItems[index];
    if (creditedPaise <= 0 || !remaining || !invoiced) return;
    const split = computeInclusiveGstSplit(creditedPaise, invoiced.taxRatePercent, invoice.isInterState === true);
    const isLast = creditedPaise === remaining.totalPaise;
    const tax = {
      cgstPaise: isLast ? remaining.cgstPaise : Math.min(split.cgstPaise, remaining.cgstPaise),
      sgstPaise: isLast ? remaining.sgstPaise : Math.min(split.sgstPaise, remaining.sgstPaise),
      igstPaise: isLast ? remaining.igstPaise : Math.min(split.igstPaise, remaining.igstPaise)
    };
    lines.push({
      invoiceLineIndex: index,
      name: invoiced.name,
      hsnCode: invoiced.hsnCode,
      taxRatePercent: invoiced.taxRatePercent,
      creditedPaise,
      ...tax
    });
  });
  subtract(balance, { lines, shippingPaise });
  return { lines, shippingPaise, otherPaise: left };
}

function subtract(balance: InvoiceBalance, credited: Pick<CreditedAmounts, 'lines' | 'shippingPaise'>): void {
  for (const line of credited.lines) {
    const remaining = balance.lines[line.invoiceLineIndex];
    if (!remaining) continue;
    remaining.totalPaise -= line.creditedPaise;
    remaining.cgstPaise -= line.cgstPaise;
    remaining.sgstPaise -= line.sgstPaise;
    remaining.igstPaise -= line.igstPaise;
  }
  balance.shippingPaise -= credited.shippingPaise;
}

function readCreditNoteDocument(value: unknown): CreditNoteDocument | null {
  const document = value as CreditNoteDocument | null | undefined;
  return document && Array.isArray(document.lines) ? document : null;
}

function buildCreditNoteDocument(input: {
  creditNoteNumber: string;
  issuedAt: Date;
  reason: string;
  amountPaise: number;
  invoice: InvoiceDocumentSnapshot;
  /** Notes already issued against the same invoice, oldest first. */
  priorNotes: Array<{ amountPaise: number; documentSnapshot: unknown }>;
  returnedValues?: number[] | undefined;
  /** Paise per invoice line that all completed returns of the order were priced at. */
  allReturnsValues?: number[] | undefined;
  reissued?: boolean;
}): CreditNoteDocument {
  const original = input.invoice.document;
  const balance: InvoiceBalance = {
    lines: original.lineItems.map((line) => ({
      totalPaise: line.lineTotalPaise,
      cgstPaise: line.cgstPaise,
      sgstPaise: line.sgstPaise,
      igstPaise: line.igstPaise
    })),
    // Null on an order placed without delivery: nothing was charged, so nothing to credit.
    shippingPaise: original.shippingPaise ?? 0
  };
  for (const prior of input.priorNotes) {
    const document = readCreditNoteDocument(prior.documentSnapshot);
    if (document) {
      subtract(balance, document);
    } else {
      creditAgainstInvoice(balance, original, prior.amountPaise);
    }
  }
  // One refund can pay for several returns at once. When it brings the credits to exactly what all
  // returns were priced at, it credits what is not credited yet of the returned lines.
  const creditedWithThis = input.amountPaise + sum(input.priorNotes.map((note) => note.amountPaise));
  const paysAllReturns =
    !input.returnedValues && input.allReturnsValues && sum(input.allReturnsValues) === creditedWithThis;
  const returnedValues = paysAllReturns
    ? input.allReturnsValues?.map((value, index) => {
        const credited = (original.lineItems[index]?.lineTotalPaise ?? 0) - (balance.lines[index]?.totalPaise ?? 0);
        return Math.max(value - credited, 0);
      })
    : input.returnedValues;
  const buyerState = resolveSupplySideState({
    pincode: original.buyer.pincode,
    stateName: original.buyer.state
  });
  return {
    creditNoteNumber: input.creditNoteNumber,
    originalInvoiceNumber: original.invoiceNumber,
    originalInvoiceIssuedAtIso: original.issuedAtIso,
    orderNumber: original.orderNumber,
    issuedAtIso: input.issuedAt.toISOString(),
    reason: paysAllReturns ? GOODS_RETURNED : input.reason,
    refundAmountPaise: input.amountPaise,
    amountInWords: amountPaiseToIndianWords(input.amountPaise),
    seller: original.seller,
    buyer: original.buyer,
    placeOfSupply: original.placeOfSupply ?? formatPlaceOfSupply(buyerState, original.buyer.state),
    ...(original.storeDisplayName ? { storeDisplayName: original.storeDisplayName } : {}),
    gstBilling: original.gstBilling !== false,
    isInterState: original.isInterState === true,
    ...creditAgainstInvoice(balance, original, input.amountPaise, returnedValues),
    ...(input.reissued || input.invoice.reconstructedAt
      ? { notice: input.reissued ? REISSUED_DOCUMENT_NOTICE : RECONSTRUCTED_INVOICE_NOTICE }
      : {})
  };
}

const GOODS_RETURNED = 'Goods returned';

const RECONSTRUCTED_INVOICE_NOTICE =
  'The tax rates and HSN codes of the original invoice were not kept in the system. The split above uses current records.';

/**
 * Next number in the store's own consecutive credit note series, `CRN-<year>-<seq>` (14
 * characters). The highest existing number plus one; the UNIQUE constraint settles a race and
 * the caller retries. Read by number and by date, because numbers sort as text: past 99999 the
 * longer ones are no longer on top. Older notes used `CN-<invoice serial>`, which was not consecutive.
 */
async function computeNextCreditNoteNumber(tx: Prisma.TransactionClient, now: Date): Promise<string> {
  const prefix = `CRN-${indianCalendarYear(now)}-`;
  let sequence = 0;
  for (const orderBy of [{ creditNoteNumber: 'desc' }, { issuedAt: 'desc' }] as const) {
    const notes = await tx.creditNote.findMany({
      where: { creditNoteNumber: { startsWith: prefix } },
      select: { creditNoteNumber: true },
      orderBy,
      take: 25
    });
    sequence = Math.max(sequence, ...notes.map((note) => Number(note.creditNoteNumber.slice(prefix.length))));
  }
  return `${prefix}${String(sequence + 1).padStart(5, '0')}`;
}

/**
 * Paise to credit on each invoice line for a return: what the return was priced at. A return
 * priced before those amounts were kept is credited by the share of units that came back.
 */
async function resolveReturnedValues(
  prisma: PrismaClient,
  refund: CreditNoteRefund,
  invoice: InvoiceDocumentSnapshot
): Promise<number[] | undefined> {
  if (!refund.returnRequestId) {
    return undefined;
  }
  const returnRequest = await prisma.returnRequest.findFirst({
    where: { id: refund.returnRequestId, orderId: refund.orderId },
    select: { items: true }
  });
  const refunds = readReturnRefunds(returnRequest?.items);
  const returned = readReturnedQuantities(returnRequest?.items);
  const values = invoice.document.lineItems.map((line, index) => {
    const orderItemId = invoice.lineOrderItemIds[index] ?? '';
    if (refunds.size > 0) {
      return refunds.get(orderItemId) ?? 0;
    }
    const share = Math.min(1, (returned.get(orderItemId) ?? 0) / Math.max(line.quantity, 1));
    return Math.round(line.lineTotalPaise * share);
  });
  return values.some((value) => value > 0) ? values : undefined;
}

/** Paise per invoice line that the completed returns of the order were priced at together. */
async function resolveAllReturnsValues(
  prisma: PrismaClient,
  orderId: string,
  invoice: InvoiceDocumentSnapshot
): Promise<number[] | undefined> {
  const settled = await prisma.returnRequest.findMany({
    where: { orderId, status: 'REFUNDED' },
    select: { items: true }
  });
  const refunds = settled.map(({ items }) => readReturnRefunds(items));
  const values = invoice.document.lineItems.map((_line, index) =>
    sum(refunds.map((refund) => refund.get(invoice.lineOrderItemIds[index] ?? '') ?? 0))
  );
  return values.some((value) => value > 0) ? values : undefined;
}

const STORED_NOTE_SELECT = {
  id: true,
  orderId: true,
  invoiceId: true,
  creditNoteNumber: true,
  amountPaise: true,
  reason: true,
  pdfUrl: true,
  issuedAt: true,
  documentSnapshot: true
} as const;

type StoredCreditNote = Prisma.CreditNoteGetPayload<{ select: typeof STORED_NOTE_SELECT }>;

/**
 * Issue the credit note of one refund. Safe to repeat: the refund's key is unique, so a
 * redelivered or concurrent run finds the note and only finishes a PDF that is still missing.
 * The number is taken in a short transaction; rendering and storage happen outside it.
 */
export async function generateCreditNoteForOrder(
  prisma: PrismaClient,
  refund: CreditNoteRefund,
  storage: InvoiceStorageAdapter
): Promise<void> {
  const refundKey = refund.providerRefundId ?? refund.refundKey ?? `${refund.orderId}-${refund.refundAmountPaise ?? 'full'}`;
  const note = await issueCreditNote(prisma, refund, refundKey, storage);
  if (note && !note.pdfUrl) {
    await storeCreditNotePdf(prisma, note, storage);
  }
}

/** How credit notes were recorded before the `CreditNote` table was used: `CREDIT_NOTE|{json}`. */
const LEGACY_NOTE_PREFIX = 'CREDIT_NOTE|';

/**
 * Copy credit notes that exist only as order history rows into `CreditNote`. The migration does
 * the same, but the previous release's workers keep running, and may issue notes, until the
 * deploy stops them after it. Same values as the migration, safe to repeat: the workers run it
 * for every order when they start, and issuing a note runs it for that order.
 *
 * @returns how many notes were copied.
 */
export async function adoptLegacyCreditNotes(prisma: PrismaClient, orderId?: string): Promise<number> {
  const rows = await prisma.orderStatusHistory.findMany({
    where: { note: { startsWith: LEGACY_NOTE_PREFIX }, ...(orderId ? { orderId } : {}) },
    select: {
      id: true,
      orderId: true,
      note: true,
      createdAt: true,
      order: { select: { invoice: { select: { id: true, invoiceNumber: true, pdfUrl: true } } } }
    },
    orderBy: { createdAt: 'asc' }
  });
  const data = rows.flatMap(({ id, orderId: noteOrderId, note, createdAt, order }) => {
    const field = (name: string) => new RegExp(`"${name}":"([\\w-]+)"`).exec(note ?? '')?.[1];
    const creditNoteNumber = field('creditNoteNumber');
    const amountPaise = /Refund processed \((\d{1,9}) paise\)/.exec(note ?? '')?.[1];
    const invoice = order.invoice;
    // Only what was recorded is copied. A row that lacks any of it is left alone.
    if (!creditNoteNumber || !amountPaise || !invoice || invoice.invoiceNumber !== field('originalInvoiceNumber')) {
      return [];
    }
    return {
      id,
      invoiceId: invoice.id,
      orderId: noteOrderId,
      creditNoteNumber,
      amountPaise: Number(amountPaise),
      reason: 'Refund processed',
      pdfUrl: invoice.pdfUrl.replace(/[^/]+$/, `${creditNoteNumber}.pdf`),
      issuedAt: createdAt,
      refundKey: field('providerRefundId') ?? null
    };
  });
  return data.length === 0 ? 0 : (await prisma.creditNote.createMany({ data, skipDuplicates: true })).count;
}

async function issueCreditNote(
  prisma: PrismaClient,
  refund: CreditNoteRefund,
  refundKey: string,
  storage: InvoiceStorageAdapter
): Promise<StoredCreditNote | null> {
  const findExisting = () => prisma.creditNote.findUnique({ where: { refundKey }, select: STORED_NOTE_SELECT });
  let existing = await findExisting();
  // The previous release may have issued this very note before it was stopped mid-job.
  if (!existing && (await adoptLegacyCreditNotes(prisma, refund.orderId)) > 0) {
    existing = await findExisting();
  }
  if (existing) {
    return existing;
  }
  const order = await prisma.order.findUnique({
    where: { id: refund.orderId },
    select: { status: true, total: true, payment: { select: { amount: true } } }
  });
  if (!order) {
    return null;
  }
  let invoice = await ensureInvoiceSnapshot(prisma, refund.orderId);
  if (!invoice && isInvoiceEligibleOrderStatus(order.status)) {
    // Refunded before the invoice job ran: the invoice comes first, then its credit note.
    await generateInvoiceForOrder(prisma, refund.orderId, storage);
    invoice = await ensureInvoiceSnapshot(prisma, refund.orderId);
  }
  if (!invoice) {
    return null;
  }

  const { invoiceId, snapshot } = invoice;
  const amountPaise = refund.refundAmountPaise ?? order.payment?.amount ?? order.total;
  const returnedValues = await resolveReturnedValues(prisma, refund, snapshot);
  const allReturnsValues = returnedValues ? undefined : await resolveAllReturnsValues(prisma, refund.orderId, snapshot);
  const reason = returnedValues ? GOODS_RETURNED : refund.reason.replace(/\s*\(\d+ paise\)$/, '');

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(async (tx) => {
        // Two refunds of one invoice share what is left of it, so they take turns.
        await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${invoiceId} FOR UPDATE`;
        const priorNotes = await tx.creditNote.findMany({
          where: { invoiceId },
          select: { amountPaise: true, documentSnapshot: true },
          orderBy: [{ issuedAt: 'asc' }, { creditNoteNumber: 'asc' }]
        });
        const issuedAt = new Date();
        const creditNoteNumber = await computeNextCreditNoteNumber(tx, issuedAt);
        const document = buildCreditNoteDocument({
          creditNoteNumber,
          issuedAt,
          reason,
          amountPaise,
          invoice: snapshot,
          priorNotes,
          returnedValues,
          allReturnsValues
        });
        const created = await tx.creditNote.create({
          data: {
            invoiceId,
            orderId: refund.orderId,
            creditNoteNumber,
            amountPaise,
            reason: document.reason,
            issuedAt,
            refundKey,
            documentSnapshot: document as unknown as Prisma.InputJsonValue
          },
          select: STORED_NOTE_SELECT
        });
        await tx.orderStatusHistory.create({
          data: {
            orderId: refund.orderId,
            fromStatus: order.status,
            toStatus: order.status,
            triggeredBy: 'SYSTEM',
            note: `Credit note ${creditNoteNumber} issued against invoice ${invoice.invoiceNumber}`
          }
        });
        return created;
      });
    } catch (error) {
      if (!isUniqueConstraintViolation(error)) {
        throw error;
      }
      // Either this refund was handled by a parallel run, or another order took the number.
      const winner = await findExisting();
      if (winner) {
        return winner;
      }
      if (attempt >= MAX_ALLOCATION_ATTEMPTS) {
        throw error;
      }
    }
  }
}

/** Render a credit note from its snapshot and store the file. Returns the PDF. */
async function storeCreditNotePdf(
  prisma: PrismaClient,
  note: StoredCreditNote,
  storage: InvoiceStorageAdapter
): Promise<Buffer | null> {
  const document = readCreditNoteDocument(note.documentSnapshot) ?? (await rebuildCreditNoteDocument(prisma, note));
  if (!document) {
    return null;
  }
  const content = await renderCreditNotePdfBuffer({ ...document, logo: await resolveDocumentLogo(prisma) });
  const uploaded = await storage.uploadInvoicePdf({
    orderId: note.orderId,
    invoiceNumber: note.creditNoteNumber,
    content
  });
  await prisma.creditNote.update({
    where: { id: note.id },
    data: { pdfUrl: uploaded.storageReference, documentSnapshot: document as unknown as Prisma.InputJsonValue }
  });
  return content;
}

/** Details of a note issued before snapshots existed: its own number, date and amount, marked as a reissue. */
async function rebuildCreditNoteDocument(
  prisma: PrismaClient,
  note: StoredCreditNote
): Promise<CreditNoteDocument | null> {
  const invoice = await ensureInvoiceSnapshot(prisma, note.orderId);
  if (!invoice) {
    return null;
  }
  return buildCreditNoteDocument({
    creditNoteNumber: note.creditNoteNumber,
    issuedAt: note.issuedAt,
    reason: note.reason,
    amountPaise: note.amountPaise,
    invoice: invoice.snapshot,
    priorNotes: await prisma.creditNote.findMany({
      where: { invoiceId: note.invoiceId, issuedAt: { lt: note.issuedAt } },
      select: { amountPaise: true, documentSnapshot: true },
      orderBy: [{ issuedAt: 'asc' }, { creditNoteNumber: 'asc' }]
    }),
    reissued: true
  });
}

/**
 * The PDF of an issued credit note, rendered again under its number when the file is missing.
 * Null when there is no such note, or it is not on an order of `userId` when that is given.
 */
export async function readCreditNotePdf(
  prisma: PrismaClient,
  storage: InvoiceStorageAdapter,
  key: { orderId: string; creditNoteNumber: string; userId?: string }
): Promise<Buffer | null> {
  const note = await prisma.creditNote.findFirst({
    where: {
      orderId: key.orderId,
      creditNoteNumber: key.creditNoteNumber,
      ...(key.userId ? { order: { userId: key.userId } } : {})
    },
    select: STORED_NOTE_SELECT
  });
  if (!note) {
    return null;
  }
  if (note.pdfUrl) {
    try {
      return await storage.readInvoicePdf(note.pdfUrl);
    } catch (error) {
      if (!(error instanceof AppError && error.statusCode === 404)) {
        throw error;
      }
    }
  }
  return storeCreditNotePdf(prisma, note, storage);
}
