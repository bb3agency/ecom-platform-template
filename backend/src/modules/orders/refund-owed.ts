import { OrderStatus, PaymentStatus, type Prisma } from '@prisma/client';
import { REFUND_AUTO_RETRY_DELAYS_MS, REFUND_NOTE } from '@common/payments/refund-retry-policy';

/**
 * "Refund still owed": money that must go back to a customer and has not. Two sources:
 *
 * 1. DERIVED — a cancelled, provider-paid order. The whole remaining balance is owed, so it
 *    is computed from the payment row (no extra state to drift):
 *      - status CAPTURED / PARTIALLY_REFUNDED  → not fully refunded
 *      - refundPendingAmountPaise = 0           → no refund currently with the provider
 *    A just-cancelled order is excluded for a grace period so the normal refund job (which
 *    runs within seconds) never shows up as "owed".
 *
 * 2. RECORDED — an order that was NOT cancelled (an approved return, an admin refund). Only
 *    part of the balance may be owed, so deriving it would over-report, and an over-reported
 *    debt is how a second payout happens. `Payment.refundOwedPaise` therefore holds the exact
 *    outstanding amount: raised by recordRefundOwed, lowered only when money has moved
 *    (refund.processed webhook, or adminRecordManualRefund for COD).
 */
export const REFUND_OWED_GRACE_MS = 10 * 60_000;

const AUTO_RETRY_WINDOW_MS =
  REFUND_AUTO_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0) + 60 * 60_000;

const REFUNDABLE_STATUSES: PaymentStatus[] = [PaymentStatus.CAPTURED, PaymentStatus.PARTIALLY_REFUNDED];

export function refundOwedWhere(now: Date = new Date()): Prisma.OrderWhereInput {
  const graceCutoff = new Date(now.getTime() - REFUND_OWED_GRACE_MS);
  return {
    OR: [
      {
        status: OrderStatus.CANCELLED,
        updatedAt: { lt: graceCutoff },
        payment: {
          is: {
            providerPaymentId: { not: null },
            status: { in: REFUNDABLE_STATUSES },
            refundPendingAmountPaise: 0
          }
        }
      },
      // Recorded debt the gateway should be paying: owed once nothing is in flight.
      {
        status: { not: OrderStatus.CANCELLED },
        payment: {
          is: {
            providerPaymentId: { not: null },
            status: { in: REFUNDABLE_STATUSES },
            refundPendingAmountPaise: 0,
            refundOwedPaise: { gt: 0 },
            refundOwedSince: { lt: graceCutoff }
          }
        }
      },
      // Recorded COD debt: only a person can pay it, so it is listed at once.
      { payment: { is: { providerPaymentId: null, refundOwedPaise: { gt: 0 } } } }
    ]
  };
}

export type RefundOwed = {
  amountPaise: number;
  /** GATEWAY: "Retry refund" sends it. MANUAL (COD): the merchant pays, then records it. */
  channel: 'GATEWAY' | 'MANUAL';
  /** True while the refunds worker is still on its automatic retry schedule. */
  autoRetrying: boolean;
  lastError: string | null;
  lastFailedAt: string | null;
};

type HistoryLike = { note: string | null; createdAt: Date; toStatus: string };

const FAILURE_PREFIXES = [REFUND_NOTE.failedRetrying, REFUND_NOTE.stillOwed, REFUND_NOTE.failedAtProvider];

