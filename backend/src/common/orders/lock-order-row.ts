import type { Prisma } from '@prisma/client';

/**
 * Take the order's row lock for the rest of the transaction. Prisma has no API for it.
 *
 * Every status change (cancel, ship, refund) updates this row, so whichever transaction
 * comes second waits and then sees what the first one did. NO KEY UPDATE conflicts with
 * those updates but not with inserts of child rows. Take it before reading the order.
 */
export async function lockOrderRow(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR NO KEY UPDATE`;
}
