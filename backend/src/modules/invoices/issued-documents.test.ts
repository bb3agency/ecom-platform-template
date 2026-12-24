import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@common/errors/app-error';
import { readReturnRequestIdFromRefundNotes } from '@common/orders/return-refund-reason';
import { OrdersService } from '@modules/orders/orders.service';
import { createOrderProcessingWorker } from '@queues/workers/order-processing.worker';
import { adoptLegacyCreditNotes, generateCreditNoteForOrder, readCreditNotePdf, type CreditNoteDocument } from './generate-credit-note';
import {
  REISSUED_DOCUMENT_NOTICE,
  generateInvoiceForOrder,
  regenerateInvoicePdfForOrder,
  type InvoiceDocumentSnapshot
} from './generate-invoice';
import * as renderer from './invoice-pdf';

type Row = Record<string, unknown>;

/**
 * A store in memory, reached through the real delegates' calls. Unique columns are enforced the
 * way Postgres does (P2002), and a transaction is one at a time per invoice row lock.
 */
function buildStore() {
  const settings: Row = {
    storeName: 'Test Store',
    sellerLegalName: 'Test Store Pvt Ltd',
    sellerAddress: 'Street 1, Hyderabad',
    sellerState: 'Telangana',
    pickupPincode: '500001',
    gstin: '36ABCDE1234F1Z5',
    fssaiNumber: null,
    gstBillingEnabled: true,
    gstInvoicingEnabled: true
  };
  const products = [
    { id: 'p1', gstRate: 5, hsnCode: '2106' },
    { id: 'p2', gstRate: 18, hsnCode: '1704' }
  ];
  const order = {
    id: 'order_1',
    orderNumber: 'ORD-1',
    userId: 'user_1',
    status: 'DELIVERED',
    subtotal: 100000,
    discountAmount: 0,
    shippingCharge: 5000,
    total: 105000,
    shippingAddress: {
      fullName: 'A Customer',
      line1: 'Street 2',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037'
    },
    paymentMode: 'PREPAID',
    payment: {
      id: 'pay_row',
      amount: 105000,
      status: 'CAPTURED',
      providerPaymentId: 'pay_1',
      refundedAmountPaise: 0,
      refundPendingAmountPaise: 0,
      refundOwedPaise: 0
    },
    coupons: [] as Row[]
  };
  const items = [
    { id: 'item_1', productName: 'Sweets', quantity: 2, unitPrice: 30000, totalPrice: 60000, weightGrams: 500 },
    { id: 'item_2', productName: 'Candy', quantity: 1, unitPrice: 40000, totalPrice: 40000, weightGrams: null }
  ];
  const invoices: Row[] = [];
  const notes: Row[] = [];
  const history: Row[] = [];
  const returnRequests: Row[] = [];
  const outbox: Row[] = [];
  const cancelledInvoices: Row[] = [];
  const shipment: { status: string; awbNumber: string | null } = { status: 'PENDING', awbNumber: null };
  const files = new Map<string, Buffer>();
  /** Invoice numbers another order takes just before this one is written. */
  const takenNumbers = new Set<string>();
  let openTransactions = 0;

  const loadOrder = () => ({
    ...order,
    shipment,
    invoice: invoices[0]
      ? { ...invoices[0], creditNotes: notes.filter((note) => note.invoiceId === invoices[0]!.id) }
      : null,
    returnRequests: returnRequests.filter((row) => row.status === 'REFUNDED').map((row) => ({ ...row })),
    items: items.map((item, index) => ({
      ...item,
      variant: {
        hsnCode: products[index]!.hsnCode,
        gstRatePercent: products[index]!.gstRate,
        weight: 500,
        productId: products[index]!.id,
        product: {
          attributes: { gstRate: products[index]!.gstRate, hsnCode: products[index]!.hsnCode },
          categoryId: 'c1'
        }
      }
    }))
  });
  const insert = (rows: Row[], uniques: string[], data: Row) => {
    for (const column of uniques) {
      if (data[column] != null && rows.some((row) => row[column] === data[column])) {
        throw Object.assign(new Error(`unique ${column}`), { code: 'P2002' });
      }
    }
    // Stored as JSON, exactly like a JSONB column.
    const row = { id: randomUUID(), pdfUrl: null, ...structuredClone(data) };
    rows.push(row);
    return { ...row };
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  const client = {
    storeSettings: { findUnique: async () => ({ ...settings }) },
    order: { findUnique: async () => loadOrder() },
    payment: {
      findUnique: async () => ({ ...order.payment }),
      updateMany: async ({ data }: { data: { refundOwedPaise: { increment: number } } }) => {
        order.payment.refundOwedPaise += data.refundOwedPaise.increment;
        return { count: 1 };
      }
    },
    outboxMessage: { create: async ({ data }: { data: Row }) => insert(outbox, [], data) },
    user: { findUnique: async () => null },
    returnRequest: {
      findUnique: async ({ where }: { where: Row }) => returnRequests.find((row) => row.id === where.id) ?? null,
      findUniqueOrThrow: async ({ where }: { where: Row }) => returnRequests.find((row) => row.id === where.id)!,
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const open = returnRequests.filter((row) => row.id === where.id && row.status === where.status);
        open.forEach((row) => Object.assign(row, structuredClone(data), { updatedAt: new Date() }));
        return { count: open.length };
      },
      findFirst: async ({ where }: { where: Row }) =>
        returnRequests.find((row) => row.id === where.id && row.orderId === where.orderId) ?? null,
      findMany: async ({ where }: { where: Row }) =>
        returnRequests.filter((row) => row.orderId === where.orderId && row.status === where.status)
    },
    orderStatusHistory: {
      create: async ({ data }: { data: Row }) => insert(history, [], data),
      findMany: async ({ where }: { where: { note: { startsWith: string }; orderId?: string } }) =>
        history
          .filter((row) => (row.note as string).startsWith(where.note.startsWith))
          .filter((row) => !where.orderId || row.orderId === where.orderId)
          .map((row) => ({ ...row, order: { invoice: invoices.find((invoice) => invoice.orderId === row.orderId) ?? null } }))
    },
    invoice: {
      findUnique: async () => (invoices[0] ? { ...invoices[0] } : null),
      findMany: async () => invoices.map((row) => ({ invoiceNumber: row.invoiceNumber })),
      create: async ({ data }: { data: Row }) => insert(invoices, ['orderId', 'invoiceNumber'], data),
      update: async ({ data }: { data: Row }) => {
        if (takenNumbers.has(data.invoiceNumber as string)) {
          takenNumbers.clear();
          throw Object.assign(new Error('unique invoiceNumber'), { code: 'P2002' });
        }
        return Object.assign(invoices[0]!, structuredClone(data));
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        expect(where.documentSnapshot).toEqual({ equals: Prisma.DbNull });
        const open = invoices.filter((row) => row.id === where.id && row.documentSnapshot == null);
        open.forEach((row) => Object.assign(row, structuredClone(data)));
        return { count: open.length };
      }
    },
    cancelledInvoice: { create: async ({ data }: { data: Row }) => insert(cancelledInvoices, ['invoiceNumber'], data) },
    creditNote: {
      findUnique: async ({ where }: { where: Row }) => {
        const row = notes.find((note) => note.refundKey === where.refundKey);
        return row ? { ...row } : null;
      },
      findFirst: async ({ where }: { where: Row & { order?: Row } }) => {
        const number = where.creditNoteNumber;
        const row = notes.find((note) => note.orderId === where.orderId && note.creditNoteNumber === number);
        return row && (!where.order || where.order.userId === order.userId) ? { ...row } : null;
      },
      findMany: async ({ where, orderBy, take }: { where: Row & { issuedAt?: { lt: Date } }; orderBy?: Row; take?: number }) => {
        const number = where.creditNoteNumber as { startsWith: string } | undefined;
        if (number) {
          const rows = notes.filter((note) => (note.creditNoteNumber as string).startsWith(number.startsWith));
          const column = Object.keys(orderBy!)[0]!;
          const key = (note: Row) => (column === 'issuedAt' ? (note.issuedAt as Date).toISOString() : String(note[column]));
          rows.sort((a, b) => (key(a) < key(b) ? 1 : -1));
          await tick();
          return rows.slice(0, take).map((note) => ({ creditNoteNumber: note.creditNoteNumber }));
        }
        return notes
          .filter((note) => note.invoiceId === where.invoiceId)
          .filter((note) => !where.issuedAt || (note.issuedAt as Date) < where.issuedAt.lt)
          .map((note) => ({ ...note }));
      },
      create: async ({ data }: { data: Row }) => insert(notes, ['refundKey', 'creditNoteNumber'], data),
      createMany: async ({ data, skipDuplicates }: { data: Row[]; skipDuplicates: boolean }) => {
        expect(skipDuplicates).toBe(true);
        const before = notes.length;
        for (const row of data) {
          if (!notes.some((note) => ['id', 'refundKey', 'creditNoteNumber'].some((key) => row[key] && note[key] === row[key]))) {
            insert(notes, [], row);
          }
        }
        return { count: notes.length - before };
      },
      update: async ({ where, data }: { where: Row; data: Row }) =>
        Object.assign(notes.find((note) => note.id === where.id)!, structuredClone(data))
    }
  };
  let queue: Promise<unknown> = Promise.resolve();
  const prisma = {
    ...client,
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      // SELECT ... FOR UPDATE on the invoice: the second transaction waits for the first.
      let release: () => void = () => undefined;
      const lock = () => {
        const previous = queue;
        queue = new Promise<void>((resolve) => (release = resolve));
        return previous;
      };
      openTransactions += 1;
      try {
        return await fn({ ...client, $queryRaw: lock });
      } finally {
        openTransactions -= 1;
        release();
      }
    }
  };
  const storage = {
    openTransactionsAtUpload: [] as number[],
    uploadInvoicePdf: vi.fn(async (input: { orderId: string; invoiceNumber: string; content: Buffer }) => {
      storage.openTransactionsAtUpload.push(openTransactions);
      const storageReference = `store/invoices/${input.orderId}/${input.invoiceNumber}.pdf`;
      files.set(storageReference, input.content);
      return { storageReference, providerPayload: {} };
    }),
    readInvoicePdf: vi.fn(async (reference: string) => {
      const file = files.get(reference);
      if (!file) throw new AppError('NOT_FOUND', 'Invoice file not found', 404);
      return file;
    })
  };
  return { prisma: prisma as never, settings, products, order, items, invoices, notes, history, returnRequests, outbox, cancelledInvoices, shipment, takenNumbers, files, storage };
}

