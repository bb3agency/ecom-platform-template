import { Prisma } from '@prisma/client';

/**
 * Take the user row's lock for the rest of the transaction, so that changes which must not overlap
 * for one user (refreshing and ending sessions, choosing the default address) run one after the
 * other. Prisma has no API for this lock.
 */
export async function lockUserRow(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
}
