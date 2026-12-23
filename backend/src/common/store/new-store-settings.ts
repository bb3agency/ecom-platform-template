import type { PrismaClient } from '@prisma/client';
import { resolveNotificationRuntimeConfig } from '@common/notifications/notification-runtime-config';
import { resolvePickupPincode } from '@common/shipping/resolve-pickup-pincode';
import { resolveNotifyFlags } from '@config/feature-flags';

const DEFAULT_PICKUP_PINCODE = '500001';

/**
 * Starting values for the store's settings row, for whichever settings page is saved first. Until
 * the row exists, messages follow the server's own switches, so the new row starts with those.
 *
 * @param prisma - The process's client.
 * @returns The columns every new row needs.
 */
export async function newStoreSettingsDefaults(prisma: PrismaClient): Promise<{
  pickupPincode: string;
  notifyEmailEnabled: boolean;
  notifySmsEnabled: boolean;
  notifyWhatsappEnabled: boolean;
}> {
  const [pickupPincode, runtime] = await Promise.all([
    resolvePickupPincode(prisma, { noopFallback: DEFAULT_PICKUP_PINCODE }),
    // The values saved in ops were loaded into the environment at startup.
    resolveNotificationRuntimeConfig(prisma).catch(() => process.env)
  ]);
  const switches = resolveNotifyFlags(runtime);
  return {
    pickupPincode: pickupPincode ?? DEFAULT_PICKUP_PINCODE,
    notifyEmailEnabled: switches.email,
    notifySmsEnabled: switches.sms,
    notifyWhatsappEnabled: switches.whatsapp
  };
}
