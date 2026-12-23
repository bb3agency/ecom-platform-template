import type { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaWhatsAppAdapter } from '@modules/notifications/adapters/meta-whatsapp.adapter';
import { Msg91Adapter } from '@modules/notifications/adapters/msg91.adapter';
import { ResendAdapter } from '@modules/notifications/adapters/resend.adapter';
import { createNotificationsWorker } from '../../../queues/workers/notifications.worker';
import { whyMessageCannotReachCustomer } from './customer-message-reach';

type Processor = (job: { id: string; timestamp: number; name: string; data: unknown }) => Promise<void>;

const RUNTIME = {
  RESEND_API_KEY: 'k',
  RESEND_FROM: 'shop@test.local',
  SMS_PROVIDER: 'msg91',
  MSG91_AUTH_KEY: 'k',
  META_WHATSAPP_ACCESS_TOKEN: 'k',
  META_WHATSAPP_PHONE_NUMBER_ID: '1'
};
const customers = {
  both: { email: 'a@test.local', phone: '9876543210' },
  phoneOnly: { email: null, phone: '9876543210' },
  emailOnly: { email: 'a@test.local', phone: null }
};

function database(settings: Record<string, unknown> | null): PrismaClient {
  return {
    storeSettings: { findUnique: async () => settings },
    order: { findUnique: async () => ({ status: 'PROCESSING' }) },
    opsConfigSecret: { findMany: async () => [] },
    notificationLog: { create: async () => ({}) },
    notificationAcceptance: { findUnique: async () => null, create: async () => ({}) },
    user: { findMany: async () => [] },
    opsUser: { findMany: async () => [] }
  } as unknown as PrismaClient;
}

describe('whether a message can reach a customer', () => {
  const sent: string[] = [];
  beforeEach(() => {
    for (const [key, value] of Object.entries(RUNTIME)) vi.stubEnv(key, value);
    const answer = (channel: string) => async () => {
      sent.push(channel);
      return { messageId: 'm', providerPayload: {} };
    };
    vi.spyOn(ResendAdapter.prototype, 'sendEmail').mockImplementation(answer('EMAIL'));
    vi.spyOn(Msg91Adapter.prototype, 'sendSms').mockImplementation(answer('SMS'));
    vi.spyOn(MetaWhatsAppAdapter.prototype, 'sendWhatsapp').mockImplementation(answer('WHATSAPP'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const workerSends = async (prisma: PrismaClient, template: string, customer: { email: string | null; phone: string | null }) => {
    let processor: Processor | undefined;
    class CapturingWorker {
      constructor(_queue: string, run: Processor) {
        processor = run;
      }
      on() {
        return this;
      }
    }
    createNotificationsWorker({}, { Worker: CapturingWorker as never, prisma });
    sent.length = 0;
    await processor!({
      id: 'j1',
      timestamp: 1,
      name: 'send-primary',
      data: {
        template,
        data: { orderId: 'o1' },
        ...(customer.email ? { email: customer.email } : {}),
        ...(customer.phone ? { phone: customer.phone } : {})
      }
    }).catch(() => undefined);
    return sent.length > 0;
  };

  it('answers exactly as the notifications worker acts, for every choice, switch and customer', async () => {
    const choices = [undefined, 'SMS', [], ['EMAIL'], ['SMS'], ['WHATSAPP'], ['EMAIL', 'WHATSAPP'], ['SMS', 'WHATSAPP']];
    for (const choice of choices) {
      for (let bits = 0; bits < 8; bits += 1) {
        const prisma = database({
          notifyEmailEnabled: Boolean(bits & 1),
          notifySmsEnabled: Boolean(bits & 2),
          notifyWhatsappEnabled: Boolean(bits & 4),
          primaryNotificationChannels: choice === undefined ? null : { OrderShipped: choice }
        });
        for (const [who, customer] of Object.entries(customers)) {
          const reachable = (await whyMessageCannotReachCustomer(prisma, 'OrderShipped', customer)) === null;
          expect({ choice, bits, who, reachable }).toEqual({
            choice,
            bits,
            who,
            reachable: await workerSends(prisma, 'OrderShipped', customer)
          });
        }
      }
    }
  });

  it.each(Object.keys(RUNTIME).filter((key) => key !== 'SMS_PROVIDER'))('agrees with the worker when %s is not set', async (key) => {
    vi.stubEnv(key, '');
    const prisma = database({
      notifyEmailEnabled: true,
      notifySmsEnabled: true,
      notifyWhatsappEnabled: true,
      primaryNotificationChannels: { OrderShipped: 'SMS', OrderDelivered: 'WHATSAPP' }
    });
    for (const template of ['OrderConfirmed', 'OrderShipped', 'OrderDelivered']) {
      for (const customer of Object.values(customers)) {
        const reachable = (await whyMessageCannotReachCustomer(prisma, template, customer)) === null;
        expect({ template, customer, reachable }).toEqual({
          template,
          customer,
          reachable: await workerSends(prisma, template, customer)
        });
      }
    }
  });

  it("follows the choice for 'Out for delivery' when the store delivers itself", async () => {
    const prisma = database({
      notifyEmailEnabled: true,
      notifySmsEnabled: true,
      notifyWhatsappEnabled: false,
      primaryNotificationChannels: { OutForDelivery: ['SMS'], LocalOrderOutForDelivery: ['EMAIL'] }
    });
    expect(await workerSends(prisma, 'LocalOrderOutForDelivery', customers.phoneOnly)).toBe(true);
    expect(await whyMessageCannotReachCustomer(prisma, 'LocalOrderOutForDelivery', customers.phoneOnly)).toBeNull();
    expect(await whyMessageCannotReachCustomer(prisma, 'LocalOrderOutForDelivery', customers.emailOnly)).toBe(
      'Nothing was sent: this message goes by SMS, and the customer has no phone number.'
    );
  });

  it('says so when nothing is switched on', async () => {
    const prisma = database({ notifyEmailEnabled: false, notifySmsEnabled: false, notifyWhatsappEnabled: false });
    expect(await whyMessageCannotReachCustomer(prisma, 'OrderShipped', customers.both)).toBe(
      'Nothing was sent: no channel chosen for this message is switched on and set up. Check the notification settings.'
    );
  });
});
