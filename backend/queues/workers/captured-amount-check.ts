import type { Prisma, PrismaClient } from '@prisma/client';
import type { sendTechnicalFailureAlert } from '../../src/modules/notifications/notification-failure-alert';

/**
 * The amount the gateway says it captured does not match what the order was sold for.
 *
 * Detection only. The money is already captured, so the order is never rolled back or
 * held: a person compares the payment in the gateway dashboard with the order and refunds
 * the difference or asks the customer for it.
 */
export const CAPTURED_AMOUNT_MISMATCH_ISSUE = 'CAPTURED_AMOUNT_MISMATCH';

export type CapturedMoney = {
  /** Smallest currency unit, as the gateway reports it. */
  amountPaise: number;
  currency: string;
  /** Gateway fee including GST, when reported. */
  feePaise?: number | null;
};

export type RecordedMoney = {
  orderId: string;
  paymentAmountPaise: number;
  orderTotalPaise: number | null;
  currency: string;
};

export function capturedAmountIssueRef(providerPaymentId: string): string {
  return `${providerPaymentId}:${CAPTURED_AMOUNT_MISMATCH_ISSUE}`;
}

export function isCapturedAmountMismatch(captured: CapturedMoney, recorded: RecordedMoney): boolean {
  if (captured.currency.toUpperCase() !== recorded.currency.toUpperCase()) {
    return true;
  }
  const matches = (amount: number) =>
    amount === recorded.paymentAmountPaise &&
    (recorded.orderTotalPaise === null || amount === recorded.orderTotalPaise);
  if (matches(captured.amountPaise)) {
    return false;
  }
  // Accounts where the customer pays the gateway fee may report it inside the captured
  // amount. Paid exactly "order + fee" is not a discrepancy worth waking anyone for.
  return !(captured.feePaise && matches(captured.amountPaise - captured.feePaise));
}

/**
 * Raise one critical issue (and one alert) per captured payment that does not match.
 * Looks at resolved issues too: the fact does not change, so a dismissed one stays dismissed.
 */
export async function checkCapturedAmount(input: {
  prisma: PrismaClient;
  alert: typeof sendTechnicalFailureAlert;
  providerPaymentId: string;
  providerOrderId: string | null;
  captured: CapturedMoney;
  recorded: RecordedMoney;
}): Promise<boolean> {
  const { prisma, captured, recorded, providerPaymentId } = input;
  if (!isCapturedAmountMismatch(captured, recorded)) {
    return false;
  }
  const aggregateRef = capturedAmountIssueRef(providerPaymentId);
  const known = await prisma.reconciliationIssue.findFirst({
    where: { aggregateRef, issueType: CAPTURED_AMOUNT_MISMATCH_ISSUE },
    select: { id: true }
  });
  if (known) {
    return true;
  }
  const result = await input.alert({
    prisma,
    template: 'CapturedAmountMismatch',
    channel: 'UNKNOWN',
    recipient: recorded.orderId,
    errorMessage: `Payment ${providerPaymentId} captured ${captured.amountPaise} ${captured.currency} (smallest unit) but order ${recorded.orderId} is recorded as ${recorded.orderTotalPaise ?? recorded.paymentAmountPaise} ${recorded.currency}. The order was kept. Compare it with the payment in the gateway dashboard, then refund or collect the difference.`,
    failureStage: 'CORE_LOGIC',
    domain: 'payments',
    component: 'captured-amount-check',
    queueName: 'order-processing',
    terminalFailure: false
  });
  // An issue on record is not mailed again, so the scheduled reconciliation has to find it new.
  if (result === 'failed') return true;
  await prisma.reconciliationIssue.create({
    data: {
      aggregateRef,
      issueType: CAPTURED_AMOUNT_MISMATCH_ISSUE,
      details: {
        orderId: recorded.orderId,
        providerPaymentId,
        providerOrderId: input.providerOrderId,
        capturedPaise: captured.amountPaise,
        capturedCurrency: captured.currency,
        ...(captured.feePaise != null ? { providerFeePaise: captured.feePaise } : {}),
        recordedPaymentPaise: recorded.paymentAmountPaise,
        orderTotalPaise: recorded.orderTotalPaise,
        recordedCurrency: recorded.currency,
        severity: 'critical',
        healPolicy: 'manual_review'
      } as Prisma.InputJsonValue
    }
  });
  return true;
}
