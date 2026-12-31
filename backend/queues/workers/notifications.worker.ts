import { createHash } from 'crypto';
import { Worker, UnrecoverableError, type ConnectionOptions, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import pino from 'pino';
import { NotificationChannel, NotificationStatus, type OrderStatus, type Prisma, PrismaClient as RealPrismaClient } from '@prisma/client';
import { type SmsProviderAdapter } from '@common/interfaces/notification-provider.interface';
import { isOneTimeCodeMessage, messageExpiresAt } from '@common/notifications/message-expiry';
import { isSignInEmail } from '@common/notifications/sign-in-emails';
import { decryptOpsConfigValue } from '@common/security/ops-config-crypto';
import { withSavedStoreName } from '@common/store/store-identity';
import { resolveNotifyFlags } from '@config/feature-flags';
import { Fast2smsAdapter } from '@modules/notifications/adapters/fast2sms.adapter';
import { MetaWhatsAppAdapter } from '@modules/notifications/adapters/meta-whatsapp.adapter';
import { Msg91Adapter } from '@modules/notifications/adapters/msg91.adapter';
import { EmailRejectedError, ResendAdapter } from '@modules/notifications/adapters/resend.adapter';
import { MessageRefusedError, wasNotTaken } from '@modules/notifications/delivery-errors';
import { sendNotificationFailureAlert, sendTechnicalFailureAlert, type TechnicalFailureChannel } from '@modules/notifications/notification-failure-alert';
import type { createNotificationProviders } from '@modules/notifications/notification-provider';
import { SmsTemplateRegistry } from '@modules/notifications/sms-template-registry';
import { WhatsappTemplateRegistry } from '@modules/notifications/whatsapp-template-registry';
import { supportedEmailTemplates } from '@modules/notifications/templates/email-templates';
import { MAX_STALLED_COUNT_MESSAGES } from '../queue-registry';

const logger = pino({ name: 'notifications-worker' });

type SendEmailJobData = {
  to: string;
  template: string;
  data: Record<string, unknown>;
};

type SendSmsJobData = {
  phone: string;
  template: string;
  data: Record<string, unknown>;
};

type SendWhatsappJobData = {
  phone: string;
  template: string;
  data: Record<string, unknown>;
};

type SendPrimaryNotificationJobData = {
  template: string;
  data: Record<string, unknown>;
  email?: string | null;
  phone?: string | null;
  /** Written by the worker: channels that ended for good while another one is still tried, with the reason. */
  givenUp?: Partial<Record<PrimaryChannel, string>>;
};

type PrimaryChannel = 'EMAIL' | 'SMS' | 'WHATSAPP';

function resolveSmsProviderName(runtimeConfig: NodeJS.ProcessEnv): string {
  return (runtimeConfig.SMS_PROVIDER ?? 'msg91').trim().toLowerCase();
}

function hasSmsProviderCredentials(runtimeConfig: NodeJS.ProcessEnv): boolean {
  const provider = resolveSmsProviderName(runtimeConfig);
  if (provider === 'noop') {
    return false;
  }
  if (provider === 'msg91') {
    return !!runtimeConfig.MSG91_AUTH_KEY?.trim();
  }
  if (provider === 'fast2sms') {
    return !!runtimeConfig.FAST2SMS_API_KEY?.trim();
  }
  return false;
}

function normalizePrimaryChannel(value: string | undefined): PrimaryChannel | null {
  const normalized = (value ?? '').trim().toUpperCase();
  if (normalized === 'EMAIL' || normalized === 'SMS' || normalized === 'WHATSAPP') {
    return normalized;
  }
  return null;
}

/** Coerce a stored routing value (single `'EMAIL'` OR array `['EMAIL','WHATSAPP']`) to a deduped PrimaryChannel[]. */
function normalizeChannelArray(raw: unknown): PrimaryChannel[] {
  const arr = Array.isArray(raw) ? raw : [raw];
  const out: PrimaryChannel[] = [];
  for (const v of arr) {
    const channel = normalizePrimaryChannel(typeof v === 'string' ? v : undefined);
    if (channel && !out.includes(channel)) {
      out.push(channel);
    }
  }
  return out;
}

function normalizePrimaryChannels(value: unknown): Record<string, PrimaryChannel[]> {
  const defaults = Object.fromEntries(
    supportedEmailTemplates.map((template) => [template, ['EMAIL'] as PrimaryChannel[]])
  ) as Record<string, PrimaryChannel[]>;

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return defaults;
  }

  const normalized = { ...defaults };
  for (const [template, channelRaw] of Object.entries(value as Record<string, unknown>)) {
    if (!supportedEmailTemplates.includes(template as (typeof supportedEmailTemplates)[number])) {
      continue;
    }
    const list = normalizeChannelArray(channelRaw);
    if (list.length > 0) {
      normalized[template] = list;
    }
  }

  return normalized;
}

function resolvePrimaryChannels(template: string, primaryChannels: Record<string, PrimaryChannel[]>): PrimaryChannel[] {
  // The store chooses once for "Out for delivery". An order it delivers itself has its own
  // wording, not its own choice in the settings screen.
  return primaryChannels[template === 'LocalOrderOutForDelivery' ? 'OutForDelivery' : template] ?? [];
}

