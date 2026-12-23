import type { AdminOrderDetailFull } from "@/lib/admin-api";

/** What the return page needs to know about the money of the order. */
export type ReturnOrder = Pick<AdminOrderDetailFull, "paymentMode" | "payment" | "refundOwed">;

/** What saving a return as Refunded does with the money, told before it is saved. */
export function returnRefundHint(order: ReturnOrder | null): string {
  if (!order) {
    return "If the order was paid online, saving this sends the refund to the customer straight away. If it was paid in cash, you pay the customer yourself.";
  }
  const { payment } = order;
  if (order.paymentMode === "COD" || !payment?.providerPaymentId) {
    return "No money is sent when you save this. Pay the customer yourself, then record it on the order.";
  }
  const left = payment.amount - payment.refundedAmountPaise - payment.refundPendingAmountPaise;
  if (left <= 0) {
    return "This payment is already refunded in full or being refunded, so saving this sends no more money.";
  }
  return "Saving this sends the refund for the returned items to the customer straight away.";
}

/** Money the merchant must still pay by hand on this order, in paise. 0 when none. */
export function manualRefundOwedPaise(order: ReturnOrder | null): number {
  const owed = order?.refundOwed;
  if (!owed) return 0;
  // Older backends do not name the channel.
  const channel = owed.channel ?? (order.paymentMode === "COD" ? "MANUAL" : "GATEWAY");
  return channel === "MANUAL" ? owed.amountPaise : 0;
}
