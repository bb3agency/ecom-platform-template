import type { PrismaClient } from '@prisma/client';
import { expect, it, vi } from 'vitest';
import { reportSoldStockShortage } from './sold-stock-shortage';

it('tells the staff about a sale without stock at the next try when the first alert could not be sent, then once', async () => {
  const issues: unknown[] = [];
  const prisma = {
    reconciliationIssue: {
      findFirst: async () => issues[0] ?? null,
      create: async (args: unknown) => void issues.push(args)
    }
  } as unknown as PrismaClient;
  const alert = vi.fn().mockResolvedValueOnce('failed').mockResolvedValue('sent');
  const report = () =>
    reportSoldStockShortage({
      prisma,
      alert,
      orderId: 'order_1',
      orderNumber: 'ORD-1',
      orderStatus: 'SHIPPED',
      reason: 'SKU-1: 0 left'
    });

  await report();
  expect(issues).toHaveLength(0);
  await report();
  await report();
  expect(alert).toHaveBeenCalledTimes(2);
  expect(issues).toHaveLength(1);
});