/**
 * Tracks consecutive delivery failures per channel:provider.
 * When the same provider fails PROVIDER_FAILURE_THRESHOLD times in a row,
 * a PROVIDER_RUNTIME alert fires (subject to the existing 15-min cooldown dedup
 * in notification-failure-alert.ts). Counter resets on any successful delivery,
 * meaning a single success after a run of failures clears the slate.
 *
 * A message the provider refuses because of its own content or address says nothing about the
 * provider and is not counted.
 *
 * Keeps admins informed about systematic provider outages (e.g. Resend down,
 * SMS credentials expired) without sending one email per failed delivery job.
 */
const PROVIDER_FAILURE_THRESHOLD = 3;
const providerFailureCounters = new Map<string, number>();

function onProviderSuccess(channel: TechnicalFailureChannel, provider: string): void {
  providerFailureCounters.delete(`${channel}:${provider}`);
}

function onProviderFailure(
  channel: TechnicalFailureChannel,
  provider: string,
  prisma: InstanceType<typeof RealPrismaClient>,
  errorMessage: string,
  jobId: string
): void {
  const key = `${channel}:${provider}`;
  const count = (providerFailureCounters.get(key) ?? 0) + 1;
  providerFailureCounters.set(key, count);

  if (count >= PROVIDER_FAILURE_THRESHOLD) {
    void sendTechnicalFailureAlert({
      prisma,
      template: 'ProviderSystematicFailure',
      channel,
      recipient: `${provider}-provider`,
      errorMessage: `${provider} ${channel.toLowerCase()} provider has failed ${count} consecutive time${count === 1 ? '' : 's'}. Last error: ${errorMessage}`,
      failureStage: 'PROVIDER_RUNTIME',
      domain: 'notifications',
      component: `${provider}-provider`,
      queueName: 'notifications',
      jobId,
    });
  }
}

/**
 * Attempts for an SMS or WhatsApp message while it is unclear whether the provider took it (no
 * answer, server error). They have no key against repeats, unlike the mail service, so each further
 * attempt can reach the customer as one more copy.
 */
const MAX_UNCLEAR_SENDS = 3;

/** What the job of an SMS or WhatsApp message ends with after a failed attempt. */
function textMessageFailure(job: Pick<Job, 'attemptsMade'>, error: unknown, errorMessage: string): unknown {
  const isLastUnclearSend = !wasNotTaken(error) && (job.attemptsMade ?? 0) + 1 >= MAX_UNCLEAR_SENDS;
  return error instanceof MessageRefusedError || isLastUnclearSend ? new UnrecoverableError(errorMessage) : error;
}

const CHANNEL_BY_JOB_NAME: Readonly<Record<string, NotificationChannel>> = {
  'send-email': NotificationChannel.EMAIL,
  'send-sms': NotificationChannel.SMS,
  'send-whatsapp': NotificationChannel.WHATSAPP
};

/**
 * Messages at the same time, so that codes do not wait behind mails the mail service does not
 * answer. The limit is for the whole queue: Resend takes 10 requests a second from one account
 * (resend.com/docs/api-reference/rate-limit), and two stores can share one.
 */
const CONCURRENT_MESSAGES = 5;
const MESSAGES_PER_SECOND = 5;

const ORDER_CLOSED: ReadonlySet<OrderStatus> = new Set<OrderStatus>(['CANCELLED', 'REFUNDED']);
const ORDER_CLOSED_OR_DELIVERED: ReadonlySet<OrderStatus> = new Set<OrderStatus>([...ORDER_CLOSED, 'DELIVERED']);

/** Order statuses that make a message untrue. It can come late, after the message about that status. */
const OVERTAKEN_BY: Readonly<Record<string, ReadonlySet<OrderStatus>>> = {
  OrderConfirmed: ORDER_CLOSED,
  OrderShipped: ORDER_CLOSED_OR_DELIVERED,
  OutForDelivery: ORDER_CLOSED_OR_DELIVERED,
  LocalOrderOutForDelivery: ORDER_CLOSED_OR_DELIVERED,
  FailedDelivery: ORDER_CLOSED_OR_DELIVERED
};

/** Remembers the newest code. In one step, because codes are sent at the same time. Returns 1 when a newer one is known. */
const REMEMBER_NEWEST_CODE_SCRIPT =
  "if tonumber(redis.call('GET', KEYS[1]) or '0') > tonumber(ARGV[1]) then return 1 end redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]) return 0";

/** Longer than any code works. For codes that do not say until when they do. */
const NEWEST_CODE_FALLBACK_MS = 15 * 60 * 1000;

type NotificationsWorkerDeps = {
  PrismaClient?: typeof RealPrismaClient;
  /** Shared process-wide client (workers/index.ts) — avoids one connection pool per worker. */
  prisma?: RealPrismaClient;
  Worker?: typeof Worker;
  /** Remembers the newest code per person, so that an older one is not sent after it. */
  redis?: Pick<Redis, 'eval'>;
  // Backward-compatible test seam. Kept to avoid breaking existing worker tests.
  createNotificationProviders?: typeof createNotificationProviders;
};

