import { Document, Image, Page, StyleSheet, Text, View, renderToBuffer } from '@react-pdf/renderer';
import { createElement } from 'react';
import { resolveLineQuantityDisplay } from '@common/units/line-quantity';

export type InvoiceLineItem = {
  name: string;
  hsnCode: string;
  quantity: number;
  /** Per-unit net weight in grams; null for goods sold by count. Presentation only. */
  weightGrams?: number | null;
  unitPricePaise: number;
  lineTotalPaise: number;
  taxRatePercent: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
};

export type InvoicePdfPayload = {
  invoiceNumber: string;
  orderNumber: string;
  issuedAtIso: string;
  seller: {
    legalName: string;
    addressLine: string;
    state: string;
    gstin: string;
    fssai: string;
  };
  buyer: {
    fullName: string;
    addressLine: string;
    state: string;
    pincode: string;
  };
  /**
   * State name and GST state code the tax was computed for; the address keeps what the
   * customer typed. Missing on invoices issued before it was stored.
   */
  placeOfSupply?: string;
  lineItems: InvoiceLineItem[];
  subtotalPaise: number;
  /** null = the order has no delivery layer, so the delivery row is left out. */
  shippingPaise: number | null;
  discountPaise: number;
  totalPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  amountInWords: string;
  /** Customer-facing store/brand name shown in the header (falls back to seller legal name). */
  storeDisplayName?: string;
  /** Pre-fetched store logo bytes (PNG/JPG only). Optional — header renders text-only without it. */
  logo?: { data: Buffer; format: 'png' | 'jpg' } | null;
  /**
   * GST billing mode. true → "TAX INVOICE": per-row GST rate, ex-GST unit price,
   * taxable value, and the tax columns for the supply type; totals stack as
   * Taxable + CGST/SGST (or IGST) + untaxed Delivery = Grand Total (which always
   * equals the order total the customer actually paid — tax is carved out of the
   * GST-inclusive prices, never added on top). false → plain "INVOICE": no tax
   * columns. Defaults to true for backward compatibility with callers predating
   * the toggle.
   */
  gstBilling?: boolean;
  /**
   * Supply classification: true → IGST column, false → CGST+SGST columns.
   * When omitted, inferred from whether any IGST amount is present (legacy callers).
   */
  isInterState?: boolean;
  /** Printed under the totals, e.g. on a reissued copy. */
  notice?: string;
};

export type CreditNoteLine = {
  /** Position of the credited line on the original invoice. */
  invoiceLineIndex: number;
  name: string;
  hsnCode: string;
  taxRatePercent: number;
  /** Amount credited on this line, tax included. */
  creditedPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
};

export type CreditNotePdfPayload = {
  creditNoteNumber: string;
  originalInvoiceNumber: string;
  originalInvoiceIssuedAtIso: string;
  orderNumber: string;
  issuedAtIso: string;
  reason: string;
  refundAmountPaise: number;
  amountInWords: string;
  seller: InvoicePdfPayload['seller'];
  buyer: InvoicePdfPayload['buyer'];
  /** State name and GST state code. */
  placeOfSupply: string;
  /** Follows the original invoice: false prints a plain note without tax columns. */
  gstBilling: boolean;
  isInterState: boolean;
  lines: CreditNoteLine[];
  /** Untaxed delivery charge credited. */
  shippingPaise: number;
  /** Refunded beyond the value of the invoice. */
  otherPaise: number;
  notice?: string;
  /** Customer-facing store/brand name shown in the header (falls back to seller legal name). */
  storeDisplayName?: string;
  /** Pre-fetched store logo bytes (PNG/JPG only). Optional — header renders text-only without it. */
  logo?: { data: Buffer; format: 'png' | 'jpg' } | null;
};

// Neutral, print-friendly palette (invoice must read cleanly in B/W print too).
const INK = '#111827';
const MUTED = '#6B7280';
const FAINT = '#9CA3AF';
const HAIRLINE = '#E5E7EB';
const HEADBG = '#F3F4F6';

