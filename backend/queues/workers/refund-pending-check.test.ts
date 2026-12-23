import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { REFUND_PENDING_TOO_LONG_ISSUE, checkLongPendingRefunds } from './refund-pending-check';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-20T00:00:00Z');

type Row = { id: string; orderId: string; status: string; refundPendingAmountPaise: number; updatedAt: Date };
type Issue = { id: string; aggregateRef: string; isResolved: boolean; detectedAt: Date };

describe('checkLongPendingRefunds', () => {
  let payments: Row[];
  let issues: Issue[];
  const paymentWrite = vi.fn();
  const alert = vi.fn().mockResolvedValue('sent');

  // Applies the filters this check uses, so the test states what is found and not how.
  const prisma = {
    payment: {
      findMany: async ({ where }: { where: { orderId?: { in: string[] }; status: { in: string[] }; updatedAt?: { lt: Date } } }) =>
        payments
          .filter(
            (row) =>
              row.refundPendingAmountPaise > 0 &&
              where.status.in.includes(row.status) &&
              (!where.updatedAt || row.updatedAt < where.updatedAt.lt) &&
              (!where.orderId || where.orderId.in.includes(row.orderId))
          )
          .map((row) => ({ ...row, providerPaymentId: 'pay_1', order: { orderNumber: `ORD-${row.orderId}` } })),
      update: paymentWrite,
      updateMany: paymentWrite
    },
    reconciliationIssue: {
      findFirst: async ({ where }: { where: { aggregateRef: string; OR: [unknown, { detectedAt: { gte: Date } }] } }) =>
        issues.find(
          (issue) =>
            issue.aggregateRef === where.aggregateRef &&
            (!issue.isResolved || issue.detectedAt >= where.OR[1].detectedAt.gte)
        ) ?? null,
      findMany: async () => issues.filter((issue) => !issue.isResolved),
      create: async ({ data }: { data: { aggregateRef: string } }) => {
        issues.push({ id: `issue_${issues.length}`, ...data, isResolved: false, detectedAt: new Date(NOW) });
      },
      updateMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        for (const issue of issues) if (where.id.in.includes(issue.id)) issue.isResolved = true;
      }
    }
  } as unknown as PrismaClient;
  const run = () => checkLongPendingRefunds({ prisma, alert, nowMs: NOW });

  beforeEach(() => {
    issues = [];
    alert.mockClear();
    payments = [
      { id: 'p1', orderId: 'o1', status: 'CAPTURED', refundPendingAmountPaise: 5000, updatedAt: new Date(NOW - 6 * DAY_MS) }
    ];
  });

  it('opens one issue and sends one alert for a refund that has not moved for days, and changes no money', async () => {
    await run();
    await run();

    expect(issues).toHaveLength(1);
    expect(issues[0]!.aggregateRef).toBe(`o1:${REFUND_PENDING_TOO_LONG_ISSUE}`);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining('5000 paise') }));
    expect(paymentWrite).not.toHaveBeenCalled();
  });

  it('sends the alert again in the next run when it could not be sent', async () => {
    alert.mockResolvedValueOnce('failed');
    await run();
    expect(issues).toHaveLength(0);
    await run();
    await run();
    expect(alert).toHaveBeenCalledTimes(2);
    expect(issues).toHaveLength(1);
  });

  it.each([
    ['still within the usual time', { updatedAt: new Date(NOW - 2 * DAY_MS) }],
    ['with nothing pending', { refundPendingAmountPaise: 0 }],
    ['already refunded in full', { status: 'REFUNDED' }]
  ])('says nothing about a payment %s', async (_label, change) => {
    Object.assign(payments[0]!, change);
    await run();
    expect(issues).toHaveLength(0);
  });

  it('closes the issue once the refund has settled', async () => {
    await run();
    payments[0]!.refundPendingAmountPaise = 0;
    await run();
    expect(issues[0]!.isResolved).toBe(true);
  });

  it('does not open it again after a person closed it, unless the refund moved and got stuck once more', async () => {
    await run();
    issues[0]!.isResolved = true;
    await run();
    expect(issues).toHaveLength(1);

    issues[0]!.detectedAt = new Date(NOW - 20 * DAY_MS);
    await run();
    expect(issues).toHaveLength(2);
  });
});
