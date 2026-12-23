import { PaymentStatus, type PrismaClient } from '@prisma/client';
import type { sendTechnicalFailureAlert } from '../../src/modules/notifications/notification-failure-alert';

/**
 * A refund counts as "with Razorpay" for days without an answer. While it does, that part of
 * the payment is not listed as owed and nobody can send it again, so a person has to look.
 */
export const REFUND_PENDING_TOO_LONG_ISSUE = 'REFUND_PENDING_TOO_LONG';

const PENDING_TOO_LONG_DAYS = 5;
const PENDING_TOO_LONG_MS = PENDING_TOO_LONG_DAYS * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 200;

const REFUNDABLE_STATUSES = [PaymentStatus.CAPTURED, PaymentStatus.PARTIALLY_REFUNDED];

const issueRef = (orderId: string): string => `${orderId}:${REFUND_PENDING_TOO_LONG_ISSUE}`;

/**
 * One issue and one alert per stuck refund. It only reports: the time that has passed does not
 * tell whether the customer was paid, so it never gives the amount free for another refund.
 */
export async function checkLongPendingRefunds(input: {
  prisma: PrismaClient;
  alert: typeof sendTechnicalFailureAlert;
  nowMs: number;
}): Promise<void> {
  const { prisma, alert, nowMs } = input;
  const issueType = REFUND_PENDING_TOO_LONG_ISSUE;

  const open = await prisma.reconciliationIssue.findMany({
    where: { issueType, isResolved: false },
    select: { id: true, aggregateRef: true }
  });
  if (open.length > 0) {
    const stillPending = await prisma.payment.findMany({
      where: {
        orderId: { in: open.map(({ aggregateRef }) => aggregateRef.slice(0, -`:${issueType}`.length)) },
        status: { in: REFUNDABLE_STATUSES },
        refundPendingAmountPaise: { gt: 0 }
      },
      select: { orderId: true }
    });
    const stillOpen = new Set(stillPending.map(({ orderId }) => issueRef(orderId)));
    const settled = open.filter(({ aggregateRef }) => !stillOpen.has(aggregateRef)).map(({ id }) => id);
    if (settled.length > 0) {
      await prisma.reconciliationIssue.updateMany({
        where: { id: { in: settled } },
        data: { isResolved: true, resolvedAt: new Date(nowMs) }
      });
    }
  }

  let cursor: string | undefined;
  while (true) {
    const stuck = await prisma.payment.findMany({
      where: {
        status: { in: REFUNDABLE_STATUSES },
        refundPendingAmountPaise: { gt: 0 },
        updatedAt: { lt: new Date(nowMs - PENDING_TOO_LONG_MS) }
      },
      select: {
        id: true,
        orderId: true,
        providerPaymentId: true,
        refundPendingAmountPaise: true,
        updatedAt: true,
        order: { select: { orderNumber: true } }
      },
      take: PAGE_SIZE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: { id: 'asc' }
    });
    for (const payment of stuck) {
      const aggregateRef = issueRef(payment.orderId);
      const known = await prisma.reconciliationIssue.findFirst({
        where: {
          aggregateRef,
          issueType,
          // One that a person closed stays closed until the payment has changed again.
          OR: [{ isResolved: false }, { detectedAt: { gte: payment.updatedAt } }]
        },
        select: { id: true }
      });
      if (known) continue;
      const result = await alert({
        prisma,
        template: 'RefundPendingTooLong',
        channel: 'UNKNOWN',
        recipient: payment.orderId,
        errorMessage: `A refund of ${payment.refundPendingAmountPaise} paise for order ${payment.order.orderNumber} has been waiting for Razorpay for more than ${PENDING_TOO_LONG_DAYS} days. Open payment ${payment.providerPaymentId ?? 'of this order'} in the Razorpay Dashboard. If a refund is there and processed, resend its refund.processed webhook. If there is none, refund the customer there; the webhook then clears the waiting amount.`,
        failureStage: 'CORE_LOGIC',
        domain: 'payments',
        component: 'refund-pending-check',
        queueName: 'reconciliation',
        terminalFailure: false
      });
      // An issue on record is not mailed again, so the next run has to find it new.
      if (result === 'failed') continue;
      await prisma.reconciliationIssue.create({
        data: {
          aggregateRef,
          issueType,
          details: {
            orderId: payment.orderId,
            orderNumber: payment.order.orderNumber,
            providerPaymentId: payment.providerPaymentId,
            refundPendingAmountPaise: payment.refundPendingAmountPaise,
            unchangedSince: payment.updatedAt.toISOString(),
            severity: 'warning',
            healPolicy: 'manual_review'
          }
        }
      });
    }
    if (stuck.length < PAGE_SIZE) break;
    cursor = stuck[stuck.length - 1]?.id;
  }
}