const styles = StyleSheet.create({
  page: {
    paddingTop: 40,
    paddingBottom: 48,
    paddingHorizontal: 44,
    fontSize: 9.5,
    fontFamily: 'Helvetica',
    color: INK
  },

  // ── Header ──────────────────────────────────────────────────────────────
  headerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  // Brand block: logo pinned at the FAR LEFT, identity text stacked beside it.
  brandRow: { flexDirection: 'row', alignItems: 'flex-start' },
  logo: { width: 54, height: 54, objectFit: 'contain', marginRight: 12 },
  brandText: { flexGrow: 1, flexShrink: 1 },
  storeName: { fontSize: 17, fontFamily: 'Helvetica-Bold', marginBottom: 2 },
  sellerMeta: { fontSize: 8.5, color: MUTED, lineHeight: 1.5 },
  docTitle: { fontSize: 11, fontFamily: 'Helvetica-Bold', letterSpacing: 2, color: MUTED, textAlign: 'right', marginBottom: 6 },
  metaLine: { flexDirection: 'row', justifyContent: 'flex-end', marginBottom: 2 },
  metaLabel: { fontSize: 8.5, color: MUTED, marginRight: 6 },
  metaValue: { fontSize: 9, fontFamily: 'Helvetica-Bold' },
  headerRule: { borderBottomWidth: 1.5, borderBottomColor: INK, marginTop: 14, marginBottom: 16 },

  // ── Parties ─────────────────────────────────────────────────────────────
  partiesRow: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 18 },
  partyCol: { width: '48%' },
  partyLabel: { fontSize: 7.5, color: FAINT, letterSpacing: 1.2, marginBottom: 4, textTransform: 'uppercase' },
  partyName: { fontSize: 10.5, fontFamily: 'Helvetica-Bold', marginBottom: 2 },
  partyDetail: { fontSize: 9, color: MUTED, lineHeight: 1.5 },

  // ── Items table ─────────────────────────────────────────────────────────
  tableHeader: {
    flexDirection: 'row',
    backgroundColor: HEADBG,
    borderRadius: 3,
    paddingVertical: 6,
    paddingHorizontal: 6,
    marginBottom: 2
  },
  th: { fontSize: 7.5, fontFamily: 'Helvetica-Bold', color: MUTED, letterSpacing: 0.5, textTransform: 'uppercase', paddingLeft: 5 },
  tableRow: {
    flexDirection: 'row',
    paddingVertical: 6,
    paddingHorizontal: 6,
    borderBottomWidth: 0.75,
    borderBottomColor: HAIRLINE
  },
  td: { fontSize: 9, paddingLeft: 5 },
  tdMuted: { fontSize: 8.5, color: MUTED, paddingLeft: 5 },
  right: { textAlign: 'right' },

  // Plain (non-GST) layout.
  colName: { width: '34%' },
  colHsn: { width: '12%' },
  colQty: { width: '15%', textAlign: 'right' },
  colRate: { width: '21%', textAlign: 'right' },
  colTotal: { width: '18%', textAlign: 'right' },
  // GST layout, intra-state (CGST + SGST columns).
  giName: { width: '20%' },
  giHsn: { width: '8%' },
  giRate: { width: '6%', textAlign: 'right' },
  giQty: { width: '12%', textAlign: 'right' },
  giUnit: { width: '15%', textAlign: 'right' },
  giTaxable: { width: '11.5%', textAlign: 'right' },
  giCgst: { width: '9%', textAlign: 'right' },
  giSgst: { width: '9%', textAlign: 'right' },
  giTotal: { width: '9.5%', textAlign: 'right' },
  // GST layout, inter-state (single IGST column).
  geName: { width: '23%' },
  geHsn: { width: '9%' },
  geRate: { width: '6%', textAlign: 'right' },
  geQty: { width: '13%', textAlign: 'right' },
  geUnit: { width: '16%', textAlign: 'right' },
  geTaxable: { width: '12%', textAlign: 'right' },
  geIgst: { width: '11%', textAlign: 'right' },
  geTotal: { width: '10%', textAlign: 'right' },

  // Credit note, GST layout. Plain notes reuse colName/colHsn/colTotal.
  cnName: { width: '30%' },
  cnNameWide: { width: '41%' },
  cnHsn: { width: '11%' },
  cnRate: { width: '9%', textAlign: 'right' },
  cnTaxable: { width: '15%', textAlign: 'right' },
  cnTax: { width: '11%', textAlign: 'right' },
  cnTotal: { width: '13%', textAlign: 'right' },
  cnPlainName: { width: '60%' },
  cnPlainTotal: { width: '28%', textAlign: 'right' },

  // ── Totals ──────────────────────────────────────────────────────────────
  totalsWrap: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: 14 },
  totalsBox: { width: '42%' },
  totalsRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 3 },
  totalsLabel: { fontSize: 9, color: MUTED },
  totalsValue: { fontSize: 9 },
  grandRule: { borderTopWidth: 1.25, borderTopColor: INK, marginTop: 4, paddingTop: 6 },
  grandLabel: { fontSize: 10.5, fontFamily: 'Helvetica-Bold' },
  grandValue: { fontSize: 11.5, fontFamily: 'Helvetica-Bold' },

  amountWords: { marginTop: 14, fontSize: 8.5, color: MUTED, fontFamily: 'Helvetica-Oblique' },

  // ── Footer ──────────────────────────────────────────────────────────────
  footer: {
    position: 'absolute',
    bottom: 26,
    left: 44,
    right: 44,
    borderTopWidth: 0.75,
    borderTopColor: HAIRLINE,
    paddingTop: 8,
    textAlign: 'center'
  },
  footerText: { fontSize: 7.5, color: FAINT, lineHeight: 1.6 }
});

