import type { Prisma, PrismaClient } from '@prisma/client';

/** Highest charge a merchant can save (Rs 1,00,000): a guard against a mistyped amount. */
export const SELF_DELIVERY_CHARGE_MAX_PAISE = 10_000_000;

/**
 * The flat delivery charge for a NEW order while the platform delivery switch is off and the
 * merchant delivers by its own means (Admin > Settings). 0 = no charge.
 *
 * The customer pays exactly this amount: the notification surcharge that is folded into courier
 * rates is not added, because the merchant chose the figure. A failed read is thrown, never
 * treated as "free", so an outage cannot quietly waive the charge.
 */
export async function resolveSelfDeliveryChargePaise(
  db: Pick<PrismaClient | Prisma.TransactionClient, 'storeSettings'>
): Promise<number> {
  const settings = await db.storeSettings.findUnique({
    where: { singletonKey: 'default' },
    select: { selfDeliveryChargePaise: true }
  });
  return settings?.selfDeliveryChargePaise ?? 0;
}