const documentOf = (note: Row | undefined) => note!.documentSnapshot as CreditNoteDocument;
const snapshotOf = (invoice: Row | undefined) => invoice!.documentSnapshot as InvoiceDocumentSnapshot;

describe('issued invoices and credit notes', () => {
  let store: ReturnType<typeof buildStore>;

  beforeEach(() => {
    store = buildStore();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const refund = (id: string, refundAmountPaise: number, extra: Row = {}) =>
    generateCreditNoteForOrder(
      store.prisma,
      { orderId: 'order_1', reason: `Refund processed (${refundAmountPaise} paise)`, refundAmountPaise, providerRefundId: id, ...extra },
      store.storage
    );
  const issueInvoice = () => generateInvoiceForOrder(store.prisma, 'order_1', store.storage);

  it('re-renders an issued invoice exactly as issued after rates, HSN, seller and GST mode changed', async () => {
    const render = vi.spyOn(renderer, 'renderInvoicePdfBuffer');
    await issueInvoice();
    const issued = structuredClone(snapshotOf(store.invoices[0]).document);
    store.invoices[0]!.issuedAt = new Date('2026-03-31T10:00:00.000Z');

    Object.assign(store.products[0]!, { gstRate: 18, hsnCode: '9999' });
    Object.assign(store.settings, { gstin: '29ZZZZZ9999Z1Z1', sellerState: 'Karnataka', pickupPincode: '560001', gstBillingEnabled: false });
    store.files.clear();
    await regenerateInvoicePdfForOrder(store.prisma, 'order_1', store.storage);

    expect(issued.lineItems[0]).toMatchObject({ taxRatePercent: 5, hsnCode: '2106', igstPaise: 2857 });
    expect(render).toHaveBeenLastCalledWith({ ...issued, logo: null });
    expect(store.files.size).toBe(1);
  });

  it('prints the stored issue date and a reissue notice on an invoice that predates snapshots', async () => {
    const issuedAt = new Date('2026-04-02T09:00:00.000Z');
    store.invoices.push({ id: 'inv_1', orderId: 'order_1', invoiceNumber: 'INV-2026-00007', pdfUrl: 'x.pdf', issuedAt });

    await regenerateInvoicePdfForOrder(store.prisma, 'order_1', store.storage);
    const first = structuredClone(snapshotOf(store.invoices[0]));
    expect(first.document).toMatchObject({
      invoiceNumber: 'INV-2026-00007',
      issuedAtIso: issuedAt.toISOString(),
      notice: REISSUED_DOCUMENT_NOTICE
    });
    expect(first.reconstructedAt).toBeDefined();

    // Rebuilt once only: the next copy cannot drift with the catalogue.
    store.products[0]!.gstRate = 18;
    await regenerateInvoicePdfForOrder(store.prisma, 'order_1', store.storage);
    expect(snapshotOf(store.invoices[0])).toEqual(first);
  });

  it('does not invoice an order that was cancelled before the invoice job ran', async () => {
    store.order.status = 'CANCELLED';
    await issueInvoice();
    expect(store.invoices).toHaveLength(0);
  });

  it("prints the merchant's own delivery charge, untaxed, on an order placed without delivery", async () => {
    Object.assign(store.order, { deliveryEnabled: false, status: 'CONFIRMED' });
    await issueInvoice();
    const invoice = snapshotOf(store.invoices[0]).document;
    expect(invoice).toMatchObject({ subtotalPaise: 100000, shippingPaise: 5000, totalPaise: 105000 });
    // The tax is the tax on the goods alone.
    expect(invoice.lineItems.reduce((sum, line) => sum + line.lineTotalPaise, 0)).toBe(100000);

    // A full refund credits the charge back too.
    await refund('rfnd_full', 105000);
    expect(documentOf(store.notes[0])).toMatchObject({ shippingPaise: 5000, refundAmountPaise: 105000, otherPaise: 0 });
  });

  it('prints no delivery row when nothing was charged on an order placed without delivery', async () => {
    Object.assign(store.order, { deliveryEnabled: false, status: 'CONFIRMED', shippingCharge: 0, total: 100000 });
    await issueInvoice();
    expect(snapshotOf(store.invoices[0]).document.shippingPaise).toBeNull();
  });

  it('taxes only the lines a product coupon discounted', async () => {
    Object.assign(store.order, { discountAmount: 10000, total: 95000, coupons: [{ applicableTo: { productIds: ['p1'] } }] });
    await issueInvoice();
    expect(snapshotOf(store.invoices[0]).document.lineItems.map((line) => line.lineTotalPaise)).toEqual([50000, 40000]);
  });

  it('issues one numbered credit note per refund that together reverse the invoice to the paisa', async () => {
    await issueInvoice();
    store.products[0]!.gstRate = 18; // must not reach the notes

    await refund('rfnd_A', 33333);
    await refund('rfnd_B', 33333);
    await refund('rfnd_C', 105000 - 66666);

    const year = new Date().getFullYear();
    expect(store.notes.map((note) => note.creditNoteNumber)).toEqual([1, 2, 3].map((n) => `CRN-${year}-0000${n}`));
    const invoice = snapshotOf(store.invoices[0]).document;
    const documents = store.notes.map(documentOf);
    for (const [index, line] of invoice.lineItems.entries()) {
      const credited = documents.flatMap((note) => note.lines.filter((entry) => entry.invoiceLineIndex === index));
      expect(credited.every((entry) => entry.taxRatePercent === line.taxRatePercent)).toBe(true);
      expect(credited.reduce((sum, entry) => sum + entry.creditedPaise, 0)).toBe(line.lineTotalPaise);
      expect(credited.reduce((sum, entry) => sum + entry.igstPaise, 0)).toBe(line.igstPaise);
    }
    expect(documents.reduce((sum, note) => sum + note.shippingPaise, 0)).toBe(invoice.shippingPaise);
    for (const note of documents) {
      expect(note).toMatchObject({
        originalInvoiceNumber: invoice.invoiceNumber,
        originalInvoiceIssuedAtIso: invoice.issuedAtIso,
        placeOfSupply: 'Karnataka (29)',
        gstBilling: true,
        otherPaise: 0
      });
      const lines = note.lines.reduce((sum, entry) => sum + entry.creditedPaise, 0);
      expect(lines + note.shippingPaise).toBe(note.refundAmountPaise);
    }
  });

  it.each([
    ['another state than the pincode', { state: 'Karnataka', pincode: '500081' }, 'Telangana (36)', false],
    ['no state at all', { state: 'India', pincode: '560001' }, 'Karnataka (29)', true],
    ['a state and pincode nobody knows', { state: 'Somewhere', pincode: '000000' }, 'Somewhere', true]
  ])('names the state the tax was computed for as place of supply, also on the credit note, when the customer typed %s (M8-1)', async (_name, typed, placeOfSupply, isInterState) => {
    Object.assign(store.order.shippingAddress, typed);
    await issueInvoice();
    await refund('rfnd_A', 105000);

    const invoice = snapshotOf(store.invoices[0]).document;
    expect(invoice).toMatchObject({ placeOfSupply, isInterState, buyer: typed });
    expect(isInterState ? invoice.cgstPaise : invoice.igstPaise).toBe(0);
    expect(documentOf(store.notes[0])).toMatchObject({ placeOfSupply, isInterState, buyer: typed });
  });

  it('leaves an invoice issued without a stored place of supply as it was (M8-1)', async () => {
    Object.assign(store.order.shippingAddress, { state: 'Karnataka', pincode: '500081' });
    await issueInvoice();
    delete snapshotOf(store.invoices[0]).document.placeOfSupply;
    const issued = structuredClone(snapshotOf(store.invoices[0]));
    await regenerateInvoicePdfForOrder(store.prisma, 'order_1', store.storage);
    await issueInvoice();
    expect(snapshotOf(store.invoices[0])).toEqual(issued);
    expect(store.cancelledInvoices).toEqual([]);
  });

  it('numbers the invoice and the credit note by the Indian year', async () => {
    // 1 January 2027, 01:00 in India; still 2026 in UTC.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-31T19:30:00.000Z') });
    try {
      await issueInvoice();
      await refund('rfnd_1', 10000);
      expect(store.invoices[0]!.invoiceNumber).toBe('INV-2027-00001');
      expect(store.notes[0]!.creditNoteNumber).toBe('CRN-2027-00001');
    } finally {
      vi.useRealTimers();
    }
  });

  it('goes on past credit note 100,000 of a year (MTH2-7)', async () => {
    await issueInvoice();
    const year = new Date().getFullYear();
    for (let sequence = 99950; sequence <= 100010; sequence += 1) {
      store.notes.push({
        id: `note_${sequence}`,
        invoiceId: 'other_invoice',
        orderId: 'other_order',
        creditNoteNumber: `CRN-${year}-${sequence}`,
        issuedAt: new Date(Date.now() - (200000 - sequence))
      });
    }

    await refund('rfnd_A', 10000);
    expect(store.notes.at(-1)!.creditNoteNumber).toBe(`CRN-${year}-100011`);
  });

  it('never issues a second note for a redelivered or concurrent refund', async () => {
    await issueInvoice();
    await Promise.all([refund('rfnd_A', 20000), refund('rfnd_A', 20000), refund('rfnd_B', 20000)]);
    await refund('rfnd_A', 20000);

    expect(store.notes.map((note) => note.refundKey).sort()).toEqual(['rfnd_A', 'rfnd_B']);
    expect(new Set(store.notes.map((note) => note.creditNoteNumber)).size).toBe(2);
    expect(store.history).toHaveLength(2);
  });

  it('stores the PDF outside the transaction and finishes it on retry under the same number', async () => {
    await issueInvoice();
    store.storage.openTransactionsAtUpload.length = 0;
    store.storage.uploadInvoicePdf.mockRejectedValueOnce(new Error('disk full'));

    await expect(refund('rfnd_A', 20000)).rejects.toThrow('disk full');
    await refund('rfnd_A', 20000);

    expect(store.notes).toHaveLength(1);
    expect(store.files.has(store.notes[0]!.pdfUrl as string)).toBe(true);
    expect(store.storage.openTransactionsAtUpload).toEqual([0]);
  });

  it('credits the returned goods, at their own rate, when the refund pays for a return', async () => {
    await issueInvoice();
    store.returnRequests.push({ id: 'ret_1', orderId: 'order_1', items: [{ orderItemId: 'item_2', quantity: 1 }] });

    await refund('rfnd_A', 40000, { returnRequestId: 'ret_1' });

    expect(documentOf(store.notes[0])).toMatchObject({ reason: 'Goods returned', shippingPaise: 0 });
    expect(documentOf(store.notes[0]).lines).toEqual([
      expect.objectContaining({ name: 'Candy', taxRatePercent: 18, creditedPaise: 40000, igstPaise: 6102 })
    ]);
  });

  it('credits the lines of every return when one refund pays for several (JREF-5)', async () => {
    await issueInvoice();
    store.returnRequests.push(
      { id: 'ret_1', orderId: 'order_1', status: 'REFUNDED', items: [{ orderItemId: 'item_1', quantity: 1, refundPaise: 30000 }] },
      { id: 'ret_2', orderId: 'order_1', status: 'REFUNDED', items: [{ orderItemId: 'item_2', quantity: 1, refundPaise: 40000 }] },
      // Still open, so nothing was refunded for it.
      { id: 'ret_3', orderId: 'order_1', status: 'REQUESTED', items: [{ orderItemId: 'item_1', quantity: 1, refundPaise: 30000 }] }
    );

    await refund('rfnd_A', 70000);

    expect(store.notes[0]).toMatchObject({ amountPaise: 70000, reason: 'Goods returned' });
    const document = documentOf(store.notes[0]);
    expect(document).toMatchObject({ reason: 'Goods returned', shippingPaise: 0, otherPaise: 0 });
    expect(document.lines.map((line) => [line.name, line.creditedPaise])).toEqual([['Sweets', 30000], ['Candy', 40000]]);
  });

  it('credits only what earlier notes left open when one refund pays the last returns (JREF-5)', async () => {
    await issueInvoice();
    store.returnRequests.push({ id: 'ret_1', orderId: 'order_1', status: 'REFUNDED', items: [{ orderItemId: 'item_1', quantity: 1, refundPaise: 30000 }] });
    await refund('rfnd_A', 30000, { returnRequestId: 'ret_1' });
    store.returnRequests.push(
      { id: 'ret_2', orderId: 'order_1', status: 'REFUNDED', items: [{ orderItemId: 'item_1', quantity: 1, refundPaise: 30000 }] },
      { id: 'ret_3', orderId: 'order_1', status: 'REFUNDED', items: [{ orderItemId: 'item_2', quantity: 1, refundPaise: 40000 }] }
    );
    await refund('rfnd_B', 70000);
    expect(documentOf(store.notes[1]).lines.map((line) => [line.name, line.creditedPaise])).toEqual([['Sweets', 30000], ['Candy', 40000]]);
  });

  it('still spreads a refund that is not exactly what the returns were priced at', async () => {
    await issueInvoice();
    store.returnRequests.push({ id: 'ret_1', orderId: 'order_1', status: 'REFUNDED', items: [{ orderItemId: 'item_2', quantity: 1, refundPaise: 40000 }] });
    await refund('rfnd_A', 10500);
    expect(store.notes[0]).toMatchObject({ reason: 'Refund processed' });
    expect(documentOf(store.notes[0])).toMatchObject({ shippingPaise: 500 });
  });

  /** The admin settles a return; the refund it queued is then paid and credited. */
  const settleReturn = async (items: Row[]) => {
    const id = randomUUID();
    store.returnRequests.push({ id, orderId: 'order_1', status: 'PICKED_UP', items });
    const service = new OrdersService({
      prisma: store.prisma,
      queues: { notifications: { add: vi.fn() } },
      log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
      redis: null
    } as unknown as FastifyInstance);
    vi.spyOn(service as unknown as Record<string, () => unknown>, 'resolveReturnRestockQuantities').mockResolvedValue(new Map());
    await service.adminUpdateReturnRequest('admin_1', id, { status: 'REFUNDED' });
    const { reason, refundAmountPaise } = store.outbox.at(-1)!.payload as { reason: string; refundAmountPaise: number };
    // The refund went through.
    store.order.payment.refundOwedPaise -= refundAmountPaise;
    store.order.payment.refundedAmountPaise += refundAmountPaise;
    await refund(`rfnd_${id}`, refundAmountPaise, { returnRequestId: readReturnRequestIdFromRefundNotes({ reason }) });
    const lines = documentOf(store.notes.at(-1)).lines.map((line) => [line.name, line.creditedPaise]);
    return { refundAmountPaise, lines };
  };
  const couponOnSweets = { discountAmount: 10000, total: 95000, coupons: [{ applicableTo: { productIds: ['p1'] } }] };

  it.each([true, false])('refunds a return at its invoiced price and credits only that line (invoice issued first: %s)', async (invoiced) => {
    Object.assign(store.order, couponOnSweets);
    if (invoiced) await issueInvoice();

    expect(await settleReturn([{ orderItemId: 'item_1', quantity: 2 }])).toEqual({
      refundAmountPaise: 50000,
      lines: [['Sweets', 50000]]
    });
    expect(await settleReturn([{ orderItemId: 'item_2', quantity: 1 }])).toEqual({
      refundAmountPaise: 40000,
      lines: [['Candy', 40000]]
    });
  });

  it('follows the invoice when the coupon was edited after the sale', async () => {
    Object.assign(store.order, couponOnSweets);
    await issueInvoice();
    store.order.coupons = [{ applicableTo: { productIds: ['p2'] } }];
    expect(await settleReturn([{ orderItemId: 'item_1', quantity: 2 }])).toMatchObject({ refundAmountPaise: 50000 });
  });

  it('several partial returns of one line add up to its invoiced price to the paisa', async () => {
    Object.assign(store.items[0]!, { quantity: 7 });
    Object.assign(store.order, couponOnSweets);
    await issueInvoice();

    const parts: number[] = [];
    for (const quantity of [2, 1, 3, 1]) {
      const part = await settleReturn([{ orderItemId: 'item_1', quantity }]);
      expect(part.lines).toEqual([['Sweets', part.refundAmountPaise]]);
      parts.push(part.refundAmountPaise);
    }
    expect(parts).toEqual([14286, 7143, 21428, 7143]);
    expect(parts.reduce((total, part) => total + part, 0)).toBe(50000);
  });

  describe('an order whose items change after its invoice was issued', () => {
    const invoiceNo = (sequence: number) => `INV-${new Date().getFullYear()}-0000${sequence}`;
    const editFirstLineTo = (quantity: number) => {
      Object.assign(store.items[0]!, { quantity, totalPrice: quantity * 30000 });
      const subtotal = quantity * 30000 + 40000;
      Object.assign(store.order, { subtotal, total: subtotal + 5000 });
    };
    const runJob = () => generateInvoiceForOrder(store.prisma, 'order_1', store.storage, { orderEdited: true });

    beforeEach(async () => {
      Object.assign(store.order, { status: 'CONFIRMED', paymentMode: 'COD' });
      await issueInvoice();
    });

    it('gets a new invoice under the next number before dispatch, and keeps the cancelled one', async () => {
      const issued = structuredClone(store.invoices[0]!);
      editFirstLineTo(1);
      store.takenNumbers.add(invoiceNo(2)); // the first attempt loses the number race

      expect(await runJob()).toBe('CURRENT');
      expect(await runJob()).toBe('CURRENT'); // redelivered

      expect(store.invoices).toHaveLength(1);
      expect(store.invoices[0]).toMatchObject({ id: issued.id, invoiceNumber: invoiceNo(2) });
      expect(snapshotOf(store.invoices[0]).document).toMatchObject({
        invoiceNumber: invoiceNo(2),
        subtotalPaise: 70000,
        totalPaise: 75000,
        lineItems: [expect.objectContaining({ quantity: 1, lineTotalPaise: 30000 }), expect.objectContaining({ quantity: 1 })]
      });
      expect(store.files.has(store.invoices[0]!.pdfUrl as string)).toBe(true);
      expect(store.cancelledInvoices).toEqual([
        expect.objectContaining({
          orderId: 'order_1',
          invoiceNumber: issued.invoiceNumber,
          replacedByInvoiceNumber: invoiceNo(2),
          pdfUrl: issued.pdfUrl,
          issuedAt: issued.issuedAt,
          documentSnapshot: issued.documentSnapshot
        })
      ]);
      expect(store.files.has(issued.pdfUrl as string)).toBe(true);
      expect(store.history.map((row) => row.note)).toEqual([
        `Invoice ${invoiceNo(1)} cancelled before dispatch because the order was changed. Replaced by invoice ${invoiceNo(2)}`
      ]);
    });

    it('stores the new PDF on retry without taking another number', async () => {
      editFirstLineTo(3);
      store.storage.uploadInvoicePdf.mockRejectedValueOnce(new Error('disk full'));
      await expect(runJob()).rejects.toThrow('disk full');
      expect(store.invoices[0]).toMatchObject({ invoiceNumber: invoiceNo(2), pdfUrl: '' });

      await issueInvoice(); // a download or the job's retry
      expect(store.invoices[0]!.invoiceNumber).toBe(invoiceNo(2));
      expect(store.files.has(store.invoices[0]!.pdfUrl as string)).toBe(true);
    });

    it.each([
      ['shipped', () => Object.assign(store.order, { status: 'SHIPPED' })],
      ['booked with a courier', () => Object.assign(store.shipment, { status: 'BOOKED', awbNumber: 'AWB1' })],
      ['credited', () => store.notes.push({ id: 'n1', invoiceId: store.invoices[0]!.id })]
    ])('never touches the invoice once the order was %s', async (_state, reach) => {
      const issued = structuredClone(store.invoices[0]!);
      editFirstLineTo(1);
      reach();
      expect(await runJob()).toBe('OUT_OF_DATE');
      expect(store.invoices).toEqual([issued]);
      expect(store.cancelledInvoices).toHaveLength(0);
    });

    it.each([
      ['has just been booked', 0, 'CURRENT'],
      ['may be gone, the edit being 11 minutes old', 11, 'OUT_OF_DATE']
    ])('follows an edit when the parcel %s (S5-1)', async (_state, minutesAgo, outcome) => {
      editFirstLineTo(3);
      store.order.status = 'SHIPPED';
      Object.assign(store.shipment, { status: 'BOOKED', awbNumber: 'AWB1' });
      const editedAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      expect(await generateInvoiceForOrder(store.prisma, 'order_1', store.storage, { orderEdited: true, editedAt })).toBe(outcome);
      expect(snapshotOf(store.invoices[0]).document.totalPaise === store.order.total).toBe(outcome === 'CURRENT');
    });

    it('passes the time of the edit on from the job (S5-1)', async () => {
      const { process, alert } = startWorker();
      editFirstLineTo(3);
      store.order.status = 'SHIPPED';
      const data = { orderId: 'order_1', orderEdited: true, editedAt: new Date().toISOString() };
      await process({ id: 'j1', name: 'generate-invoice', data });
      expect(store.invoices[0]!.invoiceNumber).toBe(invoiceNo(2));
      expect(alert).not.toHaveBeenCalled();
    });

    it('runs from the generate-invoice job, which alerts when the edited order has already left', async () => {
      const { process, alert } = startWorker();
      const job = { id: 'j1', name: 'generate-invoice', data: { orderId: 'order_1', orderEdited: true } };
      editFirstLineTo(1);
      await process(job);
      expect(store.invoices[0]!.invoiceNumber).toBe(invoiceNo(2));
      expect(alert).not.toHaveBeenCalled();

      editFirstLineTo(2);
      store.order.status = 'SHIPPED';
      await process(job);
      expect(store.invoices[0]!.invoiceNumber).toBe(invoiceNo(2));
      expect(alert).toHaveBeenCalledWith(expect.objectContaining({ template: 'InvoiceOutOfDate', recipient: 'order_1' }));
    });

    it('leaves the invoice alone when only the catalogue or the seller changed', async () => {
      const issued = structuredClone(store.invoices[0]!);
      Object.assign(store.products[0]!, { gstRate: 18, hsnCode: '9999' });
      store.settings.gstin = '29ZZZZZ9999Z1Z1';
      expect(await runJob()).toBe('CURRENT');
      expect(store.invoices).toEqual([issued]);
    });

    it('replaces an invoice from before snapshots only when the job says the order was edited', async () => {
      store.invoices[0]!.documentSnapshot = null;
      await issueInvoice();
      expect(store.invoices[0]!.invoiceNumber).toBe(invoiceNo(1));
      editFirstLineTo(1);
      await runJob();
      expect(store.invoices[0]!.invoiceNumber).toBe(invoiceNo(2));
      expect(store.cancelledInvoices).toHaveLength(1);
    });
  });

  it('gives a store that does not bill GST a plain note without tax', async () => {
    store.settings.gstBillingEnabled = false;
    await issueInvoice();
    store.settings.gstBillingEnabled = true; // the note follows the invoice, not today's setting
    await refund('rfnd_A', 105000);

    const note = documentOf(store.notes[0]);
    expect(note.gstBilling).toBe(false);
    expect(note.lines.every((line) => line.cgstPaise + line.sgstPaise + line.igstPaise === 0)).toBe(true);
  });

  it('issues the missing invoice first when an order is refunded before it was invoiced', async () => {
    await refund('rfnd_A', 20000);
    expect(store.invoices).toHaveLength(1);
    expect(store.notes[0]).toMatchObject({ invoiceId: store.invoices[0]!.id });
  });

  it('lets only the owner read a note, and renders it again when the file is gone', async () => {
    await issueInvoice();
    await refund('rfnd_A', 20000);
    const key = { orderId: 'order_1', creditNoteNumber: store.notes[0]!.creditNoteNumber as string };
    store.files.clear();

    expect(await readCreditNotePdf(store.prisma, store.storage, { ...key, userId: 'someone_else' })).toBeNull();
    const pdf = await readCreditNotePdf(store.prisma, store.storage, { ...key, userId: 'user_1' });
    expect(pdf?.subarray(0, 5).toString()).toBe('%PDF-');
    expect(store.notes).toHaveLength(1);
  });

  it('reissues a note from before snapshots under its own number and date', async () => {
    await issueInvoice();
    const issuedAt = new Date('2026-05-05T00:00:00.000Z');
    store.notes.push({
      id: 'note_1', invoiceId: store.invoices[0]!.id, orderId: 'order_1', creditNoteNumber: 'CN-2026-00042',
      amountPaise: 20000, reason: 'Refund processed', pdfUrl: 'store/invoices/order_1/CN-2026-00042.pdf',
      issuedAt, refundKey: 'rfnd_old', documentSnapshot: null
    });

    await readCreditNotePdf(store.prisma, store.storage, { orderId: 'order_1', creditNoteNumber: 'CN-2026-00042' });

    expect(documentOf(store.notes[0])).toMatchObject({
      creditNoteNumber: 'CN-2026-00042',
      issuedAtIso: issuedAt.toISOString(),
      refundAmountPaise: 20000,
      notice: REISSUED_DOCUMENT_NOTICE
    });
  });

  const startWorker = () => {
    let process: ((job: Row) => Promise<void>) | undefined;
    function FakeWorker(_name: string, processor: (job: Row) => Promise<void>) {
      process = processor;
      return { on: vi.fn() };
    }
    const queue = { add: vi.fn() } as never;
    const alert = vi.fn();
    createOrderProcessingWorker({} as never, queue, queue, store.storage, queue, queue, {
      Worker: FakeWorker as never,
      prisma: store.prisma,
      sendTechnicalFailureAlert: alert
    } as never);
    return { process: process!, alert };
  };

  /** What the previous release's worker writes when it issues a note after the migration ran. */
  const issuedByPreviousRelease = (providerRefundId: string) => {
    const issuedAt = new Date('2026-12-20T10:00:00.000Z');
    const details = {
      creditNoteNumber: 'CN-2026-00001',
      originalInvoiceNumber: store.invoices[0]!.invoiceNumber,
      reason: 'Refund processed (20000 paise)',
      providerRefundId
    };
    store.history.push({ id: 'hist_1', orderId: 'order_1', note: `CREDIT_NOTE|${JSON.stringify(details)}`, createdAt: issuedAt });
    return issuedAt;
  };

  it('copies notes the previous release issued between the migration and its stop, once', async () => {
    await issueInvoice();
    const issuedAt = issuedByPreviousRelease('rfnd_A');
    store.history.push({ id: 'hist_2', orderId: 'order_1', note: 'CREDIT_NOTE|{"creditNoteNumber":"CN-2026-00001-2"}', createdAt: issuedAt });

    expect(await adoptLegacyCreditNotes(store.prisma)).toBe(1);
    expect(await adoptLegacyCreditNotes(store.prisma)).toBe(0);

    expect(store.notes).toEqual([
      expect.objectContaining({
        id: 'hist_1',
        invoiceId: store.invoices[0]!.id,
        orderId: 'order_1',
        creditNoteNumber: 'CN-2026-00001',
        amountPaise: 20000,
        pdfUrl: 'store/invoices/order_1/CN-2026-00001.pdf',
        refundKey: 'rfnd_A',
        issuedAt
      })
    ]);
  });

  it('does not issue a second note when the previous release already issued it, and counts it as credited', async () => {
    await issueInvoice();
    issuedByPreviousRelease('rfnd_A');

    await refund('rfnd_A', 20000); // the same job, redelivered to the new worker
    expect(store.notes.map((note) => note.creditNoteNumber)).toEqual(['CN-2026-00001']);

    await refund('rfnd_B', 85000);
    expect(documentOf(store.notes[1]).otherPaise).toBe(0);
    await refund('rfnd_C', 100);
    expect(documentOf(store.notes[2]).otherPaise).toBe(100);
  });

  it.each([
    ['the refund id of a cash refund recorded by hand', { providerRefundId: 'manual-0b9f2f0e' }, 'manual-0b9f2f0e'],
    ['the refund id of a gateway refund', { providerRefundId: 'rfnd_A' }, 'rfnd_A'],
    ['the job id when the refund has no id', {}, 'generate-credit-note-order_1-20000-20000']
  ])('runs from the generate-credit-note job, one note keyed by %s', async (_name, refundId, refundKey) => {
    await issueInvoice();
    const { process } = startWorker();
    const job = {
      id: 'generate-credit-note-order_1-20000-20000',
      name: 'generate-credit-note',
      data: { orderId: 'order_1', reason: 'Refund processed (20000 paise)', refundAmountPaise: 20000, ...refundId }
    };

    await process(job);
    await process(job);

    expect(store.notes).toHaveLength(1);
    expect(store.notes[0]).toMatchObject({ refundKey, amountPaise: 20000, reason: 'Refund processed' });
  });
});