function formatPaise(paise: number): string {
  return `Rs ${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** The date in India, whatever time zone the server runs in. */
function formatIssuedDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' });
}

function metaLine(label: string, value: string) {
  return createElement(
    View,
    { style: styles.metaLine },
    createElement(Text, { style: styles.metaLabel }, label),
    createElement(Text, { style: styles.metaValue }, value)
  );
}

/** The delivery row of the totals box; none when nothing was charged on an order without delivery. */
export function deliveryTotalsRows(
  payload: Pick<InvoicePdfPayload, 'shippingPaise'>,
  gstBilling: boolean
): Array<{ label: string; value: string }> {
  if (payload.shippingPaise === null) return [];
  return [
    {
      label: gstBilling ? 'Delivery / Shipping (untaxed)' : 'Delivery / Shipping',
      value: formatPaise(payload.shippingPaise)
    }
  ];
}

function totalsRow(label: string, value: string, muted = true) {
  return createElement(
    View,
    { style: styles.totalsRow },
    createElement(Text, { style: muted ? styles.totalsLabel : styles.grandLabel }, label),
    createElement(Text, { style: muted ? styles.totalsValue : styles.grandValue }, value)
  );
}

/**
 * "GSTIN: x   FSSAI: y" with each segment omitted when not configured — both
 * registrations are OPTIONAL for invoice generation. Returns null when neither
 * is set so the caller can drop the line entirely (no placeholders on the PDF).
 * Exported for tests.
 */
export function formatRegistrationLine(seller: { gstin: string; fssai: string }): string | null {
  const parts = [
    seller.gstin.trim() ? `GSTIN: ${seller.gstin.trim()}` : null,
    seller.fssai.trim() ? `FSSAI: ${seller.fssai.trim()}` : null
  ].filter((value): value is string => value !== null);
  return parts.length > 0 ? parts.join('   ') : null;
}

export async function renderInvoicePdfBuffer(payload: InvoicePdfPayload): Promise<Buffer> {
  const storeName = (payload.storeDisplayName ?? '').trim() || payload.seller.legalName;
  const showIgst =
    payload.isInterState ??
    (payload.igstPaise > 0 || payload.lineItems.some((item) => item.igstPaise > 0));
  const gstBilling = payload.gstBilling !== false;

  const doc = createElement(
    Document,
    null,
    createElement(
      Page,
      { size: 'A4', style: styles.page },

      // Header: brand identity left (logo at the far left, text beside it), invoice meta right.
      createElement(
        View,
        { style: styles.headerRow },
        createElement(
          View,
          { style: [styles.brandRow, { width: '55%' }] },
          ...(payload.logo
            ? [createElement(Image, { style: styles.logo, src: { data: payload.logo.data, format: payload.logo.format } })]
            : []),
          createElement(
            View,
            { style: styles.brandText },
            createElement(Text, { style: styles.storeName }, storeName),
            createElement(Text, { style: styles.sellerMeta }, payload.seller.legalName),
            createElement(Text, { style: styles.sellerMeta }, payload.seller.addressLine),
            createElement(Text, { style: styles.sellerMeta }, `State: ${payload.seller.state}`),
            // GSTIN and FSSAI are both optional — omit each segment (and the whole line)
            // when not configured instead of printing placeholders.
            ...(formatRegistrationLine(payload.seller)
              ? [createElement(Text, { style: styles.sellerMeta }, formatRegistrationLine(payload.seller))]
              : [])
          )
        ),
        createElement(
          View,
          { style: { width: '40%' } },
          createElement(Text, { style: styles.docTitle }, gstBilling ? 'TAX INVOICE' : 'INVOICE'),
          metaLine('Invoice No.', payload.invoiceNumber),
          metaLine('Order No.', payload.orderNumber),
          metaLine('Date', formatIssuedDate(payload.issuedAtIso))
        )
      ),
      createElement(View, { style: styles.headerRule }),

      // Billed to.
      createElement(
        View,
        { style: styles.partiesRow },
        createElement(
          View,
          { style: styles.partyCol },
          createElement(Text, { style: styles.partyLabel }, 'Billed & Shipped To'),
          createElement(Text, { style: styles.partyName }, payload.buyer.fullName),
          createElement(Text, { style: styles.partyDetail }, payload.buyer.addressLine),
          createElement(Text, { style: styles.partyDetail }, `${payload.buyer.state} — ${payload.buyer.pincode}`)
        ),
        createElement(
          View,
          { style: styles.partyCol },
          createElement(Text, { style: styles.partyLabel }, 'Place of Supply'),
          createElement(Text, { style: styles.partyDetail }, payload.placeOfSupply ?? payload.buyer.state)
        )
      ),

      // Items table (goods only — delivery/shipping is billed untaxed in the totals
      // section, never as an item row). In GST-billing mode the sample-invoice layout
      // applies: per-row GST rate, ex-GST unit price, taxable value, then the tax
      // columns relevant to the supply (CGST+SGST intra-state, IGST inter-state), and
      // the row total = taxable + tax = what the customer actually paid for that line.
      gstBilling
        ? createElement(
            View,
            { style: styles.tableHeader },
            createElement(Text, { style: [styles.th, showIgst ? styles.geName : styles.giName] }, 'Item'),
            createElement(Text, { style: [styles.th, showIgst ? styles.geHsn : styles.giHsn] }, 'HSN'),
            createElement(Text, { style: [styles.th, showIgst ? styles.geRate : styles.giRate] }, 'GST %'),
            createElement(Text, { style: [styles.th, showIgst ? styles.geQty : styles.giQty] }, 'Quantity'),
            createElement(Text, { style: [styles.th, showIgst ? styles.geUnit : styles.giUnit] }, 'Rate (ex-GST)'),
            createElement(Text, { style: [styles.th, showIgst ? styles.geTaxable : styles.giTaxable] }, 'Taxable'),
            ...(showIgst
              ? [createElement(Text, { style: [styles.th, styles.geIgst] }, 'IGST')]
              : [
                  createElement(Text, { style: [styles.th, styles.giCgst] }, 'CGST'),
                  createElement(Text, { style: [styles.th, styles.giSgst] }, 'SGST')
                ]),
            createElement(Text, { style: [styles.th, showIgst ? styles.geTotal : styles.giTotal] }, 'Total')
          )
        : createElement(
            View,
            { style: styles.tableHeader },
            createElement(Text, { style: [styles.th, styles.colName] }, 'Item'),
            createElement(Text, { style: [styles.th, styles.colHsn] }, 'HSN'),
            createElement(Text, { style: [styles.th, styles.colQty] }, 'Quantity'),
            createElement(Text, { style: [styles.th, styles.colRate] }, 'Rate'),
            createElement(Text, { style: [styles.th, styles.colTotal] }, 'Amount')
          ),
      ...payload.lineItems.map((item, index) => {
        if (!gstBilling) {
          const plainQty = resolveLineQuantityDisplay({
            quantity: item.quantity,
            weightGrams: item.weightGrams
          });
          return createElement(
            View,
            { style: styles.tableRow, key: `${item.name}-${index}` },
            createElement(Text, { style: [styles.td, styles.colName] }, item.name),
            createElement(Text, { style: [styles.tdMuted, styles.colHsn] }, item.hsnCode),
            createElement(Text, { style: [styles.td, styles.colQty] }, plainQty.text),
            createElement(
              Text,
              { style: [styles.td, styles.colRate] },
              `${formatPaise(Math.round(item.lineTotalPaise / plainQty.rateDivisor))}${plainQty.rateSuffix}`
            ),
            createElement(Text, { style: [styles.td, styles.colTotal] }, formatPaise(item.lineTotalPaise))
          );
        }
        // Taxable value is authoritative (sums reconcile exactly); the rate is
        // derived from it for display only.
        //
        // The divisor must match the QUANTITY printed beside it: a weight line shows
        // total kilograms, so its rate is per kg. Dividing by the unit count while
        // printing kilograms would silently relabel a per-pack price as per-kg.
        const taxablePaise = item.lineTotalPaise - item.cgstPaise - item.sgstPaise - item.igstPaise;
        const qtyDisplay = resolveLineQuantityDisplay({
          quantity: item.quantity,
          weightGrams: item.weightGrams
        });
        const rateExGstPaise = Math.round(taxablePaise / qtyDisplay.rateDivisor);
        return createElement(
          View,
          { style: styles.tableRow, key: `${item.name}-${index}` },
          createElement(Text, { style: [styles.td, showIgst ? styles.geName : styles.giName] }, item.name),
          createElement(Text, { style: [styles.tdMuted, showIgst ? styles.geHsn : styles.giHsn] }, item.hsnCode),
          createElement(Text, { style: [styles.tdMuted, showIgst ? styles.geRate : styles.giRate] }, `${item.taxRatePercent}%`),
          createElement(Text, { style: [styles.td, showIgst ? styles.geQty : styles.giQty] }, qtyDisplay.text),
          createElement(
            Text,
            { style: [styles.td, showIgst ? styles.geUnit : styles.giUnit] },
            `${formatPaise(rateExGstPaise)}${qtyDisplay.rateSuffix}`
          ),
          createElement(Text, { style: [styles.td, showIgst ? styles.geTaxable : styles.giTaxable] }, formatPaise(taxablePaise)),
          ...(showIgst
            ? [createElement(Text, { style: [styles.tdMuted, styles.geIgst] }, formatPaise(item.igstPaise))]
            : [
                createElement(Text, { style: [styles.tdMuted, styles.giCgst] }, formatPaise(item.cgstPaise)),
                createElement(Text, { style: [styles.tdMuted, styles.giSgst] }, formatPaise(item.sgstPaise))
              ]),
          createElement(Text, { style: [styles.td, showIgst ? styles.geTotal : styles.giTotal] }, formatPaise(item.lineTotalPaise))
        );
      }),

      // Totals. The grand total is ALWAYS what the customer actually paid. In GST-billing
      // mode the stack sums visibly: Taxable Value + CGST + SGST (or IGST) + untaxed
      // Delivery/Shipping = Grand Total. Item rows are already net of any discount.
      createElement(
        View,
        { style: styles.totalsWrap },
        createElement(
          View,
          { style: styles.totalsBox },
          ...(gstBilling
            ? [
                ...(payload.discountPaise > 0
                  ? [totalsRow('Discount (applied to items)', `- ${formatPaise(payload.discountPaise)}`)]
                  : []),
                totalsRow(
                  'Taxable Value',
                  formatPaise(
                    payload.lineItems.reduce(
                      (sum, item) => sum + item.lineTotalPaise - item.cgstPaise - item.sgstPaise - item.igstPaise,
                      0
                    )
                  )
                ),
                ...(!showIgst
                  ? [
                      totalsRow('CGST', formatPaise(payload.cgstPaise)),
                      totalsRow('SGST', formatPaise(payload.sgstPaise))
                    ]
                  : [totalsRow('IGST', formatPaise(payload.igstPaise))]),
                ...deliveryTotalsRows(payload, true).map((row) => totalsRow(row.label, row.value))
              ]
            : [
                // As in the GST layout: the rows are net of the discount, so is the subtotal.
                ...(payload.discountPaise > 0
                  ? [totalsRow('Discount (applied to items)', `- ${formatPaise(payload.discountPaise)}`)]
                  : []),
                totalsRow(
                  'Subtotal',
                  formatPaise(payload.lineItems.reduce((sum, item) => sum + item.lineTotalPaise, 0))
                ),
                ...deliveryTotalsRows(payload, false).map((row) => totalsRow(row.label, row.value))
              ]),
          createElement(
            View,
            { style: [styles.totalsRow, styles.grandRule] },
            createElement(Text, { style: styles.grandLabel }, 'Grand Total'),
            createElement(Text, { style: styles.grandValue }, formatPaise(payload.totalPaise))
          )
        )
      ),

      createElement(Text, { style: styles.amountWords }, `Amount in words: ${payload.amountInWords}`),
      ...(payload.notice ? [createElement(Text, { style: styles.amountWords }, payload.notice)] : []),

      // Footer.
      createElement(
        View,
        { style: styles.footer, fixed: true },
        createElement(
          Text,
          { style: styles.footerText },
          payload.seller.gstin.trim()
            ? `${storeName} — GSTIN ${payload.seller.gstin}`
            : storeName
        ),
        createElement(
          Text,
          { style: styles.footerText },
          `This is a computer-generated ${gstBilling ? 'tax invoice' : 'invoice'} and does not require a signature.`
        )
      )
    )
  );

  const arrayBuffer = await renderToBuffer(doc);
  return Buffer.from(arrayBuffer);
}

export async function renderCreditNotePdfBuffer(payload: CreditNotePdfPayload): Promise<Buffer> {
  const creditStoreName = (payload.storeDisplayName ?? '').trim() || payload.seller.legalName;
  const { gstBilling, isInterState } = payload;
  const taxPaise = (line: CreditNoteLine) => line.cgstPaise + line.sgstPaise + line.igstPaise;
  const total = (pick: (line: CreditNoteLine) => number) =>
    payload.lines.reduce((sum, line) => sum + pick(line), 0);
  const nameColumn = isInterState ? styles.cnNameWide : styles.cnName;
  const doc = createElement(
    Document,
    null,
    createElement(
      Page,
      { size: 'A4', style: styles.page },
      // Same brand block as the invoice: logo at the far left, identity text beside it.
      createElement(
        View,
        { style: styles.headerRow },
        createElement(
          View,
          { style: [styles.brandRow, { width: '55%' }] },
          ...(payload.logo
            ? [createElement(Image, { style: styles.logo, src: { data: payload.logo.data, format: payload.logo.format } })]
            : []),
          createElement(
            View,
            { style: styles.brandText },
            createElement(Text, { style: styles.storeName }, creditStoreName),
            createElement(Text, { style: styles.sellerMeta }, payload.seller.legalName),
            createElement(Text, { style: styles.sellerMeta }, payload.seller.addressLine),
            createElement(Text, { style: styles.sellerMeta }, `State: ${payload.seller.state}`),
            ...(formatRegistrationLine(payload.seller)
              ? [createElement(Text, { style: styles.sellerMeta }, formatRegistrationLine(payload.seller))]
              : [])
          )
        ),
        createElement(
          View,
          { style: { width: '40%' } },
          createElement(Text, { style: styles.docTitle }, 'CREDIT NOTE'),
          metaLine('Credit Note No.', payload.creditNoteNumber),
          metaLine('Date', formatIssuedDate(payload.issuedAtIso)),
          metaLine('Original Invoice No.', payload.originalInvoiceNumber),
          metaLine('Original Invoice Date', formatIssuedDate(payload.originalInvoiceIssuedAtIso)),
          metaLine('Order No.', payload.orderNumber)
        )
      ),
      createElement(View, { style: styles.headerRule }),
      createElement(
        View,
        { style: styles.partiesRow },
        createElement(
          View,
          { style: styles.partyCol },
          createElement(Text, { style: styles.partyLabel }, 'Issued To'),
          createElement(Text, { style: styles.partyName }, payload.buyer.fullName),
          createElement(Text, { style: styles.partyDetail }, payload.buyer.addressLine),
          createElement(Text, { style: styles.partyDetail }, `${payload.buyer.state} — ${payload.buyer.pincode}`)
        ),
        createElement(
          View,
          { style: styles.partyCol },
          createElement(Text, { style: styles.partyLabel }, 'Reason'),
          createElement(Text, { style: styles.partyDetail }, payload.reason),
          createElement(Text, { style: styles.partyLabel }, 'Place of Supply'),
          createElement(Text, { style: styles.partyDetail }, payload.placeOfSupply)
        )
      ),
      createElement(
        View,
        { style: styles.tableHeader },
        ...(gstBilling
          ? [
              createElement(Text, { style: [styles.th, nameColumn] }, 'Item'),
              createElement(Text, { style: [styles.th, styles.cnHsn] }, 'HSN'),
              createElement(Text, { style: [styles.th, styles.cnRate] }, 'GST %'),
              createElement(Text, { style: [styles.th, styles.cnTaxable] }, 'Taxable'),
              ...(isInterState ? ['IGST'] : ['CGST', 'SGST']).map((label) =>
                createElement(Text, { style: [styles.th, styles.cnTax], key: label }, label)
              ),
              createElement(Text, { style: [styles.th, styles.cnTotal] }, 'Credited')
            ]
          : [
              createElement(Text, { style: [styles.th, styles.cnPlainName] }, 'Item'),
              createElement(Text, { style: [styles.th, styles.colHsn] }, 'HSN'),
              createElement(Text, { style: [styles.th, styles.cnPlainTotal] }, 'Credited')
            ])
      ),
      ...payload.lines.map((line) =>
        createElement(
          View,
          { style: styles.tableRow, key: String(line.invoiceLineIndex) },
          ...(gstBilling
            ? [
                createElement(Text, { style: [styles.td, nameColumn] }, line.name),
                createElement(Text, { style: [styles.tdMuted, styles.cnHsn] }, line.hsnCode),
                createElement(Text, { style: [styles.tdMuted, styles.cnRate] }, `${line.taxRatePercent}%`),
                createElement(
                  Text,
                  { style: [styles.td, styles.cnTaxable] },
                  formatPaise(line.creditedPaise - taxPaise(line))
                ),
                ...(isInterState ? [line.igstPaise] : [line.cgstPaise, line.sgstPaise]).map((amount, index) =>
                  createElement(Text, { style: [styles.tdMuted, styles.cnTax], key: String(index) }, formatPaise(amount))
                ),
                createElement(Text, { style: [styles.td, styles.cnTotal] }, formatPaise(line.creditedPaise))
              ]
            : [
                createElement(Text, { style: [styles.td, styles.cnPlainName] }, line.name),
                createElement(Text, { style: [styles.tdMuted, styles.colHsn] }, line.hsnCode),
                createElement(Text, { style: [styles.td, styles.cnPlainTotal] }, formatPaise(line.creditedPaise))
              ])
        )
      ),
      createElement(
        View,
        { style: styles.totalsWrap },
        createElement(
          View,
          { style: styles.totalsBox },
          ...(gstBilling
            ? [
                totalsRow('Taxable Value', formatPaise(total((line) => line.creditedPaise - taxPaise(line)))),
                ...(isInterState
                  ? [totalsRow('IGST', formatPaise(total((line) => line.igstPaise)))]
                  : [
                      totalsRow('CGST', formatPaise(total((line) => line.cgstPaise))),
                      totalsRow('SGST', formatPaise(total((line) => line.sgstPaise)))
                    ])
              ]
            : [totalsRow('Items', formatPaise(total((line) => line.creditedPaise)))]),
          ...(payload.shippingPaise > 0
            ? [totalsRow(gstBilling ? 'Delivery / Shipping (untaxed)' : 'Delivery / Shipping', formatPaise(payload.shippingPaise))]
            : []),
          ...(payload.otherPaise > 0 ? [totalsRow('Other refund', formatPaise(payload.otherPaise))] : []),
          createElement(
            View,
            { style: [styles.totalsRow, styles.grandRule] },
            createElement(Text, { style: styles.grandLabel }, 'Refund Amount'),
            createElement(Text, { style: styles.grandValue }, formatPaise(payload.refundAmountPaise))
          )
        )
      ),
      createElement(Text, { style: styles.amountWords }, `Amount in words: ${payload.amountInWords}`),
      ...(payload.notice ? [createElement(Text, { style: styles.amountWords }, payload.notice)] : []),
      createElement(
        View,
        { style: styles.footer, fixed: true },
        createElement(
          Text,
          { style: styles.footerText },
          'This is a computer-generated credit note and does not require a signature.'
        )
      )
    )
  );

  const arrayBuffer = await renderToBuffer(doc);
  return Buffer.from(arrayBuffer);
}