export function buildRefundOwed(
  order: {
    status: string;
    updatedAt: Date;
    payment: {
      providerPaymentId: string | null;
      status: string;
      amount: number;
      refundedAmountPaise: number;
      refundPendingAmountPaise: number;
      refundOwedPaise: number;
      refundOwedSince: Date | null;
    } | null;
    statusHistory: HistoryLike[];
  },
  now: Date = new Date(),
  options: { ignoreGracePeriod?: boolean } = {}
): RefundOwed | null {
  const payment = order.payment;
  if (!payment) {
    return null;
  }

  if (!payment.providerPaymentId) {
    return payment.refundOwedPaise > 0
      ? {
          amountPaise: payment.refundOwedPaise,
          channel: 'MANUAL',
          autoRetrying: false,
          lastError: null,
          lastFailedAt: null
        }
      : null;
  }

  if (
    (payment.status !== PaymentStatus.CAPTURED && payment.status !== PaymentStatus.PARTIALLY_REFUNDED) ||
    payment.refundPendingAmountPaise > 0
  ) {
    return null;
  }

  const isCancelled = order.status === OrderStatus.CANCELLED;
  const remaining = Math.max(payment.amount - payment.refundedAmountPaise, 0);
  const amountPaise = isCancelled ? remaining : Math.min(payment.refundOwedPaise, remaining);
  // `> 0`, not `<= 0`: a payment read without the column must never look like a debt.
  if (!(amountPaise > 0)) {
    return null;
  }

  const owedSince = isCancelled ? order.updatedAt : payment.refundOwedSince;
  const latestFailure = [...order.statusHistory]
    .filter((row) => row.note !== null && FAILURE_PREFIXES.some((prefix) => row.note!.startsWith(prefix)))
    // On a live order an older, already settled refund may have failed too.
    .filter((row) => isCancelled || !owedSince || row.createdAt.getTime() >= owedSince.getTime())
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];

  if (
    !latestFailure &&
    !options.ignoreGracePeriod &&
    owedSince &&
    now.getTime() - owedSince.getTime() < REFUND_OWED_GRACE_MS
  ) {
    return null;
  }

  const autoRetrying =
    latestFailure !== undefined &&
    !latestFailure.note!.startsWith(REFUND_NOTE.stillOwed) &&
    now.getTime() - latestFailure.createdAt.getTime() < AUTO_RETRY_WINDOW_MS;

  return {
    amountPaise,
    channel: 'GATEWAY',
    autoRetrying,
    lastError: latestFailure ? extractReason(latestFailure.note!) : null,
    lastFailedAt: latestFailure ? latestFailure.createdAt.toISOString() : null
  };
}

/**
 * Record that `requestedPaise` must go back to the customer of an order that was not
 * cancelled. Call it in the transaction that makes the decision.
 *
 * The amount is capped at what the payment can still give back, minus debts already
 * recorded. In-flight refunds are part of those debts, hence max() and not a sum.
 *
 * @returns the paise actually recorded (0 = nothing left to owe, or the money was never
 *   collected), or null when a concurrent writer changed the payment: abort and retry.
 */
export async function recordRefundOwed(
  tx: Prisma.TransactionClient,
  orderId: string,
  requestedPaise: number,
  options: { onlyIfNothingOwed?: boolean } = {}
): Promise<number | null> {
  const payment = await tx.payment.findUnique({ where: { orderId } });
  if (!payment || !REFUNDABLE_STATUSES.includes(payment.status)) {
    return 0;
  }
  if (options.onlyIfNothingOwed && payment.refundOwedPaise > 0) {
    return null;
  }
  const available =
    payment.amount -
    payment.refundedAmountPaise -
    Math.max(payment.refundOwedPaise, payment.refundPendingAmountPaise);
  const amountPaise = Math.min(requestedPaise, available);
  if (amountPaise <= 0) {
    return 0;
  }
  const claimed = await tx.payment.updateMany({
    where: {
      id: payment.id,
      refundOwedPaise: payment.refundOwedPaise,
      refundPendingAmountPaise: payment.refundPendingAmountPaise,
      refundedAmountPaise: payment.refundedAmountPaise
    },
    data: { refundOwedPaise: { increment: amountPaise }, refundOwedSince: new Date() }
  });
  return claimed.count === 1 ? amountPaise : null;
}

/** "Refund failed (500 paise): <reason>. Retrying…" → "<reason>" (best effort). */
function extractReason(note: string): string {
  const lastError = note.match(/Last error: (.+?)\. Retry from/);
  if (lastError?.[1]) return lastError[1];
  const afterColon = note.match(/\): (.+?)\. Retrying automatically/);
  if (afterColon?.[1]) return afterColon[1];
  return note;
}