export function createNotificationsWorker(
  connection: ConnectionOptions,
  deps?: NotificationsWorkerDeps
): Worker {
  const PrismaClientCtor = deps?.PrismaClient ?? RealPrismaClient;
  const WorkerCtor = deps?.Worker ?? Worker;
  const prisma = deps?.prisma ?? new PrismaClientCtor();

  type SentJob = Pick<Job, 'id' | 'timestamp'>;

  /** One message on one channel. The creation time is part of the key because automatic job ids restart from 1 after a Redis flush. */
  const acceptanceKey = (job: SentJob, channel: NotificationChannel): string | null =>
    job.id ? `${job.id}:${job.timestamp}:${channel}` : null;

  /**
   * True when a provider already took this message in an earlier run of the same job (the
   * process died before the job completed, or an operator replayed it). MSG91, Fast2SMS and
   * the Meta Cloud API document no idempotency key for sends, and Resend forgets its keys
   * after 24 hours, so we keep our own record. What stays unknown is a send whose answer
   * never arrived: that is still retried a few times (MAX_UNCLEAR_SENDS), because a lost OTP is
   * worse than a second one.
   */
  async function wasAlreadyAccepted(job: SentJob, channel: NotificationChannel): Promise<boolean> {
    const dedupeKey = acceptanceKey(job, channel);
    if (!dedupeKey) return false;
    const accepted = await prisma.notificationAcceptance.findUnique({ where: { dedupeKey }, select: { id: true } });
    if (!accepted) return false;
    logger.info({ jobId: job.id, channel }, 'Message was already accepted by the provider; not sending it again');
    return true;
  }

  /**
   * be-rel-09: the provider has ALREADY accepted the message when this runs. A
   * failed write here (DB blip, pool exhaustion) must not fall into the delivery
   * catch — that would log a bogus provider failure, alert, and let BullMQ retry,
   * re-sending the customer's email/SMS/WhatsApp. Log and move on.
   */
  async function recordSent(
    job: SentJob,
    data: Prisma.NotificationLogUncheckedCreateInput & { provider: string }
  ): Promise<void> {
    const context = { jobId: job.id, channel: data.channel, template: data.template };
    const dedupeKey = acceptanceKey(job, data.channel);
    if (dedupeKey) {
      try {
        await prisma.notificationAcceptance.create({
          data: {
            dedupeKey,
            channel: data.channel,
            provider: data.provider,
            ...(data.providerMessageId ? { providerMessageId: data.providerMessageId } : {})
          }
        });
      } catch (err) {
        logger.error({ err, ...context }, 'Message delivered but the acceptance record was not written');
      }
    }
    try {
      await prisma.notificationLog.create({ data });
    } catch (err) {
      logger.error({ err, ...context }, 'Message delivered but the SENT log row was not written');
    }
  }

  /** True when a newer code went to the same person for the same purpose. Otherwise this one is now the newest. */
  async function hasNewerCode(job: Job, recipient: string, expiresAt: number | null): Promise<boolean> {
    const { template, data } = job.data as SendEmailJobData;
    if (!deps?.redis || !isOneTimeCodeMessage(template)) return false;
    const purpose = JSON.stringify([job.name, template, recipient, data?.action ?? data?.purpose ?? null]);
    const key = `notifications:newest-code:${createHash('sha256').update(purpose).digest('hex')}`;
    const keepMs = expiresAt === null ? NEWEST_CODE_FALLBACK_MS : Math.max(expiresAt - Date.now(), 1000);
    return (await deps.redis.eval(REMEMBER_NEWEST_CODE_SCRIPT, 1, key, job.timestamp, keepMs)) === 1;
  }

  /**
   * A code or link that no longer works is not sent, and neither is a code that a newer one has
   * replaced: arriving last, it would be the one the person types in.
   */
  async function dropUselessMessage(job: Job): Promise<boolean> {
    const channel = CHANNEL_BY_JOB_NAME[job.name];
    if (!channel) return false;
    const { to, phone, template } = job.data as { to?: string; phone?: string; template: string };
    const recipient = to ?? phone ?? 'unknown-recipient';
    const expiresAt = messageExpiresAt(job.data);
    const isExpired = expiresAt !== null && expiresAt <= Date.now();
    if (!isExpired && !(await hasNewerCode(job, recipient, expiresAt))) return false;
    if (await wasAlreadyAccepted(job, channel)) return true;

    const errorMessage = isExpired
      ? 'Not sent: the code or link in it had expired'
      : 'Not sent: a newer code was asked for in the meantime';
    await prisma.notificationLog.create({
      data: { channel, recipient, template, status: NotificationStatus.FAILED, provider: 'config', errorMessage }
    });
    // It was tried in time and never got out: that is a lost message, and staff hear of it.
    if (isExpired && (job.attemptsMade ?? 0) > 0) throw new UnrecoverableError(errorMessage);
    logger.warn({ jobId: job.id, channel, template }, errorMessage);
    return true;
  }

  /** Why the order has made this message untrue, or null. */
  async function whyOvertaken(job: Job): Promise<string | null> {
    const { template, data } = job.data as SendPrimaryNotificationJobData;
    const overtakenBy = OVERTAKEN_BY[template];
    if (!overtakenBy || typeof data?.orderId !== 'string') return null;
    const order = await prisma.order.findUnique({ where: { id: data.orderId }, select: { status: true } });
    return order && overtakenBy.has(order.status)
      ? `Not sent: the order was ${order.status.toLowerCase()} in the meantime`
      : null;
  }

  /** True when there is nothing to send on this channel: a provider has the message, or the order has overtaken it. */
  async function isSettled(
    job: Job,
    channel: NotificationChannel,
    recipient: string,
    overtaken: string | null
  ): Promise<boolean> {
    if (await wasAlreadyAccepted(job, channel)) return true;
    if (!overtaken) return false;
    const { template } = job.data as { template: string };
    await prisma.notificationLog.create({
      data: { channel, recipient, template, status: NotificationStatus.FAILED, provider: 'config', errorMessage: overtaken }
    });
    logger.info({ jobId: job.id, channel, template }, overtaken);
    return true;
  }

  const OPS_RUNTIME_NOTIFICATION_KEYS = [
    'NOTIFY_EMAIL_ENABLED',
    'NOTIFY_SMS_ENABLED',
    'NOTIFY_WHATSAPP_ENABLED',
    'SMS_PROVIDER',
    'RESEND_API_KEY',
    'RESEND_FROM',
    'MSG91_AUTH_KEY',
    'MSG91_SENDER_ID',
    'MSG91_ROUTE',
    'FAST2SMS_API_KEY',
    'META_WHATSAPP_ACCESS_TOKEN',
    'META_WHATSAPP_PHONE_NUMBER_ID',
    'META_WHATSAPP_API_VERSION'
  ] as const;

  async function resolveRuntimeConfig(): Promise<NodeJS.ProcessEnv> {
    const runtimeConfig: NodeJS.ProcessEnv = {};
    for (const key of OPS_RUNTIME_NOTIFICATION_KEYS) {
      const envValue = process.env[key];
      if (envValue) {
        runtimeConfig[key] = envValue;
      }
    }

    const rows = await prisma.opsConfigSecret.findMany({
      where: {
        isActive: true,
        secretKey: {
          in: [...OPS_RUNTIME_NOTIFICATION_KEYS]
        }
      },
      select: {
        secretKey: true,
        encryptedValue: true
      }
    });

    for (const row of rows) {
      runtimeConfig[row.secretKey] = decryptOpsConfigValue(row.encryptedValue);
    }

    return runtimeConfig;
  }

  function resolveSmsAdapter(
    runtimeConfig: NodeJS.ProcessEnv,
    smsTemplateOverrides: Record<string, string>
  ): SmsProviderAdapter {
    const provider = resolveSmsProviderName(runtimeConfig);
    if (provider === 'fast2sms') {
      return new Fast2smsAdapter({
        apiKey: runtimeConfig.FAST2SMS_API_KEY ?? '',
        templateRegistry: new SmsTemplateRegistry(smsTemplateOverrides)
      });
    }

    return new Msg91Adapter({
      authKey: runtimeConfig.MSG91_AUTH_KEY ?? '',
      senderId: runtimeConfig.MSG91_SENDER_ID ?? 'ECOMTM',
      route: runtimeConfig.MSG91_ROUTE ?? '4'
    });
  }

  async function resolveEffectiveNotificationFlags(runtimeConfig: NodeJS.ProcessEnv) {
    const envFlags = resolveNotifyFlags(runtimeConfig);
    const settings = await prisma.storeSettings.findUnique({
      where: { singletonKey: 'default' },
      select: {
        notifyEmailEnabled: true,
        notifySmsEnabled: true,
        notifyWhatsappEnabled: true,
        primaryNotificationChannels: true,
        storeName: true,
        smsTemplates: true
      }
    });

    return {
      emailEnabled: settings?.notifyEmailEnabled ?? envFlags.email,
      smsEnabled: settings?.notifySmsEnabled ?? envFlags.sms,
      whatsappEnabled: settings?.notifyWhatsappEnabled ?? envFlags.whatsapp,
      primaryChannels: normalizePrimaryChannels(settings?.primaryNotificationChannels),
      // Blank is fine: the email templates and the SMS and WhatsApp registries have a name to fall back to.
      storeName: settings?.storeName ?? null,
      smsTemplates: SmsTemplateRegistry.normalizeTemplateOverrides(settings?.smsTemplates)
    };
  }

  const worker = new WorkerCtor(
    'notifications',
    async (job) => {
      if (await dropUselessMessage(job)) return;
      const overtaken = await whyOvertaken(job);
      if (job.name === 'send-email') {
        const data = job.data as SendEmailJobData;
        const runtimeConfig = await resolveRuntimeConfig();
        const flags = await resolveEffectiveNotificationFlags(runtimeConfig);
        const emailEnabled = flags.emailEnabled || isSignInEmail(data.template);
        if (!emailEnabled || !runtimeConfig.RESEND_API_KEY?.trim() || !runtimeConfig.RESEND_FROM?.trim()) {
          const errorMessage = 'Email notifications disabled or Resend credentials missing';
          await prisma.notificationLog.create({
            data: {
              channel: NotificationChannel.EMAIL,
              recipient: data.to,
              template: data.template,
              status: NotificationStatus.FAILED,
              provider: 'resend',
              errorMessage
            }
          });
          await sendNotificationFailureAlert({
            prisma,
            template: data.template,
            channel: 'EMAIL',
            recipient: data.to,
            errorMessage,
            failureStage: 'WORKER_DELIVERY',
            queueName: 'notifications',
            jobName: job.name,
            jobId: String(job.id ?? 'unknown')
          });
          throw new UnrecoverableError(errorMessage);
        }

        if (await isSettled(job, NotificationChannel.EMAIL, data.to, overtaken)) return;
        try {
          const emailAdapter = new ResendAdapter({
            apiKey: runtimeConfig.RESEND_API_KEY ?? '',
            fromEmail: runtimeConfig.RESEND_FROM ?? ''
          });
          const sent = await emailAdapter.sendEmail({
            ...data,
            data: withSavedStoreName(data.data, flags.storeName),
            ...(job.id ? { idempotencyKey: `notifications:${job.id}:email` } : {})
          });
          onProviderSuccess('EMAIL', 'resend');
          await recordSent(job, {
            channel: NotificationChannel.EMAIL,
            recipient: data.to,
            template: data.template,
            status: NotificationStatus.SENT,
            provider: 'resend',
            ...(sent.messageId ? { providerMessageId: sent.messageId } : {})
          });
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : 'Unknown email provider error';
          if (!(error instanceof EmailRejectedError)) onProviderFailure('EMAIL', 'resend', prisma, errorMessage, String(job.id ?? 'unknown'));
          await prisma.notificationLog.create({
            data: {
              channel: NotificationChannel.EMAIL,
              recipient: data.to,
              template: data.template,
              status: NotificationStatus.FAILED,
              provider: 'resend',
              errorMessage
            }
          });
          await sendNotificationFailureAlert({
            prisma,
            template: data.template,
            channel: 'EMAIL',
            recipient: data.to,
            errorMessage,
            failureStage: 'WORKER_DELIVERY',
            queueName: 'notifications',
            jobName: job.name,
            jobId: String(job.id ?? 'unknown')
          });
          throw error instanceof EmailRejectedError ? new UnrecoverableError(errorMessage) : error;
        }
        return;
      }

      if (job.name === 'send-sms') {
        const data = job.data as SendSmsJobData;
        const runtimeConfig = await resolveRuntimeConfig();
        const flags = await resolveEffectiveNotificationFlags(runtimeConfig);
        const smsProvider = resolveSmsProviderName(runtimeConfig);
        if (!flags.smsEnabled || !hasSmsProviderCredentials(runtimeConfig)) {
          const errorMessage = 'SMS notifications disabled or provider credentials missing';
          await prisma.notificationLog.create({
            data: {
              channel: NotificationChannel.SMS,
              recipient: data.phone,
              template: data.template,
              status: NotificationStatus.FAILED,
              provider: smsProvider,
              errorMessage
            }
          });
          await sendNotificationFailureAlert({
            prisma,
            template: data.template,
            channel: 'SMS',
            recipient: data.phone,
            errorMessage,
            failureStage: 'WORKER_DELIVERY',
            queueName: 'notifications',
            jobName: job.name,
            jobId: String(job.id ?? 'unknown')
          });
          throw new UnrecoverableError(errorMessage);
        }

        if (await isSettled(job, NotificationChannel.SMS, data.phone, overtaken)) return;
        try {
          const smsAdapter = resolveSmsAdapter(runtimeConfig, flags.smsTemplates);
          const smsData: SendSmsJobData = {
            ...data,
            data: SmsTemplateRegistry.composeTemplateData(data.data, flags.storeName)
          };
          const sent = await smsAdapter.sendSms(smsData);
          onProviderSuccess('SMS', smsProvider);
          await recordSent(job, {
            channel: NotificationChannel.SMS,
            recipient: data.phone,
            template: data.template,
            status: NotificationStatus.SENT,
            provider: smsProvider,
            ...(sent.messageId ? { providerMessageId: sent.messageId } : {})
          });
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : 'Unknown SMS provider error';
          onProviderFailure('SMS', smsProvider, prisma, errorMessage, String(job.id ?? 'unknown'));
          await prisma.notificationLog.create({
            data: {
              channel: NotificationChannel.SMS,
              recipient: data.phone,
              template: data.template,
              status: NotificationStatus.FAILED,
              provider: smsProvider,
              errorMessage
            }
          });
          await sendNotificationFailureAlert({
            prisma,
            template: data.template,
            channel: 'SMS',
            recipient: data.phone,
            errorMessage,
            failureStage: 'WORKER_DELIVERY',
            queueName: 'notifications',
            jobName: job.name,
            jobId: String(job.id ?? 'unknown')
          });
          throw textMessageFailure(job, error, errorMessage);
        }
        return;
      }

      if (job.name === 'send-whatsapp') {
        const data = job.data as SendWhatsappJobData;
        const runtimeConfig = await resolveRuntimeConfig();
        const flags = await resolveEffectiveNotificationFlags(runtimeConfig);
        if (!flags.whatsappEnabled || !runtimeConfig.META_WHATSAPP_ACCESS_TOKEN || !runtimeConfig.META_WHATSAPP_PHONE_NUMBER_ID) {
          const errorMessage = 'WhatsApp notifications disabled or Meta WhatsApp credentials missing';
          await prisma.notificationLog.create({
            data: {
              channel: NotificationChannel.WHATSAPP,
              recipient: data.phone,
              template: data.template,
              status: NotificationStatus.FAILED,
              provider: 'meta-whatsapp',
              errorMessage
            }
          });
          await sendNotificationFailureAlert({
            prisma,
            template: data.template,
            channel: 'WHATSAPP',
            recipient: data.phone,
            errorMessage,
            failureStage: 'WORKER_DELIVERY',
            queueName: 'notifications',
            jobName: job.name,
            jobId: String(job.id ?? 'unknown')
          });
          throw new UnrecoverableError(errorMessage);
        }

        if (await isSettled(job, NotificationChannel.WHATSAPP, data.phone, overtaken)) return;
        try {
          const whatsappAdapter = new MetaWhatsAppAdapter({
            accessToken: runtimeConfig.META_WHATSAPP_ACCESS_TOKEN ?? '',
            phoneNumberId: runtimeConfig.META_WHATSAPP_PHONE_NUMBER_ID ?? '',
            apiVersion: runtimeConfig.META_WHATSAPP_API_VERSION ?? 'v25.0'
          });
          const sent = await whatsappAdapter.sendWhatsapp({
            ...data,
            data: WhatsappTemplateRegistry.composeTemplateData(data.data, flags.storeName)
          });
          onProviderSuccess('WHATSAPP', 'meta-whatsapp');
          await recordSent(job, {
            channel: NotificationChannel.WHATSAPP,
            recipient: data.phone,
            template: data.template,
            status: NotificationStatus.SENT,
            provider: 'meta-whatsapp',
            ...(sent.messageId ? { providerMessageId: sent.messageId } : {})
          });
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : 'Unknown WhatsApp provider error';
          onProviderFailure('WHATSAPP', 'meta-whatsapp', prisma, errorMessage, String(job.id ?? 'unknown'));
          await prisma.notificationLog.create({
            data: {
              channel: NotificationChannel.WHATSAPP,
              recipient: data.phone,
              template: data.template,
              status: NotificationStatus.FAILED,
              provider: 'meta-whatsapp',
              errorMessage
            }
          });
          await sendNotificationFailureAlert({
            prisma,
            template: data.template,
            channel: 'WHATSAPP',
            recipient: data.phone,
            errorMessage,
            failureStage: 'WORKER_DELIVERY',
            queueName: 'notifications',
            jobName: job.name,
            jobId: String(job.id ?? 'unknown')
          });
          throw textMessageFailure(job, error, errorMessage);
        }
        return;
      }

      if (job.name === 'send-primary') {
        const data = job.data as SendPrimaryNotificationJobData;
        const runtimeConfig = await resolveRuntimeConfig();
        const flags = await resolveEffectiveNotificationFlags(runtimeConfig);
        const channels = resolvePrimaryChannels(data.template, flags.primaryChannels);

        if (channels.length === 0) {
          const errorMessage = 'Primary notification channel mapping missing or invalid for template';
          await prisma.notificationLog.create({
            data: {
              channel: NotificationChannel.EMAIL,
              recipient: data.email?.trim() || data.phone?.trim() || 'unknown-recipient',
              template: data.template,
              status: NotificationStatus.FAILED,
              provider: 'config',
              errorMessage
            }
          });
          await sendNotificationFailureAlert({
            prisma,
            template: data.template,
            channel: 'UNKNOWN',
            recipient: data.email?.trim() || data.phone?.trim() || 'unknown-recipient',
            errorMessage,
            failureStage: 'WORKER_DELIVERY',
            queueName: 'notifications',
            jobName: job.name,
            jobId: String(job.id ?? 'unknown')
          });
          throw new UnrecoverableError(errorMessage);
        }

        // Deliver ONE channel. An internal `return` skips this channel (e.g. missing recipient);
        // a `throw` propagates to the caller. Called once per selected channel so a single
        // notification can fan out to several channels (email + WhatsApp + SMS).
        const deliverOne = async (primaryChannel: PrimaryChannel): Promise<void> => {
        if (primaryChannel === 'EMAIL') {
          const recipient = data.email?.trim() ?? '';

          // Customer registered via phone-only OTP — no email address on record.
          // Log as failed (no-op) and return without throwing or firing an alert.
          if (!recipient) {
            await prisma.notificationLog.create({
              data: {
                channel: NotificationChannel.EMAIL,
                recipient: 'missing-email',
                template: data.template,
                status: NotificationStatus.FAILED,
                provider: 'resend',
                errorMessage: 'No email address for customer — notification skipped'
              }
            });
            return;
          }

          const configErrorMessage =
            !flags.emailEnabled || !runtimeConfig.RESEND_API_KEY?.trim() || !runtimeConfig.RESEND_FROM?.trim()
              ? 'Email notifications disabled or Resend credentials missing'
              : null;

          if (configErrorMessage) {
            await prisma.notificationLog.create({
              data: {
                channel: NotificationChannel.EMAIL,
                recipient,
                template: data.template,
                status: NotificationStatus.FAILED,
                provider: 'resend',
                errorMessage: configErrorMessage
              }
            });
            await sendNotificationFailureAlert({
              prisma,
              template: data.template,
              channel: 'EMAIL',
              recipient,
              errorMessage: configErrorMessage,
              failureStage: 'WORKER_DELIVERY',
              queueName: 'notifications',
              jobName: job.name,
              jobId: String(job.id ?? 'unknown')
            });
            throw new UnrecoverableError(configErrorMessage);
          }

          if (await isSettled(job, NotificationChannel.EMAIL, recipient, overtaken)) return;
          try {
            const emailAdapter = new ResendAdapter({
              apiKey: runtimeConfig.RESEND_API_KEY ?? '',
              fromEmail: runtimeConfig.RESEND_FROM ?? ''
            });
            const sent = await emailAdapter.sendEmail({
              to: recipient,
              template: data.template,
              data: withSavedStoreName(data.data, flags.storeName),
              ...(job.id ? { idempotencyKey: `notifications:${job.id}:primary-email` } : {})
            });
            onProviderSuccess('EMAIL', 'resend');
            await recordSent(job, {
              channel: NotificationChannel.EMAIL,
              recipient,
              template: data.template,
              status: NotificationStatus.SENT,
              provider: 'resend',
              ...(sent.messageId ? { providerMessageId: sent.messageId } : {})
            });
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown email provider error';
            if (!(error instanceof EmailRejectedError)) onProviderFailure('EMAIL', 'resend', prisma, errorMessage, String(job.id ?? 'unknown'));
            await prisma.notificationLog.create({
              data: {
                channel: NotificationChannel.EMAIL,
                recipient,
                template: data.template,
                status: NotificationStatus.FAILED,
                provider: 'resend',
                errorMessage
              }
            });
            await sendNotificationFailureAlert({
              prisma,
              template: data.template,
              channel: 'EMAIL',
              recipient,
              errorMessage,
              failureStage: 'WORKER_DELIVERY',
              queueName: 'notifications',
              jobName: job.name,
              jobId: String(job.id ?? 'unknown')
            });
            throw error instanceof EmailRejectedError ? new UnrecoverableError(errorMessage) : error;
          }
          return;
        }

        if (primaryChannel === 'SMS') {
          const recipient = data.phone?.trim() ?? '';
          const smsProvider = resolveSmsProviderName(runtimeConfig);

          if (!recipient) {
            await prisma.notificationLog.create({
              data: {
                channel: NotificationChannel.SMS,
                recipient: 'missing-phone',
                template: data.template,
                status: NotificationStatus.FAILED,
                provider: smsProvider,
                errorMessage: 'No phone number for customer — notification skipped'
              }
            });
            return;
          }

          const smsConfigError =
            !flags.smsEnabled || !hasSmsProviderCredentials(runtimeConfig)
              ? 'SMS notifications disabled or provider credentials missing'
              : null;

          if (smsConfigError) {
            await prisma.notificationLog.create({
              data: {
                channel: NotificationChannel.SMS,
                recipient,
                template: data.template,
                status: NotificationStatus.FAILED,
                provider: smsProvider,
                errorMessage: smsConfigError
              }
            });
            await sendNotificationFailureAlert({
              prisma,
              template: data.template,
              channel: 'SMS',
              recipient,
              errorMessage: smsConfigError,
              failureStage: 'WORKER_DELIVERY',
              queueName: 'notifications',
              jobName: job.name,
              jobId: String(job.id ?? 'unknown')
            });
            throw new UnrecoverableError(smsConfigError);
          }

          if (await isSettled(job, NotificationChannel.SMS, recipient, overtaken)) return;
          try {
            const smsAdapter = resolveSmsAdapter(runtimeConfig, flags.smsTemplates);
            const sent = await smsAdapter.sendSms({
              phone: recipient,
              template: data.template,
              data: SmsTemplateRegistry.composeTemplateData(data.data, flags.storeName)
            });
            onProviderSuccess('SMS', smsProvider);
            await recordSent(job, {
              channel: NotificationChannel.SMS,
              recipient,
              template: data.template,
              status: NotificationStatus.SENT,
              provider: smsProvider,
              ...(sent.messageId ? { providerMessageId: sent.messageId } : {})
            });
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown SMS provider error';
            onProviderFailure('SMS', smsProvider, prisma, errorMessage, String(job.id ?? 'unknown'));
            await prisma.notificationLog.create({
              data: {
                channel: NotificationChannel.SMS,
                recipient,
                template: data.template,
                status: NotificationStatus.FAILED,
                provider: smsProvider,
                errorMessage
              }
            });
            await sendNotificationFailureAlert({
              prisma,
              template: data.template,
              channel: 'SMS',
              recipient,
              errorMessage,
              failureStage: 'WORKER_DELIVERY',
              queueName: 'notifications',
              jobName: job.name,
              jobId: String(job.id ?? 'unknown')
            });
            throw textMessageFailure(job, error, errorMessage);
          }
          return;
        }

        const recipient = data.phone?.trim() ?? '';

        if (!recipient) {
          await prisma.notificationLog.create({
            data: {
              channel: NotificationChannel.WHATSAPP,
              recipient: 'missing-phone',
              template: data.template,
              status: NotificationStatus.FAILED,
              provider: 'meta-whatsapp',
              errorMessage: 'No phone number for customer — notification skipped'
            }
          });
          return;
        }

        const waConfigError =
          !flags.whatsappEnabled || !runtimeConfig.META_WHATSAPP_ACCESS_TOKEN || !runtimeConfig.META_WHATSAPP_PHONE_NUMBER_ID
            ? 'WhatsApp notifications disabled or Meta WhatsApp credentials missing'
            : null;

        if (waConfigError) {
          await prisma.notificationLog.create({
            data: {
              channel: NotificationChannel.WHATSAPP,
              recipient,
              template: data.template,
              status: NotificationStatus.FAILED,
              provider: 'meta-whatsapp',
              errorMessage: waConfigError
            }
          });
          await sendNotificationFailureAlert({
            prisma,
            template: data.template,
            channel: 'WHATSAPP',
            recipient,
            errorMessage: waConfigError,
            failureStage: 'WORKER_DELIVERY',
            queueName: 'notifications',
            jobName: job.name,
            jobId: String(job.id ?? 'unknown')
          });
          throw new UnrecoverableError(waConfigError);
        }

        if (await isSettled(job, NotificationChannel.WHATSAPP, recipient, overtaken)) return;
        try {
          const whatsappAdapter = new MetaWhatsAppAdapter({
            accessToken: runtimeConfig.META_WHATSAPP_ACCESS_TOKEN ?? '',
            phoneNumberId: runtimeConfig.META_WHATSAPP_PHONE_NUMBER_ID ?? '',
            apiVersion: runtimeConfig.META_WHATSAPP_API_VERSION ?? 'v25.0'
          });
          const sent = await whatsappAdapter.sendWhatsapp({
            phone: recipient,
            template: data.template,
            data: WhatsappTemplateRegistry.composeTemplateData(data.data, flags.storeName)
          });
          onProviderSuccess('WHATSAPP', 'meta-whatsapp');
          await recordSent(job, {
            channel: NotificationChannel.WHATSAPP,
            recipient,
            template: data.template,
            status: NotificationStatus.SENT,
            provider: 'meta-whatsapp',
            ...(sent.messageId ? { providerMessageId: sent.messageId } : {})
          });
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : 'Unknown WhatsApp provider error';
          onProviderFailure('WHATSAPP', 'meta-whatsapp', prisma, errorMessage, String(job.id ?? 'unknown'));
          await prisma.notificationLog.create({
            data: {
              channel: NotificationChannel.WHATSAPP,
              recipient,
              template: data.template,
              status: NotificationStatus.FAILED,
              provider: 'meta-whatsapp',
              errorMessage
            }
          });
          await sendNotificationFailureAlert({
            prisma,
            template: data.template,
            channel: 'WHATSAPP',
            recipient,
            errorMessage,
            failureStage: 'WORKER_DELIVERY',
            queueName: 'notifications',
            jobName: job.name,
            jobId: String(job.id ?? 'unknown')
          });
          throw textMessageFailure(job, error, errorMessage);
        }
        };

        // If NONE of the configured channels can currently deliver (e.g. the merchant selected
        // WhatsApp but it's turned off / not provisioned), fall back to EMAIL so the notification
        // still goes out — "if WhatsApp isn't set up or is off, send to email anyway". With email
        // switched off too, what is left is a switched-on channel without a login, which fails and
        // is reported, or nothing: then the store wants no message, and the job is done.
        const isChannelDeliverable = (ch: PrimaryChannel): boolean => {
          if (ch === 'EMAIL') {
            return flags.emailEnabled && Boolean(runtimeConfig.RESEND_API_KEY?.trim()) && Boolean(runtimeConfig.RESEND_FROM?.trim());
          }
          if (ch === 'SMS') {
            return flags.smsEnabled && hasSmsProviderCredentials(runtimeConfig);
          }
          return (
            flags.whatsappEnabled &&
            Boolean(runtimeConfig.META_WHATSAPP_ACCESS_TOKEN) &&
            Boolean(runtimeConfig.META_WHATSAPP_PHONE_NUMBER_ID)
          );
        };
        const deliverableConfigured = channels.filter(isChannelDeliverable);
        const switchedOn = { EMAIL: flags.emailEnabled, SMS: flags.smsEnabled, WHATSAPP: flags.whatsappEnabled };
        const fallbackChannels = channels.filter((channel) => switchedOn[channel]);
        const effectiveChannels: PrimaryChannel[] =
          deliverableConfigured.length > 0 ? deliverableConfigured : flags.emailEnabled ? ['EMAIL'] : fallbackChannels;
        const [firstChoice] = channels;
        if (effectiveChannels.length === 0 && firstChoice) {
          await prisma.notificationLog.create({
            data: {
              channel: NotificationChannel[firstChoice],
              recipient: data.email?.trim() || data.phone?.trim() || 'unknown-recipient',
              template: data.template,
              status: NotificationStatus.FAILED,
              provider: 'config',
              errorMessage: 'Switched off in the store settings — notification skipped'
            }
          });
          return;
        }

        // Fan out to every effective channel; one failing channel does not stop the others. The job
        // then fails, so BullMQ retries it or an operator can replay it, and `isSettled` skips the
        // channels whose message a provider already took. An error worth retrying wins over one that
        // is not; the channel of the latter is noted at once, and left out of the retries.
        // (Channels without a recipient on file are skipped in deliverOne.)
        const { givenUp: givenUpBefore, ...message } = data;
        const givenUp = { ...givenUpBefore };
        const failures: Error[] = [];
        for (const channel of effectiveChannels) {
          if (givenUp[channel] !== undefined) continue;
          try {
            await deliverOne(channel);
          } catch (deliveryError) {
            failures.push(deliveryError instanceof Error ? deliveryError : new Error(String(deliveryError)));
            if (deliveryError instanceof UnrecoverableError && effectiveChannels.length > 1) {
              givenUp[channel] = deliveryError.message;
              await job.updateData({ ...message, givenUp });
            }
          }
        }
        const lost = Object.entries(givenUp).map(([channel, reason]) => `${channel}: ${reason}`);
        const worthRetrying = failures.find((failure) => !(failure instanceof UnrecoverableError));
        const isLastAttempt = (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1);
        if (worthRetrying && !(isLastAttempt && lost.length > 0)) throw worthRetrying;
        if (lost.length > 0) {
          // The job ends here. An operator who replays it wants every missing channel tried once more.
          await job.updateData(message);
          if (worthRetrying) lost.push(worthRetrying.message);
          if (!overtaken) throw new UnrecoverableError(lost.join('; '));
        }
        if (failures[0]) throw failures[0];
      }
    },
    {
      connection,
      maxStalledCount: MAX_STALLED_COUNT_MESSAGES,
      concurrency: CONCURRENT_MESSAGES,
      limiter: { max: MESSAGES_PER_SECOND, duration: 1000 }
    }
  );

  return worker;
}

