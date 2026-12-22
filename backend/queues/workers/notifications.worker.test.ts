import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { ResendAdapter } from '@modules/notifications/adapters/resend.adapter';
import { Msg91Adapter } from '@modules/notifications/adapters/msg91.adapter';
import { MetaWhatsAppAdapter } from '@modules/notifications/adapters/meta-whatsapp.adapter';

import { createNotificationsWorker } from './notifications.worker';

type NotificationsWorkerDeps = NonNullable<Parameters<typeof createNotificationsWorker>[1]>;
type NotificationsWorkerType = NonNullable<NotificationsWorkerDeps['Worker']>;
type NotificationsPrismaType = NonNullable<NotificationsWorkerDeps['PrismaClient']>;

describe('notifications worker', () => {
  let processor: ((job: { name: string; data: unknown }) => Promise<void>) | undefined;
  const createLog = vi.fn();
  const findStoreSettings = vi.fn();
  const findOpsConfigSecrets = vi.fn();
  const findOpsUsers = vi.fn();
  /** NotificationAcceptance rows, with the table's unique key. */
  const acceptances = new Set<string>();
  const findAdminUsers = vi.fn();

  let sendEmailSpy: ReturnType<typeof vi.spyOn>;
  let sendSmsSpy: ReturnType<typeof vi.spyOn>;
  let sendWhatsappSpy: ReturnType<typeof vi.spyOn>;

  class MockWorker {
    on(): void { /* no-op for tests */ }
    constructor(_name: string, proc: (job: { name: string; data: unknown }) => Promise<void>) {
      processor = proc;
    }
  }

  function MockPrismaClient() {
    return {
      notificationLog: {
        create: createLog
      },
      storeSettings: {
        findUnique: findStoreSettings
      },
      opsConfigSecret: {
        findMany: findOpsConfigSecrets
      },
      notificationAcceptance: {
        findUnique: async ({ where }: { where: { dedupeKey: string } }) =>
          acceptances.has(where.dedupeKey) ? { id: where.dedupeKey } : null,
        create: async ({ data }: { data: { dedupeKey: string } }) => {
          if (acceptances.has(data.dedupeKey)) throw new Error('unique constraint');
          acceptances.add(data.dedupeKey);
        }
      },
      opsUser: {
        findMany: findOpsUsers
      },
      user: {
        findMany: findAdminUsers
      }
    };
  }

  beforeEach(() => {
    processor = undefined;
    createLog.mockReset();
    acceptances.clear();
    findStoreSettings.mockReset();
    findOpsConfigSecrets.mockReset();
    findOpsUsers.mockReset();
    findAdminUsers.mockReset();

    sendEmailSpy = vi.spyOn(ResendAdapter.prototype, 'sendEmail');
    sendSmsSpy = vi.spyOn(Msg91Adapter.prototype, 'sendSms');
    sendWhatsappSpy = vi.spyOn(MetaWhatsAppAdapter.prototype, 'sendWhatsapp');

    process.env.NOTIFY_EMAIL_ENABLED = 'true';
    process.env.NOTIFY_SMS_ENABLED = 'true';
    process.env.NOTIFY_WHATSAPP_ENABLED = 'true';
    process.env.SMS_PROVIDER = 'msg91';
    process.env.RESEND_API_KEY = 'resend-key';
    process.env.MSG91_AUTH_KEY = 'msg91-key';
    process.env.META_WHATSAPP_ACCESS_TOKEN = 'meta-token';
    process.env.META_WHATSAPP_PHONE_NUMBER_ID = '123456789';
    process.env.RESEND_FROM = 'noreply@example.com';
    findStoreSettings.mockResolvedValue(null);
    findOpsConfigSecrets.mockResolvedValue([]);
    findOpsUsers.mockResolvedValue([]);
    findAdminUsers.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('a job that runs again after the provider took the message', () => {
    type RunnableJob = { id: string; timestamp: number; name: string; data: unknown };
    const primary = (over: Partial<RunnableJob> = {}): RunnableJob => ({
      id: '41',
      timestamp: 1_000,
      name: 'send-primary',
      data: { email: 'a@example.com', phone: '9876543210', template: 'OrderConfirmed', data: { orderId: '1' } },
      ...over
    });
    const run = (job: RunnableJob) => processor?.(job);

    beforeEach(() => {
      findStoreSettings.mockResolvedValue({
        notifyEmailEnabled: true,
        notifySmsEnabled: true,
        notifyWhatsappEnabled: true,
        primaryNotificationChannels: { OrderConfirmed: ['EMAIL', 'SMS', 'WHATSAPP'] },
        storeName: 'Test Store',
        smsTemplates: null
      });
      for (const spy of [sendEmailSpy, sendSmsSpy, sendWhatsappSpy]) {
        (spy as import('vitest').Mock).mockResolvedValue({ messageId: 'm1', providerPayload: {} });
      }
      createNotificationsWorker({}, {
        Worker: MockWorker as unknown as NotificationsWorkerType,
        PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
      });
    });

    it.each(['send-sms', 'send-whatsapp'])('%s is not sent or billed twice', async (name) => {
      const job = primary({ name, data: { phone: '9876543210', template: 'OrderConfirmed', data: { orderId: '1' } } });
      await run(job);
      await run(job);
      expect(name === 'send-sms' ? sendSmsSpy : sendWhatsappSpy).toHaveBeenCalledTimes(1);
    });

    it('names an unnamed store in words a customer can read, never a config marker', async () => {
      findStoreSettings.mockResolvedValue({ notifySmsEnabled: true, notifyWhatsappEnabled: true, storeName: ' ' });
      const data = { phone: '9876543210', template: 'OrderConfirmed', data: { orderId: '1' } };
      await run(primary({ id: '51', name: 'send-sms', data }));
      await run(primary({ id: '52', name: 'send-whatsapp', data }));
      for (const spy of [sendSmsSpy, sendWhatsappSpy]) {
        expect(spy).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ storeName: 'Our Store' }) })
        );
      }
    });

    it('sends only the channels the first run did not get to', async () => {
      (sendSmsSpy as import('vitest').Mock).mockRejectedValueOnce(new Error('down'));
      await run(primary());
      await run(primary());
      expect(sendEmailSpy).toHaveBeenCalledTimes(1);
      expect(sendWhatsappSpy).toHaveBeenCalledTimes(1);
      expect(sendSmsSpy).toHaveBeenCalledTimes(2);
    });

    it('still sends a new job that got the same id after a Redis flush', async () => {
      await run(primary());
      await run(primary({ timestamp: 2_000 }));
      expect(sendSmsSpy).toHaveBeenCalledTimes(2);
    });
  });

  it('routes send-primary using DB primaryNotificationChannels mapping', async () => {
    findStoreSettings.mockResolvedValue({
      notifyEmailEnabled: true,
      notifySmsEnabled: true,
      notifyWhatsappEnabled: true,
      primaryNotificationChannels: { OrderConfirmed: 'EMAIL' },
      storeName: 'Test Store',
      smsTemplates: null
    });
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });
    (sendEmailSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'email_primary_1', providerPayload: {} });

    await processor?.({
      name: 'send-primary',
      data: {
        email: 'primary@example.com',
        phone: '9876543210',
        template: 'OrderConfirmed',
        data: { orderId: '1' }
      }
    });

    expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    expect(sendSmsSpy).not.toHaveBeenCalled();
    expect(sendWhatsappSpy).not.toHaveBeenCalled();
    expect(createLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        channel: 'EMAIL',
        recipient: 'primary@example.com',
        template: 'OrderConfirmed',
        status: 'SENT'
      })
    });
  });

  it('routes send-primary to SMS when store primary channel mapping is SMS', async () => {
    findStoreSettings.mockResolvedValue({
      notifyEmailEnabled: true,
      notifySmsEnabled: true,
      notifyWhatsappEnabled: true,
      primaryNotificationChannels: { OrderConfirmed: 'SMS' },
      storeName: 'Test Store',
      smsTemplates: null
    });
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });
    (sendSmsSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'sms_primary_1', providerPayload: {} });

    await processor?.({
      name: 'send-primary',
      data: {
        email: 'primary@example.com',
        phone: '9876543210',
        template: 'OrderConfirmed',
        data: { orderId: '1' }
      }
    });

    expect(sendSmsSpy).toHaveBeenCalledTimes(1);
    expect(sendEmailSpy).not.toHaveBeenCalled();
  });

  it('fans send-primary out to EVERY configured channel (email + WhatsApp) when the mapping is an array', async () => {
    findStoreSettings.mockResolvedValue({
      notifyEmailEnabled: true,
      notifySmsEnabled: true,
      notifyWhatsappEnabled: true,
      primaryNotificationChannels: { OrderConfirmed: ['EMAIL', 'WHATSAPP'] },
      storeName: 'Test Store',
      smsTemplates: null
    });
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });
    (sendEmailSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'email_multi', providerPayload: {} });
    (sendWhatsappSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'wa_multi', providerPayload: {} });

    await processor?.({
      name: 'send-primary',
      data: {
        email: 'primary@example.com',
        phone: '9876543210',
        template: 'OrderConfirmed',
        data: { orderId: '1' }
      }
    });

    expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    expect(sendWhatsappSpy).toHaveBeenCalledTimes(1);
    expect(sendSmsSpy).not.toHaveBeenCalled();
  });

  it('falls back to EMAIL for send-primary when the only configured channel (WhatsApp) is turned off', async () => {
    findStoreSettings.mockResolvedValue({
      notifyEmailEnabled: true,
      notifySmsEnabled: false,
      notifyWhatsappEnabled: false, // WhatsApp off
      primaryNotificationChannels: { OrderConfirmed: ['WHATSAPP'] },
      storeName: 'Test Store',
      smsTemplates: null
    });
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });
    (sendEmailSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'email_fallback', providerPayload: {} });

    await processor?.({
      name: 'send-primary',
      data: {
        email: 'customer@example.com',
        phone: '9876543210',
        template: 'OrderConfirmed',
        data: { orderId: '1' }
      }
    });

    expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    expect(sendWhatsappSpy).not.toHaveBeenCalled();
    expect(sendSmsSpy).not.toHaveBeenCalled();
  });

  it('throws on send-email when RESEND_FROM is missing so BullMQ can retry', async () => {
    delete process.env.RESEND_FROM;
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });

    await expect(
      processor?.({
        name: 'send-email',
        data: { to: 'test@example.com', template: 'OrderConfirmed', data: { orderId: '1' } }
      })
    ).rejects.toThrow('Email notifications disabled or Resend credentials missing');

    expect(sendEmailSpy).not.toHaveBeenCalled();
  });

  it('logs sent email notification on provider success', async () => {
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });
    (sendEmailSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'email_1', providerPayload: {} });

    await processor?.({
      name: 'send-email',
      data: { to: 'test@example.com', template: 'OrderConfirmed', data: { orderId: '1' } }
    });

    expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    expect(createLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        channel: 'EMAIL',
        recipient: 'test@example.com',
        template: 'OrderConfirmed',
        status: 'SENT',
        provider: 'resend',
        providerMessageId: 'email_1'
      })
    });
  });

  it('throws on send-email provider failure so BullMQ can retry', async () => {
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });
    (sendEmailSpy as import('vitest').Mock).mockRejectedValue(new Error('resend timeout'));

    await expect(
      processor?.({
        name: 'send-email',
        data: { to: 'test@example.com', template: 'OrderConfirmed', data: { orderId: '1' } }
      })
    ).rejects.toThrow('resend timeout');

    expect(createLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        channel: 'EMAIL',
        recipient: 'test@example.com',
        template: 'OrderConfirmed',
        status: 'FAILED',
        provider: 'resend'
      })
    });
  });

  it('logs failed sms notification and throws so BullMQ can retry', async () => {
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });
    (sendSmsSpy as import('vitest').Mock).mockRejectedValue(new Error('provider timeout'));

    await expect(
      processor?.({
        name: 'send-sms',
        data: { phone: '9876543210', template: 'OutForDelivery', data: {} }
      })
    ).rejects.toThrow('provider timeout');

    expect(sendSmsSpy).toHaveBeenCalledWith({
      phone: '9876543210',
      template: 'OutForDelivery',
      data: {
        storeName: expect.any(String)
      }
    });

    expect(createLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        channel: 'SMS',
        recipient: '9876543210',
        template: 'OutForDelivery',
        status: 'FAILED',
        provider: 'msg91'
      })
    });
  });

  it('logs failed sms with fast2sms provider when credentials missing', async () => {
    process.env.SMS_PROVIDER = 'fast2sms';
    process.env.FAST2SMS_API_KEY = '';
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });

    await expect(
      processor?.({
        name: 'send-sms',
        data: { phone: '9876543210', template: 'OutForDelivery', data: {} }
      })
    ).rejects.toThrow('SMS notifications disabled or provider credentials missing');

    expect(sendSmsSpy).not.toHaveBeenCalled();
    expect(createLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        channel: 'SMS',
        recipient: '9876543210',
        template: 'OutForDelivery',
        status: 'FAILED',
        provider: 'fast2sms',
        errorMessage: 'SMS notifications disabled or provider credentials missing'
      })
    });
  });

  it('logs sent whatsapp notification on provider success', async () => {
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });
    (sendWhatsappSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'wa_1', providerPayload: {} });

    await processor?.({
      name: 'send-whatsapp',
      data: { phone: '9876543210', template: 'OutForDelivery', data: { orderNumber: 'ORD-1' } }
    });

    expect(sendWhatsappSpy).toHaveBeenCalledTimes(1);
    expect(createLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        channel: 'WHATSAPP',
        recipient: '9876543210',
        template: 'OutForDelivery',
        status: 'SENT',
        provider: 'meta-whatsapp',
        providerMessageId: 'wa_1'
      })
    });
  });

  it('logs failed whatsapp when channel disabled', async () => {
    process.env.NOTIFY_WHATSAPP_ENABLED = 'false';
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });

    await expect(
      processor?.({
        name: 'send-whatsapp',
        data: { phone: '9876543210', template: 'OutForDelivery', data: {} }
      })
    ).rejects.toThrow('WhatsApp notifications disabled or Meta WhatsApp credentials missing');

    expect(sendWhatsappSpy).not.toHaveBeenCalled();
    expect(createLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        channel: 'WHATSAPP',
        recipient: '9876543210',
        template: 'OutForDelivery',
        status: 'FAILED',
        provider: 'meta-whatsapp'
      })
    });
  });
  describe('be-rel-09: no duplicate sends after the provider accepted', () => {
    function boot() {
      createNotificationsWorker({}, {
        Worker: MockWorker as unknown as NotificationsWorkerType,
        PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
      });
    }

    it('does not fail (and so does not retry/re-send) when only the SENT log write fails', async () => {
      boot();
      (sendEmailSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'em_1', providerPayload: {} });
      createLog.mockRejectedValueOnce(new Error('too many clients already'));

      await expect(
        processor?.({ name: 'send-email', data: { to: 'c@example.com', template: 'OrderConfirmed', data: {} } })
      ).resolves.toBeUndefined();

      expect(sendEmailSpy).toHaveBeenCalledTimes(1);
      // No bogus FAILED row for a message the provider accepted.
      expect(createLog).toHaveBeenCalledTimes(1);
      expect(createLog).not.toHaveBeenCalledWith({ data: expect.objectContaining({ status: 'FAILED' }) });
    });

    it('does not fail a WhatsApp delivery when only the SENT log write fails', async () => {
      boot();
      (sendWhatsappSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'wa_1', providerPayload: {} });
      createLog.mockRejectedValueOnce(new Error('connection reset'));

      await expect(
        processor?.({ name: 'send-whatsapp', data: { phone: '9876543210', template: 'OrderConfirmed', data: {} } })
      ).resolves.toBeUndefined();
      expect(sendWhatsappSpy).toHaveBeenCalledTimes(1);
    });

    it('passes a per-job idempotency key to the email provider', async () => {
      boot();
      (sendEmailSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'em_2', providerPayload: {} });

      await processor?.({
        name: 'send-email',
        id: 'job_42',
        data: { to: 'c@example.com', template: 'OrderConfirmed', data: {} }
      } as { name: string; data: unknown });

      expect(sendEmailSpy).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'c@example.com', idempotencyKey: 'notifications:job_42:email' })
      );
    });
  });
});
