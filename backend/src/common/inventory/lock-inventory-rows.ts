import { Prisma } from '@prisma/client';

/**
 * Take the stock rows' locks for the rest of the transaction, in variant order, which is also the
 * order `applyStockMovements` uses, so two transactions can never wait for each other. Take ALL the
 * variants a transaction will reserve in one call, before working out what is available: whoever
 * comes second then sees the holds the first one made. Prisma has no API for this lock.
 */
export async function lockInventoryRows(
  tx: Prisma.TransactionClient,
  variantIds: ReadonlyArray<string>
): Promise<void> {
  if (variantIds.length === 0) return;
  await tx.$queryRaw`
    SELECT "variantId" FROM "Inventory"
    WHERE "variantId" IN (${Prisma.join([...new Set(variantIds)])})
    ORDER BY "variantId"
    FOR NO KEY UPDATE`;
}
