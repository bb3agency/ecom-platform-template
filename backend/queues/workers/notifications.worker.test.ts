import { UnrecoverableError } from 'bullmq';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { ResendAdapter } from '@modules/notifications/adapters/resend.adapter';
import { Msg91Adapter } from '@modules/notifications/adapters/msg91.adapter';
import { MetaWhatsAppAdapter } from '@modules/notifications/adapters/meta-whatsapp.adapter';

import * as alertModule from '@modules/notifications/notification-failure-alert';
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
  /** The order a message is about. */
  const findOrder = vi.fn();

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
      },
      order: {
        findUnique: findOrder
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
    findOrder.mockReset();
    findOrder.mockResolvedValue(null);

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
    const run = (job: RunnableJob) => processor?.({ ...job, updateData: async () => undefined } as never);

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
      await expect(run(primary())).rejects.toThrow('down');
      await run(primary());
      expect(sendEmailSpy).toHaveBeenCalledTimes(1);
      expect(sendWhatsappSpy).toHaveBeenCalledTimes(1);
      expect(sendSmsSpy).toHaveBeenCalledTimes(2);
    });

    it.each(['EMAIL', 'SMS', 'WHATSAPP'])(
      'fails the job for a retry when only %s fails, and the retry sends only that channel',
      async (failing) => {
        const spies = { EMAIL: sendEmailSpy, SMS: sendSmsSpy, WHATSAPP: sendWhatsappSpy };
        (spies[failing as keyof typeof spies] as import('vitest').Mock).mockRejectedValueOnce(new Error('provider 503'));

        await expect(run(primary())).rejects.toThrow('provider 503');
        for (const spy of Object.values(spies)) expect(spy).toHaveBeenCalledTimes(1);

        await run(primary());
        for (const [channel, spy] of Object.entries(spies)) {
          expect(spy, channel).toHaveBeenCalledTimes(channel === failing ? 2 : 1);
        }
      }
    );

    it('a failure that cannot be retried does not hide one that can', async () => {
      (sendEmailSpy as import('vitest').Mock).mockRejectedValueOnce(new UnrecoverableError('rejected for good'));
      (sendWhatsappSpy as import('vitest').Mock).mockRejectedValueOnce(new Error('provider 503'));
      await expect(run(primary())).rejects.toThrow('provider 503');

      (sendEmailSpy as import('vitest').Mock).mockRejectedValueOnce(new UnrecoverableError('rejected for good'));
      await expect(run(primary({ id: '42' }))).rejects.toBeInstanceOf(UnrecoverableError);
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

  // Saved settings hold an EMAIL entry for every template the store owner was never asked about.
  it("sends a local delivery by the store's \"Out for delivery\" choice", async () => {
    findStoreSettings.mockResolvedValue({
      notifyEmailEnabled: true,
      notifySmsEnabled: true,
      notifyWhatsappEnabled: true,
      primaryNotificationChannels: { OutForDelivery: ['SMS'], LocalOrderOutForDelivery: ['EMAIL'] },
      storeName: 'Test Store',
      smsTemplates: null
    });
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });
    (sendSmsSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'sms_local_1', providerPayload: {} });

    await processor?.({
      name: 'send-primary',
      data: { email: 'primary@example.com', phone: '9876543210', template: 'LocalOrderOutForDelivery', data: { orderId: '1' } }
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

  describe('customer messages the store has switched off', () => {
    const sendPrimary = async (settings: Record<string, unknown>) => {
      const alert = vi.spyOn(alertModule, 'sendNotificationFailureAlert').mockResolvedValue(undefined);
      findStoreSettings.mockResolvedValue({ storeName: 'Test Store', smsTemplates: null, ...settings });
      createNotificationsWorker({}, {
        Worker: MockWorker as unknown as NotificationsWorkerType,
        PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
      });
      const outcome = await processor?.({
        name: 'send-primary',
        data: { email: 'customer@example.com', phone: '9876543210', template: 'OrderConfirmed', data: { orderId: '1' } }
      }).then(() => 'done', (error: unknown) => error);
      return { outcome, alert };
    };

    it.each([
      ['every switch off', {}, null],
      ['the only chosen channel and email off', { notifyWhatsappEnabled: true }, { OrderConfirmed: ['SMS'] }]
    ])('are logged as skipped, without a failed job or an alert: %s', async (_label, on, primaryNotificationChannels) => {
      const { outcome, alert } = await sendPrimary({
        notifyEmailEnabled: false,
        notifySmsEnabled: false,
        notifyWhatsappEnabled: false,
        primaryNotificationChannels,
        ...on
      });
      expect(outcome).toBe('done');
      expect(alert).not.toHaveBeenCalled();
      expect(createLog.mock.calls).toEqual([
        [{ data: expect.objectContaining({ template: 'OrderConfirmed', errorMessage: expect.stringContaining('notification skipped') }) }]
      ]);
      for (const spy of [sendEmailSpy, sendSmsSpy, sendWhatsappSpy]) expect(spy).not.toHaveBeenCalled();
    });

    it('still fail and alert when a switched-on channel has no login', async () => {
      delete process.env.META_WHATSAPP_ACCESS_TOKEN;
      const { outcome, alert } = await sendPrimary({
        notifyEmailEnabled: false,
        notifySmsEnabled: false,
        notifyWhatsappEnabled: true,
        primaryNotificationChannels: { OrderConfirmed: ['EMAIL', 'WHATSAPP'] }
      });
      expect(outcome).toBeInstanceOf(UnrecoverableError);
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert).toHaveBeenCalledWith(expect.objectContaining({ channel: 'WHATSAPP' }));
    });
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

  describe('with the Email switch turned off in the store settings', () => {
    const sendEmail = (template: string) =>
      processor?.({ name: 'send-email', data: { to: 'person@example.com', template, data: { code: '123456' } } });

    beforeEach(() => {
      findStoreSettings.mockResolvedValue({ notifyEmailEnabled: false, primaryNotificationChannels: null });
      (sendEmailSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'm1', providerPayload: {} });
      createNotificationsWorker({}, {
        Worker: MockWorker as unknown as NotificationsWorkerType,
        PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
      });
    });

    it.each([
      'OtpVerification',
      'CustomerOtpVerification',
      'OpsActionOtp',
      'OpsInviteSetup',
      'AdminInviteSetup',
      'PasswordReset'
    ])('still sends %s, which people need to sign in', async (template) => {
      await sendEmail(template);
      expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    });

    it.each(['OrderConfirmed', 'OrderCancelled', 'AdminNewOrder'])('does not send %s', async (template) => {
      await expect(sendEmail(template)).rejects.toBeInstanceOf(UnrecoverableError);
      expect(sendEmailSpy).not.toHaveBeenCalled();
    });

    it('still refuses a sign-in code when there is no Resend key', async () => {
      delete process.env.RESEND_API_KEY;
      await expect(sendEmail('OpsActionOtp')).rejects.toBeInstanceOf(UnrecoverableError);
      expect(sendEmailSpy).not.toHaveBeenCalled();
    });
  });

  describe('the store name in emails', () => {
    const jobs = {
      'send-email': { to: 'a@example.com', template: 'OrderConfirmed' },
      'send-primary': { email: 'a@example.com', template: 'OrderConfirmed' }
    };
    const emailDataOf = async (name: keyof typeof jobs, storeName: string | null, data: Record<string, unknown>) => {
      findStoreSettings.mockResolvedValue({ notifyEmailEnabled: true, storeName, smsTemplates: null });
      (sendEmailSpy as import('vitest').Mock).mockResolvedValue({ messageId: 'm1', providerPayload: {} });
      createNotificationsWorker({}, {
        Worker: MockWorker as unknown as NotificationsWorkerType,
        PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
      });
      await processor?.({ name, data: { ...jobs[name], data } });
      expect(sendEmailSpy).toHaveBeenCalledTimes(1);
      const [sent] = (sendEmailSpy as import('vitest').Mock).mock.calls[0] as [{ data: unknown }];
      return sent.data;
    };

    it.each(['send-email', 'send-primary'] as const)('%s passes the saved name on', async (name) => {
      expect(await emailDataOf(name, ' Acme Shop ', { orderId: '1' })).toEqual({ orderId: '1', storeName: 'Acme Shop' });
    });

    it.each(['send-email', 'send-primary'] as const)('%s uses the name saved now, not the one queued', async (name) => {
      expect(await emailDataOf(name, 'New Name', { storeName: 'Old Name' })).toEqual({ storeName: 'New Name' });
    });

    // The templates have their own name for the store. A blank one would hide it.
    it.each(['send-email', 'send-primary'] as const)('%s adds no blank name', async (name) => {
      expect(await emailDataOf(name, ' ', { orderId: '1' })).toEqual({ orderId: '1' });
    });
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

  describe('an address the mail service refuses', () => {
    const refuse = (status: number) => {
      (sendEmailSpy as import('vitest').Mock).mockRestore();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ name: 'validation_error', message: 'Invalid `to` field' }), { status }))
      );
    };
    const jobs = [
      { name: 'send-email', data: { to: 'a@b', template: 'OrderConfirmed', data: { orderId: '1' } } },
      { name: 'send-primary', data: { email: 'a@b', template: 'OrderConfirmed', data: { orderId: '1' } } }
    ];
    let alerts: ReturnType<typeof vi.spyOn>;
    const outcome = async (job: (typeof jobs)[number]): Promise<unknown> => {
      try {
        await processor?.(job);
        return null;
      } catch (error) {
        return error;
      }
    };
    beforeEach(() => {
      alerts = vi.spyOn(alertModule, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
      createNotificationsWorker({}, {
        Worker: MockWorker as unknown as NotificationsWorkerType,
        PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
      });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each(jobs)('is tried once and is not called an outage of the service: $name', async (job) => {
      refuse(422);
      for (let i = 0; i < 4; i += 1) {
        expect(await outcome(job)).toBeInstanceOf(UnrecoverableError);
      }
      expect(alerts).not.toHaveBeenCalled();
      expect(createLog).toHaveBeenCalledWith({
        data: expect.objectContaining({ status: 'FAILED', errorMessage: expect.stringContaining('Invalid `to` field') })
      });
    });

    it('an outage is still tried again and reported', async () => {
      refuse(503);
      for (let i = 0; i < 3; i += 1) {
        expect(await outcome(jobs[0]!)).not.toBeInstanceOf(UnrecoverableError);
      }
      expect(alerts).toHaveBeenCalledWith(expect.objectContaining({ template: 'ProviderSystematicFailure' }));
    });
  });

  it('leaves the mail about a lost job to the handler that covers every queue', () => {
    const on = vi.spyOn(MockWorker.prototype, 'on');
    createNotificationsWorker({}, {
      Worker: MockWorker as unknown as NotificationsWorkerType,
      PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
    });
    expect(on).not.toHaveBeenCalled();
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

  describe('codes and links that can no longer be used (H8-2)', () => {
    type CodeJob = { id: string; name: string; timestamp: number; attemptsMade?: number; data: Record<string, unknown> };
    const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const code = (over: Partial<CodeJob> = {}, payload: Record<string, unknown> = {}): CodeJob => ({
      id: `code-${over.timestamp ?? 1_000}`,
      name: 'send-email',
      timestamp: 1_000,
      data: { to: 'a@example.com', template: 'CustomerOtpVerification', data: { otp: '123456' }, expiresAt: inMinutes(5), ...payload },
      ...over
    });
    const run = (job: CodeJob) => processor!(job).then(() => 'done', (error: Error) => error.name);

    beforeEach(() => {
      const stored = new Map<string, string>();
      const redis = {
        // What the script does, see the integration test for the script itself.
        eval: async (_script: string, _keys: number, key: string, time: number) => {
          if (Number(stored.get(key) ?? 0) > time) return 1;
          stored.set(key, String(time));
          return 0;
        }
      };
      for (const spy of [sendEmailSpy, sendSmsSpy, sendWhatsappSpy]) {
        (spy as import('vitest').Mock).mockResolvedValue({ messageId: 'm1', providerPayload: {} });
      }
      createNotificationsWorker({}, {
        Worker: MockWorker as unknown as NotificationsWorkerType,
        PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType,
        redis: redis as unknown as NonNullable<NotificationsWorkerDeps['redis']>
      });
    });

    it.each([
      ['a sign-in code', {}],
      ['a reset link', { template: 'PasswordReset', data: { resetUrl: 'https://x' } }],
      ['an invite', { template: 'OpsInviteSetup', expiresAt: undefined, data: { expiresAt: inMinutes(-1) } }],
      ['an ops code', { template: 'OpsActionOtp', expiresAt: undefined, data: { code: '1', expiresAt: inMinutes(-1) } }]
    ])('%s that has expired is not sent any more', async (_label, payload) => {
      expect(await run(code({}, { expiresAt: inMinutes(-1), ...payload }))).toBe('done');
      expect(sendEmailSpy).not.toHaveBeenCalled();
      expect(createLog).toHaveBeenCalledWith({
        data: expect.objectContaining({ status: 'FAILED', errorMessage: expect.stringContaining('expired') })
      });
    });

    it('a code that could not be sent in time is reported as lost', async () => {
      expect(await run(code({ attemptsMade: 6 }, { expiresAt: inMinutes(-1) }))).toBe('UnrecoverableError');
      expect(sendEmailSpy).not.toHaveBeenCalled();
    });

    it('an order message has no such end', async () => {
      const job = code({}, { template: 'OrderConfirmed', expiresAt: inMinutes(-600), data: { orderId: '1' } });
      expect(await run(job)).toBe('done');
      expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    });

    it('a code is not sent after the newer one that replaced it, while the newer one is tried again', async () => {
      const mail = sendEmailSpy as import('vitest').Mock;
      const [first, second] = [code({ timestamp: 1_000 }), code({ timestamp: 62_000 }, { data: { otp: '654321' } })];
      mail.mockRejectedValue(new Error('mail service is away'));
      expect(await run(first)).toBe('Error');
      expect(await run(second)).toBe('Error');

      mail.mockClear();
      mail.mockResolvedValue({ messageId: 'm1', providerPayload: {} });
      expect(await run({ ...first, attemptsMade: 1 })).toBe('done');
      expect(await run({ ...second, attemptsMade: 1 })).toBe('done');
      expect(mail.mock.calls.map(([sent]) => (sent as { data: { otp: string } }).data.otp)).toEqual(['654321']);
    });

    it.each([
      ['for another person', { to: 'b@example.com' }, {}],
      ['on another channel', { to: undefined, phone: '9876543210' }, { name: 'send-sms' }],
      ['for another action', { template: 'OpsActionOtp', data: { code: '1', action: 'config-save' } }, {}],
      ['of an email change, not a sign-in', { data: { otp: '1', purpose: 'identifier-change' } }, {}]
    ])('a newer code %s does not stop it', async (_label, payload, over) => {
      const { template } = payload as { template?: string };
      const older = template
        ? code({}, { template, data: { code: '2', action: 'ops-login' } })
        : code();
      expect(await run(code({ timestamp: 9_000, ...over }, payload))).toBe('done');
      (sendEmailSpy as import('vitest').Mock).mockClear();
      expect(await run(older)).toBe('done');
      expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    });

    it('reset links all work until one is used, so an older one is still sent', async () => {
      const link = { template: 'PasswordReset', data: { resetUrl: 'https://x' } };
      await run(code({ timestamp: 9_000 }, link));
      await run(code({ timestamp: 1_000 }, link));
      expect(sendEmailSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('messages the order has overtaken (R9-2)', () => {
    type Outcome = { template: string; status: string; name?: string; attemptsMade?: number };
    const run = ({ template, status, name = 'send-primary', attemptsMade = 0 }: Outcome) => {
      findOrder.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === 'order-1' ? { status } : null));
      return processor!({
        id: `${template}-1`,
        timestamp: 1_000,
        name,
        attemptsMade,
        opts: { attempts: 8 },
        updateData: async () => undefined,
        data: { to: 'a@example.com', email: 'a@example.com', phone: '9876543210', template, data: { orderId: 'order-1', orderNumber: 'ORD-1' } }
      } as never);
    };

    beforeEach(() => {
      vi.spyOn(alertModule, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
      findStoreSettings.mockResolvedValue({
        notifyEmailEnabled: true,
        notifySmsEnabled: true,
        notifyWhatsappEnabled: true,
        primaryNotificationChannels: { OrderConfirmed: ['EMAIL', 'SMS'] },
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

    it.each([
      ['OrderConfirmed', 'CANCELLED'],
      ['OrderConfirmed', 'REFUNDED'],
      ['OrderShipped', 'CANCELLED'],
      ['OrderShipped', 'DELIVERED'],
      ['OutForDelivery', 'DELIVERED'],
      ['LocalOrderOutForDelivery', 'DELIVERED'],
      ['FailedDelivery', 'DELIVERED']
    ])('%s is not sent once the order is %s, and nobody is alerted', async (template, status) => {
      for (const name of ['send-primary', 'send-email']) {
        await expect(run({ template, status, name })).resolves.toBeUndefined();
      }
      expect(sendEmailSpy).not.toHaveBeenCalled();
      expect(sendSmsSpy).not.toHaveBeenCalled();
      expect(createLog).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: 'FAILED',
          template,
          recipient: 'a@example.com',
          errorMessage: `Not sent: the order was ${status.toLowerCase()} in the meantime`
        })
      });
      expect(alertModule.sendTechnicalFailureAlert).not.toHaveBeenCalled();
    });

    it.each([
      ['OrderConfirmed', 'SHIPPED'],
      ['OrderConfirmed', 'DELIVERED'],
      ['OrderShipped', 'OUT_FOR_DELIVERY'],
      ['OrderCancelled', 'REFUNDED'],
      ['OrderDelivered', 'REFUNDED'],
      ['PaymentFailed', 'CANCELLED'],
      ['AdminNewOrder', 'CANCELLED']
    ])('%s is still sent when the order is %s', async (template, status) => {
      await run({ template, status, attemptsMade: 3 });
      expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    });

    it('only the channel that has not got it is written down as not sent', async () => {
      (sendSmsSpy as import('vitest').Mock).mockRejectedValueOnce(new Error('down'));
      await expect(run({ template: 'OrderConfirmed', status: 'CONFIRMED' })).rejects.toThrow('down');
      createLog.mockClear();
      await run({ template: 'OrderConfirmed', status: 'CANCELLED', attemptsMade: 1 });
      expect(createLog.mock.calls.map(([row]) => (row as { data: { channel: string } }).data.channel)).toEqual(['SMS']);
      expect(sendSmsSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('SMS and WhatsApp, which have no key against repeats (H8-2)', () => {
    const answerWith = (answer: () => Promise<Response>) => {
      for (const spy of [sendSmsSpy, sendWhatsappSpy]) (spy as import('vitest').Mock).mockRestore();
      vi.stubGlobal('fetch', vi.fn(answer));
      createNotificationsWorker({}, {
        Worker: MockWorker as unknown as NotificationsWorkerType,
        PrismaClient: MockPrismaClient as unknown as NotificationsPrismaType
      });
    };
    const json = (body: unknown, status: number) => async () => new Response(JSON.stringify(body), { status });
    const isTriedAgain = async (name: string, attemptsMade: number) => {
      const job = {
        id: 'text-1',
        timestamp: 1,
        name,
        attemptsMade,
        data: { phone: '9876543210', template: 'OrderConfirmed', data: { orderId: '1' } }
      };
      return processor!(job).then(
        () => { throw new Error('was sent'); },
        (error: unknown) => !(error instanceof UnrecoverableError)
      );
    };
    beforeEach(() => {
      vi.spyOn(alertModule, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each([
      ['send-sms', 'MSG91 names a wrong template', { type: 'error', message: 'template id missing' }, 200],
      ['send-sms', 'MSG91 answers 400', {}, 400],
      ['send-whatsapp', 'Meta does not know the template', { error: { code: 132001 } }, 400]
    ])('%s is not repeated when %s', async (name, _label, body, status) => {
      answerWith(json(body, status));
      expect(await isTriedAgain(name, 0)).toBe(false);
    });

    it.each(['send-sms', 'send-whatsapp'])('%s ends after three sends without a clear answer', async (name) => {
      answerWith(async () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
      expect([await isTriedAgain(name, 0), await isTriedAgain(name, 1), await isTriedAgain(name, 2)]).toEqual([true, true, false]);
      answerWith(json({}, 500));
      expect(await isTriedAgain(name, 2)).toBe(false);
    });

    it.each([
      ['send-sms', 'the provider asks to wait', json({}, 429)],
      ['send-sms', 'the provider is closed', json({}, 503)],
      ['send-whatsapp', 'Meta counts too many messages to this number', json({ error: { code: 131056 } }, 400)],
      [
        'send-sms',
        'no connection could be made',
        async () => Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))
      ]
    ])('%s goes on for all attempts when %s', async (name, _label, answer) => {
      answerWith(answer);
      expect(await isTriedAgain(name, 5)).toBe(true);
    });
  });
});
