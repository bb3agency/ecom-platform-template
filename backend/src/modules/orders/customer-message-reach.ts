import type { PrismaClient } from '@prisma/client';
import { resolveNotificationRuntimeConfig } from '@common/notifications/notification-runtime-config';
import { resolveNotifyFlags } from '@config/feature-flags';

type Channel = 'EMAIL' | 'SMS' | 'WHATSAPP';

const CHANNEL_LABELS: Record<Channel, string> = { EMAIL: 'email', SMS: 'SMS', WHATSAPP: 'WhatsApp' };
const isChannel = (value: string): value is Channel => value in CHANNEL_LABELS;

/**
 * Why a message cannot reach this customer on the channels the store chose for it, in words for
 * the merchant, or null when it can. It follows the `send-primary` job of the notifications worker:
 * chosen channels that are switched off or not set up are left out, email takes over when none is
 * left, and a channel the customer has no address for is skipped.
 */
export async function whyMessageCannotReachCustomer(
  prisma: PrismaClient,
  template: string,
  customer: { email: string | null; phone: string | null }
): Promise<string | null> {
  const runtime = await resolveNotificationRuntimeConfig(prisma);
  const settings = await prisma.storeSettings.findUnique({
    where: { singletonKey: 'default' },
    select: {
      notifyEmailEnabled: true,
      notifySmsEnabled: true,
      notifyWhatsappEnabled: true,
      primaryNotificationChannels: true
    }
  });
  const switches = resolveNotifyFlags(runtime);
  const has = (key: string) => Boolean(runtime[key]?.trim());
  const smsProvider = (runtime.SMS_PROVIDER ?? 'msg91').trim().toLowerCase();
  const smsReady =
    (smsProvider === 'msg91' && has('MSG91_AUTH_KEY')) || (smsProvider === 'fast2sms' && has('FAST2SMS_API_KEY'));
  const ready: Record<Channel, boolean> = {
    EMAIL: (settings?.notifyEmailEnabled ?? switches.email) && has('RESEND_API_KEY') && has('RESEND_FROM'),
    SMS: (settings?.notifySmsEnabled ?? switches.sms) && smsReady,
    WHATSAPP:
      (settings?.notifyWhatsappEnabled ?? switches.whatsapp) &&
      has('META_WHATSAPP_ACCESS_TOKEN') &&
      has('META_WHATSAPP_PHONE_NUMBER_ID')
  };

  const stored = settings?.primaryNotificationChannels as Record<string, unknown> | null | undefined;
  // The store chooses once for "Out for delivery"; its own deliveries follow that choice.
  const choice = stored?.[template === 'LocalOrderOutForDelivery' ? 'OutForDelivery' : template];
  const chosen = [choice].flat().map((value) => String(value).trim().toUpperCase()).filter(isChannel);
  const usable = (chosen.length > 0 ? chosen : (['EMAIL'] as const)).filter((channel) => ready[channel]);
  const channels: Channel[] = usable.length > 0 ? usable : ready.EMAIL ? ['EMAIL'] : [];

  if (channels.length === 0) {
    return 'Nothing was sent: no channel chosen for this message is switched on and set up. Check the notification settings.';
  }
  if (channels.some((channel) => Boolean((channel === 'EMAIL' ? customer.email : customer.phone)?.trim()))) {
    return null;
  }
  const missing = [...new Set(channels.map((channel) => (channel === 'EMAIL' ? 'email address' : 'phone number')))];
  const sentBy = [...new Set(channels)].map((channel) => CHANNEL_LABELS[channel]);
  return `Nothing was sent: this message goes by ${sentBy.join(' and ')}, and the customer has no ${missing.join(' or ')}.`;
}
