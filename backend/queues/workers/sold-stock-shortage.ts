import type { Prisma, PrismaClient } from '@prisma/client';
import type { sendTechnicalFailureAlert } from '../../src/modules/notifications/notification-failure-alert';

/**
 * An order left the store before its side effects ran, and the stock count is now too low
 * to record the sale. The goods are gone, so the order cannot be cancelled for it, and the
 * count must not go negative: a person corrects the count and the hourly lifecycle check
 * runs the side effects again.
 */
export const SOLD_STOCK_NOT_DEDUCTED_ISSUE = 'SOLD_STOCK_NOT_DEDUCTED';

export function soldStockIssueRef(orderId: string): string {
  return `${orderId}:${SOLD_STOCK_NOT_DEDUCTED_ISSUE}`;
}

/** One issue and one alert per order, however often the side effects are retried. */
export async function reportSoldStockShortage(input: {
  prisma: PrismaClient;
  alert: typeof sendTechnicalFailureAlert;
  orderId: string;
  orderNumber: string;
  orderStatus: string;
  reason: string;
}): Promise<void> {
  const { prisma, orderId, orderNumber, orderStatus, reason } = input;
  const aggregateRef = soldStockIssueRef(orderId);
  const known = await prisma.reconciliationIssue.findFirst({
    where: { aggregateRef, issueType: SOLD_STOCK_NOT_DEDUCTED_ISSUE },
    select: { id: true }
  });
  if (known) {
    return;
  }
  const result = await input.alert({
    prisma,
    template: 'SoldStockNotDeducted',
    channel: 'UNKNOWN',
    recipient: orderId,
    errorMessage: `Order ${orderNumber} is already ${orderStatus}, but its stock was never deducted and the stock count is now too low to do it (${reason}). The order was kept. Correct the stock count of its products so the sale can be recorded; the hourly check then finishes the order (stock, confirmation message, invoice).`,
    failureStage: 'CORE_LOGIC',
    domain: 'orders',
    component: 'sold-stock-shortage',
    queueName: 'order-processing',
    terminalFailure: false
  });
  // An issue on record is not mailed again, so the next try has to find it new.
  if (result === 'failed') return;
  await prisma.reconciliationIssue.create({
    data: {
      aggregateRef,
      issueType: SOLD_STOCK_NOT_DEDUCTED_ISSUE,
      details: {
        orderId,
        orderNumber,
        orderStatus,
        reason,
        severity: 'critical',
        healPolicy: 'manual_review'
      } as Prisma.InputJsonValue
    }
  });
}
