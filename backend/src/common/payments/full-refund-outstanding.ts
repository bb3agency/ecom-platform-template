/** The payment columns that say how much of the money is going back. */
export type RefundProgress = {
  status: string;
  amount: number;
  refundedAmountPaise: number;
  refundPendingAmountPaise: number;
  refundOwedPaise: number;
};

/**
 * Is ALL the money of this order going back to the customer (or already back)? Goods must not
 * leave then: the order turns REFUNDED as soon as the refund is confirmed.
 *
 * In-flight refunds are part of the recorded debt, hence max() and not a sum.
 */
export function isFullRefundOutstanding(payment: RefundProgress | null | undefined): boolean {
  if (!payment) {
    return false;
  }
  if (payment.status === 'REFUNDED') {
    return true;
  }
  if (payment.status !== 'CAPTURED' && payment.status !== 'PARTIALLY_REFUNDED') {
    return false;
  }
  const remainingPaise = payment.amount - payment.refundedAmountPaise;
  return remainingPaise > 0 && Math.max(payment.refundOwedPaise, payment.refundPendingAmountPaise) >= remainingPaise;
}
