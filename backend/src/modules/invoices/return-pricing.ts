import { type Prisma } from '@prisma/client';
import { INVOICE_ORDER_INCLUDE, resolveInvoicedLines, type InvoicedOrder } from '@modules/invoices/generate-invoice';

/** One line of a priced return. `refundPaise` is what the customer paid for exactly these units. */
export type PricedReturnItem = { orderItemId: string; quantity: number; refundPaise: number };

/** What pricing a return needs from its order. */
export const RETURN_PRICING_SELECT = {
  id: true,
  subtotal: true,
  discountAmount: true,
  items: INVOICE_ORDER_INCLUDE.items,
  coupons: INVOICE_ORDER_INCLUDE.coupons,
  invoice: { select: { documentSnapshot: true } },
  // Lines that already came back: one line can be returned in several parts.
  returnRequests: { where: { status: 'REFUNDED' }, select: { id: true, items: true } }
} as const satisfies Prisma.OrderSelect;

type ReturnPricingOrder = InvoicedOrder & { returnRequests?: Array<{ id: string; items: unknown }> };

/** Units per order item in a stored return (`ReturnRequest.items`). Malformed entries are skipped. */
export function readReturnedQuantities(rawItems: unknown): Map<string, number> {
  const quantities = new Map<string, number>();
  for (const entry of Array.isArray(rawItems) ? rawItems : []) {
    const { orderItemId, quantity } = (entry ?? {}) as { orderItemId?: unknown; quantity?: unknown };
    const units = typeof quantity === 'number' && Number.isFinite(quantity) ? Math.trunc(quantity) : 0;
    if (typeof orderItemId === 'string' && units > 0) {
      quantities.set(orderItemId, (quantities.get(orderItemId) ?? 0) + units);
    }
  }
  return quantities;
}

/** Paise per order item recorded when the return was priced. Empty for a return priced before that. */
export function readReturnRefunds(rawItems: unknown): Map<string, number> {
  const refunds = new Map<string, number>();
  for (const entry of Array.isArray(rawItems) ? rawItems : []) {
    const { orderItemId, refundPaise } = (entry ?? {}) as { orderItemId?: unknown; refundPaise?: unknown };
    if (typeof orderItemId === 'string' && typeof refundPaise === 'number') {
      refunds.set(orderItemId, (refunds.get(orderItemId) ?? 0) + refundPaise);
    }
  }
  return refunds;
}

/**
 * What must go back for a return: the invoiced (post-discount, GST-inclusive) value of the
 * returned units, never any part of the delivery charge.
 *
 * - A discount lowers only the lines its coupon covers, exactly as the invoice shows it.
 * - A line returned in parts is priced on the running total, so the parts always add up to the
 *   line's invoiced value to the paisa.
 * - Units are capped at what was sold and has not come back yet.
 */
export function priceReturn(order: ReturnPricingOrder, returnRequestId: string, rawItems: unknown): PricedReturnItem[] {
  const returning = readReturnedQuantities(rawItems);
  const earlier = new Map<string, number>();
  for (const request of order.returnRequests ?? []) {
    if (request.id === returnRequestId) continue;
    for (const [orderItemId, units] of readReturnedQuantities(request.items)) {
      earlier.set(orderItemId, (earlier.get(orderItemId) ?? 0) + units);
    }
  }
  return resolveInvoicedLines(order).flatMap(({ orderItemId, quantity, netPaise }) => {
    const before = Math.min(earlier.get(orderItemId) ?? 0, quantity);
    const units = Math.min(returning.get(orderItemId) ?? 0, quantity - before);
    if (units <= 0) return [];
    const valueOf = (count: number) => Math.round((netPaise * count) / quantity);
    return [{ orderItemId, quantity: units, refundPaise: valueOf(before + units) - valueOf(before) }];
  });
}

/**
 * The return a refund paid by hand was for, or null when that is not certain. It is certain when
 * the payment settled everything owed, all money that ever went back was for returns, and only
 * one return was priced at this amount.
 */
export function findReturnPaidBy(
  refund: { amountPaise: number },
  payment: { refundOwedPaise: number; refundedAmountPaise: number },
  refundedReturns: Array<{ id: string; items: unknown }>
): string | null {
  const priced = refundedReturns.map(({ id, items }) => ({
    id,
    totalPaise: [...readReturnRefunds(items).values()].reduce((total, paise) => total + paise, 0)
  }));
  const returnedPaise = priced.reduce((total, { totalPaise }) => total + totalPaise, 0);
  const matches = priced.filter(({ totalPaise }) => totalPaise === refund.amountPaise);
  return payment.refundOwedPaise === 0 && payment.refundedAmountPaise === returnedPaise && matches.length === 1
    ? matches[0]!.id
    : null;
}

/** The stored items of a return with the price of each line added to its first entry. */
export function withReturnRefunds(rawItems: unknown, priced: PricedReturnItem[]): Prisma.InputJsonValue {
  const open = new Map(priced.map((item) => [item.orderItemId, item.refundPaise]));
  return (Array.isArray(rawItems) ? rawItems : []).map((entry: unknown) => {
    const orderItemId = (entry as { orderItemId?: unknown } | null)?.orderItemId;
    const refundPaise = typeof orderItemId === 'string' ? open.get(orderItemId) : undefined;
    if (refundPaise === undefined) return entry as Prisma.InputJsonValue;
    open.delete(orderItemId as string);
    return { ...(entry as Prisma.InputJsonObject), refundPaise };
  });
}
