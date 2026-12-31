import { PrismaClient, Role } from '@prisma/client';
import Redis from 'ioredis';
import pino from 'pino';
import { decryptOpsConfigValue } from '@common/security/ops-config-crypto';
import { resolveStoreWebsiteUrl, withSavedStoreName, type MissingStoreDetail } from '@common/store/store-identity';
import { ResendAdapter } from './adapters/resend.adapter';

export type TechnicalFailureStage =
  | 'WORKER_DELIVERY'
  | 'WORKER_TERMINAL'
  | 'WORKER_STALL'
  | 'QUEUE_ENQUEUE'
  | 'OUTBOX_DISPATCH'
  | 'ROUTE_HANDLER'
  | 'WEBHOOK_PROCESSING'
  | 'PROVIDER_RUNTIME'
  | 'CORE_LOGIC'
  | 'PROCESS_RESTART';

export type TechnicalFailureChannel = 'EMAIL' | 'SMS' | 'WHATSAPP' | 'UNKNOWN';

export type TechnicalFailureAlertInput = {
  prisma: PrismaClient;
  template: string;
  channel: TechnicalFailureChannel;
  recipient: string;
  errorMessage: string;
  failureStage: TechnicalFailureStage;
  domain?: string;
  component?: string;
  queueName?: string;
  jobName?: string;
  jobId?: string;
  outboxMessageId?: string;
  route?: string;
  method?: string;
  statusCode?: number;
  terminalFailure?: boolean;
  /** The process ends because of this error and is started again by Docker. */
  processCrash?: boolean;
};

export type NotificationFailureStage = TechnicalFailureStage;
export type NotificationFailureChannel = TechnicalFailureChannel;
export type NotificationFailureAlertInput = TechnicalFailureAlertInput;

/**
 * What happened to an alert:
 * - sent: at least one recipient's email was accepted by the provider
 * - suppressed: severity tier or storm cap; the failure is in the logs (and digest)
 * - unconfigured: no Resend key, or nobody to send to
 * - failed: every send was rejected, or the attempt itself threw
 */
export type AlertDeliveryResult = 'sent' | 'suppressed' | 'unconfigured' | 'failed';

const OPS_RUNTIME_NOTIFICATION_KEYS = ['RESEND_API_KEY', 'RESEND_FROM'] as const;

const logger = pino({ name: 'technical-alerts', enabled: process.env.NODE_ENV !== 'test' });

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Severity tiers for technical failure alerts.
 * - critical / high: email sent, subject to the storm cap below
 * - suppressed: no email — failure is already captured by structured logger
 */
const ALERT_SEVERITY_MAP: Record<TechnicalFailureStage, 'critical' | 'high' | 'suppressed'> = {
  PROCESS_RESTART:    'critical',
  WORKER_TERMINAL:    'critical',
  WEBHOOK_PROCESSING: 'critical',
  PROVIDER_RUNTIME:   'critical',
  WORKER_STALL:       'high',    // stalled jobs are operationally significant
  ROUTE_HANDLER:      'high',
  QUEUE_ENQUEUE:      'high',
  OUTBOX_DISPATCH:    'high',
  WORKER_DELIVERY:    'suppressed', // individual notification delivery failures — logged in NotificationLog
  CORE_LOGIC:         'high',       // promoted: infrastructure failures (Redis, BullMQ, audit chain) need visibility
};

/** Window over which repeats of the same failure are capped. */
const ALERT_WINDOW_MS = 15 * 60 * 1000;
/**
 * Terminal failures are usually one lost piece of work each (a refund, a shipment), so
 * several are emailed individually before the cap applies. A provider outage that
 * exhausts hundreds of jobs then produces this many emails plus one digest.
 */
const TERMINAL_ALERTS_PER_WINDOW = 5;
const REPEATABLE_ALERTS_PER_WINDOW = 1;
const MAX_DIGEST_REFERENCES = 50;

type AlertWindow = {
  startedAt: number;
  sent: number;
  suppressed: number;
  references: string[];
  digestTimer: NodeJS.Timeout | null;
};

/**
 * In-process storm cap: failure signature → current window.
 * Resets on process restart (intentional — fresh process = fresh alerting).
 */
const alertWindows = new Map<string, AlertWindow>();

/** Test hook: forget every window and cancel pending digests. */
export function resetTechnicalFailureAlertState(): void {
  for (const window of alertWindows.values()) {
    if (window.digestTimer) clearTimeout(window.digestTimer);
  }
  alertWindows.clear();
  lastKnownAudience = null;
}

/** Strips the parts of an error that differ per occurrence, so repeats share a signature. */
function normalizeErrorSignature(message: string): string {
  return message
    .slice(0, 500)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '#')
    .replace(/[^\s@"'<>]+@[^\s@"'<>]+/g, '#')
    .replace(/\b[a-z]{2,8}_[A-Za-z0-9]{10,}\b/g, '#')
    .replace(/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/g, '#')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Prisma and Postgres texts for a database that is gone, cuts the connection or does not answer. */
const DATABASE_OUTAGE_ERROR = new RegExp(
  [
    "can't reach database server",
    'database server .* was reached but timed out',
    'server has closed the connection',
    'error in postgresql connection',
    'timed out fetching a new connection from the connection pool',
    'unable to start a transaction in the given time',
    'the database system is (starting up|shutting down|in recovery mode|not yet accepting connections)',
    'terminating connection due to administrator command'
  ].join('|'),
  'i'
);

/**
 * One outage makes every route, job and process fail, and that is one event to report. A terminal
 * failure is also a lost piece of work, so it keeps its own alerts, unless it is a run of a
 * schedule (BullMQ names those `repeat:…`): the next run does the same work.
 */
function isDatabaseOutage(input: TechnicalFailureAlertInput): boolean {
  const losesWork = input.terminalFailure === true && !input.jobId?.startsWith('repeat:');
  return !losesWork && DATABASE_OUTAGE_ERROR.test(input.errorMessage);
}

const DATABASE_OUTAGE_KEY = 'notifications:alert-sent:database-outage';
/** How soon a process asks again whether the one that took on the outage mail got it out. */
const DATABASE_OUTAGE_RECHECK_MS = 30 * 1000;

/** Runs one command on a connection of its own, as this module is used by processes with different clients. */
async function withRedis<T>(run: (redis: Redis) => Promise<T>): Promise<T> {
  const url = process.env.REDIS_URL?.trim();
  if (!url) throw new Error('REDIS_URL is not set');
  const redis = new Redis(url, {
    lazyConnect: true,
    family: 4,
    connectTimeout: 1_000,
    commandTimeout: 1_000,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null
  });
  redis.on('error', () => undefined);
  try {
    await redis.connect();
    return await run(redis);
  } finally {
    redis.disconnect();
  }
}

/** False when this mail already went out in the current window, from any process. Without Redis it is sent. */
async function claimSharedMail(key: string): Promise<boolean> {
  try {
    return (await withRedis((redis) => redis.set(key, '1', 'PX', ALERT_WINDOW_MS, 'NX'))) === 'OK';
  } catch (error) {
    logger.warn({ error: errorText(error), key }, 'Redis did not answer; sending the alert from this process');
    return true;
  }
}

async function releaseSharedMail(key: string): Promise<void> {
  try {
    await withRedis((redis) => redis.del(key));
  } catch (error) {
    logger.warn({ error: errorText(error), key }, 'Could not leave the alert to another process');
  }
}

/** Two alerts are repeats of each other only if every one of these matches. */
function buildAlertSignature(input: TechnicalFailureAlertInput): string {
  if (isDatabaseOutage(input)) return 'database-outage';
  return [
    input.failureStage,
    input.domain ?? 'system',
    input.component ?? 'unknown',
    input.template,
    input.queueName ?? '',
    input.jobName ?? '',
    `${input.method ?? ''} ${input.route ?? ''}`,
    input.terminalFailure ? 'terminal' : 'retryable',
    normalizeErrorSignature(input.errorMessage)
  ].join('|');
}

function describeOccurrence(input: TechnicalFailureAlertInput): string {
  return [input.jobId ? `job ${input.jobId}` : null, input.outboxMessageId ? `outbox ${input.outboxMessageId}` : null, input.recipient]
    .filter(Boolean)
    .join(', ');
}

/**
 * Takes a send slot in the failure's current window. Slots are taken before the send
 * so that alerts raised at the same moment are capped too; a failed send gives its slot
 * back, so it can never silence the next occurrence.
 */
function acquireAlertSlot(input: TechnicalFailureAlertInput): AlertWindow | null {
  const now = Date.now();
  for (const [key, window] of alertWindows) {
    if (now - window.startedAt >= ALERT_WINDOW_MS && !window.digestTimer) alertWindows.delete(key);
  }
  const signature = buildAlertSignature(input);
  let window = alertWindows.get(signature);
  if (!window || now - window.startedAt >= ALERT_WINDOW_MS) {
    window = { startedAt: now, sent: 0, suppressed: 0, references: [], digestTimer: null };
    alertWindows.set(signature, window);
  }
  const isOutage = isDatabaseOutage(input);
  const limit = input.terminalFailure && !isOutage ? TERMINAL_ALERTS_PER_WINDOW : REPEATABLE_ALERTS_PER_WINDOW;
  if (window.sent < limit) {
    window.sent += 1;
    return window;
  }

  window.suppressed += 1;
  if (window.references.length < MAX_DIGEST_REFERENCES) {
    window.references.push(describeOccurrence(input));
  }
  // No digest for an outage: what is held back is the same event again.
  if (!window.digestTimer && !isOutage) {
    const open = window;
    window.digestTimer = setTimeout(() => {
      open.digestTimer = null;
      void sendAlertDigest(input, open);
    }, Math.max(0, window.startedAt + ALERT_WINDOW_MS - now));
    // Never keeps a shutting-down process alive; the occurrences are in the logs.
    window.digestTimer.unref();
  }
  return null;
}

/** One email accounting for every occurrence the cap held back. */
async function sendAlertDigest(input: TechnicalFailureAlertInput, window: AlertWindow): Promise<void> {
  const unlisted = window.suppressed - window.references.length;
  const result = await deliverFailureEmail({
    ...input,
    errorMessage:
      `${window.suppressed} more occurrence(s) of this failure since ${new Date(window.startedAt).toISOString()} ` +
      `were not emailed individually: ${window.references.join('; ')}${unlisted > 0 ? `; and ${unlisted} more` : ''}. ` +
      `Last seen error: ${input.errorMessage}`
  });
  if (result !== 'sent') {
    logger.error(
      { template: input.template, component: input.component, suppressed: window.suppressed, result },
      'Alert digest was not delivered'
    );
  }
}

/**
 * Resend settings for alerts: environment first, then the Ops config overlay on top, the
 * same precedence as every other notification path. Unlike those, a database or decrypt
 * failure falls back to the environment: alerts matter most when something is broken.
 */
async function resolveRuntimeConfig(prisma: PrismaClient): Promise<{ apiKey: string; from: string }> {
  const config: Partial<Record<string, string>> = {};
  for (const key of OPS_RUNTIME_NOTIFICATION_KEYS) {
    config[key] = process.env[key];
  }
  try {
    const rows = await prisma.opsConfigSecret.findMany({
      where: { isActive: true, secretKey: { in: [...OPS_RUNTIME_NOTIFICATION_KEYS] } },
      select: { secretKey: true, encryptedValue: true }
    });
    for (const row of rows) {
      try {
        config[row.secretKey] = decryptOpsConfigValue(row.encryptedValue);
      } catch {
        logger.error({ secretKey: row.secretKey }, 'Stored alert setting could not be decrypted; using the environment value');
      }
    }
  } catch (error) {
    logger.error({ error: errorText(error) }, 'Alert settings could not be read; using environment values');
  }
  return {
    apiKey: (config.RESEND_API_KEY ?? '').trim(),
    from: config.RESEND_FROM?.trim() || 'noreply@example.com'
  };
}

/** `clientName` always says which store it is; `storeName` is only what the merchant saved. */
type StoreDescription = { clientName: string; websiteUrl: string; storeName: string | null };

type AlertAudience = StoreDescription & { recipients: string[] };

/** Last audience read successfully, so a database outage can still be reported. */
let lastKnownAudience: AlertAudience | null = null;

/** `ADMIN_ALERT_EMAIL`, for when no staff member can be told. The sample of .env.example is no mailbox. */
function fallbackRecipients(): string[] {
  const email = (process.env.ADMIN_ALERT_EMAIL ?? '').trim().toLowerCase();
  return email.includes('@') && !email.endsWith('@example.com') ? [email] : [];
}

/** Active operators and admins; `ADMIN_ALERT_EMAIL` when there are none or they cannot be read. */
async function resolveAlertAudience(prisma: PrismaClient): Promise<AlertAudience> {
  const audience = await resolveStaffAudience(prisma);
  return audience.recipients.length > 0 ? audience : { ...audience, recipients: fallbackRecipients() };
}

async function resolveStaffAudience(prisma: PrismaClient): Promise<AlertAudience> {
  try {
    const [recipients, metadata] = await Promise.all([
      resolveFailureAlertRecipients(prisma),
      resolveClientMetadata(prisma)
    ]);
    lastKnownAudience = { recipients, ...metadata };
    return lastKnownAudience;
  } catch (error) {
    if (!lastKnownAudience && fallbackRecipients().length === 0) throw error;
    logger.error(
      { error: errorText(error) },
      `Alert recipients could not be read; using ${lastKnownAudience ? 'the last known list' : 'ADMIN_ALERT_EMAIL'}`
    );
    return lastKnownAudience ?? { recipients: [], ...describeStore(null) };
  }
}

/**
 * Reads the alert recipients now and every hour, so that a process whose very first alert is about
 * the database being away knows whom to tell.
 *
 * @param prisma - The process's client.
 * @returns Stops the hourly read.
 */
export function keepAlertAudienceKnown(prisma: PrismaClient): () => void {
  const read = () => {
    resolveAlertAudience(prisma).catch((error: unknown) => {
      logger.error({ error: errorText(error) }, 'Alert recipients could not be read');
    });
  };
  read();
  const timer = setInterval(read, 60 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}

/** Sends one template to every active ops user and admin, or else to `ADMIN_ALERT_EMAIL`. Never throws. */
async function emailAlertAudience(
  prisma: PrismaClient,
  template: string,
  data: Record<string, unknown>,
  context: Record<string, unknown>
): Promise<AlertDeliveryResult> {
  try {
    const { apiKey, from } = await resolveRuntimeConfig(prisma);
    if (!apiKey) {
      logger.error(context, 'ALERT NOT SENT: RESEND_API_KEY is not set in the environment or in Ops config');
      return 'unconfigured';
    }
    const { recipients, clientName, websiteUrl, storeName } = await resolveAlertAudience(prisma);
    if (recipients.length === 0) {
      logger.error(context, 'ALERT NOT SENT: there is no active ops user or admin with an email address, and ADMIN_ALERT_EMAIL is not set');
      return 'unconfigured';
    }

    const adapter = new ResendAdapter({ apiKey, fromEmail: from });
    const emailData = withSavedStoreName({ ...data, clientName, websiteUrl }, storeName);
    const results = await Promise.allSettled(
      recipients.map((to) => adapter.sendEmail({ to, template, data: emailData }))
    );
    const rejected = results.filter((result) => result.status === 'rejected');
    if (rejected.length > 0) {
      logger.error(
        {
          ...context,
          recipients: recipients.length,
          rejected: rejected.length,
          // The provider's text is not ours; make sure it can never echo the key.
          error: errorText(rejected[0]?.reason).replaceAll(apiKey, '[REDACTED]')
        },
        'Alert email was rejected'
      );
    }
    return rejected.length < results.length ? 'sent' : 'failed';
  } catch (error) {
    logger.error({ ...context, error: errorText(error) }, 'ALERT NOT SENT: delivery attempt failed');
    return 'failed';
  }
}

/** Row in OpsUser that audit entries without a signed-in operator point to. No person and no mailbox. */
export const OPS_SYSTEM_ACTOR_EMAIL = 'ops-system@local.internal';

async function resolveFailureAlertRecipients(prisma: PrismaClient): Promise<string[]> {
  const [opsUsers, adminUsers] = await Promise.all([
    prisma.opsUser.findMany({
      where: { isActive: true },
      select: { email: true }
    }),
    prisma.user.findMany({
      where: {
        role: Role.ADMIN,
        isBanned: false,
        email: { not: null }
      },
      select: { email: true }
    })
  ]);

  const recipients = new Set<string>();
  for (const user of opsUsers) {
    const email = user.email?.trim().toLowerCase();
    // Older versions created this row active.
    if (email && email !== OPS_SYSTEM_ACTOR_EMAIL) {
      recipients.add(email);
    }
  }
  for (const user of adminUsers) {
    const email = user.email?.trim().toLowerCase();
    if (email) {
      recipients.add(email);
    }
  }

  return [...recipients];
}

async function resolveClientMetadata(prisma: PrismaClient): Promise<StoreDescription> {
  const settings = await prisma.storeSettings.findUnique({
    where: { singletonKey: 'default' },
    select: {
      storeName: true,
      websiteUrl: true
    }
  });
  return describeStore(settings);
}

function describeStore(settings: { storeName: string | null; websiteUrl: string | null } | null): StoreDescription {
  const websiteUrl = resolveStoreWebsiteUrl(settings);
  // An unnamed store is still identifiable by its address.
  const clientName = (settings?.storeName ?? '').trim() || websiteUrl.replace(/^https?:\/\//, '') || 'Unnamed store';

  return { clientName, websiteUrl: websiteUrl || 'no website address set', storeName: settings?.storeName ?? null };
}

function deliverFailureEmail(input: TechnicalFailureAlertInput): Promise<AlertDeliveryResult> {
  return emailAlertAudience(
    input.prisma,
    'NotificationDeliveryFailure',
    {
      template: input.template,
      channel: input.channel,
      recipient: input.recipient,
      errorMessage: input.errorMessage,
      failureStage: input.failureStage,
      queueName: input.queueName ?? 'unknown',
      jobName: input.jobName ?? 'unknown',
      jobId: input.jobId ?? 'unknown',
      outboxMessageId: input.outboxMessageId ?? 'n/a',
      domain: input.domain ?? 'system',
      component: input.component ?? 'unknown-component',
      route: input.route ?? 'n/a',
      method: input.method ?? 'n/a',
      statusCode: input.statusCode ?? 500,
      terminalFailure: input.terminalFailure ?? false
    },
    { template: input.template, failureStage: input.failureStage, component: input.component }
  );
}

/**
 * Sends a technical failure alert email to active ops identities and verified admin
 * users. Best-effort: it never throws, and says in the logs why an alert was not sent.
 *
 * Repeats of the same failure are capped per 15-minute window and then summed up in one
 * digest. The first alert of a distinct failure is always sent. A database outage is one failure
 * for all processes together, mailed again only if it still lasts after the window.
 *
 * @returns What happened to it. A caller that alerts only once about something must not record it
 *   as told when this is 'failed'.
 */
export async function sendTechnicalFailureAlert(alert: TechnicalFailureAlertInput): Promise<AlertDeliveryResult> {
  // A thrown value that is not an Error has no message. Callers do not wait for this promise, and
  // an unhandled rejection stops the process.
  const input: TechnicalFailureAlertInput = { ...alert, errorMessage: String(alert.errorMessage ?? 'Unknown error') };
  if (input.template === 'NotificationDeliveryFailure') {
    return 'suppressed';
  }
  if (ALERT_SEVERITY_MAP[input.failureStage] === 'suppressed') {
    return 'suppressed';
  }
  // A process that crashes after every start has forgotten its earlier alerts each time.
  if (input.processCrash) {
    const key = `notifications:alert-sent:crash:${input.component ?? 'unknown'}`;
    if (!(await claimSharedMail(key))) return 'suppressed';
    const crashResult = await deliverFailureEmail(input);
    if (crashResult !== 'sent') await releaseSharedMail(key);
    return crashResult;
  }
  // A restart raises a handful of one-off alerts at most; none may be held back.
  if (input.failureStage === 'PROCESS_RESTART') {
    return deliverFailureEmail(input);
  }
  const window = acquireAlertSlot(input);
  if (!window) {
    return 'suppressed';
  }
  const isOutage = isDatabaseOutage(input);
  if (isOutage && !(await claimSharedMail(DATABASE_OUTAGE_KEY))) {
    window.startedAt = Date.now() - ALERT_WINDOW_MS + DATABASE_OUTAGE_RECHECK_MS;
    return 'suppressed';
  }
  const result = await deliverFailureEmail(input);
  if (result !== 'sent') {
    window.sent -= 1;
    if (isOutage) await releaseSharedMail(DATABASE_OUTAGE_KEY);
  }
  return result;
}

export type LowStockAlertItem = { sku: string; quantity: number; lowStockThreshold: number };

/**
 * Emails the low-stock report to ops and admin users. A business event, not a technical
 * failure: it has its own template and is never held back by the storm cap. The caller
 * must check the result before recording the items as alerted.
 */
export async function sendLowStockAlert(input: {
  prisma: PrismaClient;
  items: LowStockAlertItem[];
}): Promise<AlertDeliveryResult> {
  return emailAlertAudience(input.prisma, 'LowStockAlert', { items: input.items }, { template: 'LowStockAlert' });
}

/**
 * Reminds ops and admin users which store details are still blank. A task for the merchant,
 * not a technical failure, so it does not use the failure template or count against its cap.
 */
export async function sendStoreSetupReminder(input: {
  prisma: PrismaClient;
  missing: MissingStoreDetail[];
}): Promise<AlertDeliveryResult> {
  return emailAlertAudience(
    input.prisma,
    'StoreSetupIncomplete',
    { missing: input.missing },
    { template: 'StoreSetupIncomplete' }
  );
}

export type ProcessRestartAlertInput = {
  prisma: PrismaClient;
  requestedBy: string;
  scheduledFor: string;
  jobId: string;
};

/**
 * Fires a pre-exit alert email to all active ops users and verified admin users
 * immediately before process.exit(0) triggers a scheduled restart.
 * Best-effort — never throws so it cannot block the exit.
 */
export async function sendProcessRestartAlert(input: ProcessRestartAlertInput): Promise<void> {
  await emailAlertAudience(
    input.prisma,
    'ProcessRestartAlert',
    { requestedBy: input.requestedBy, scheduledFor: input.scheduledFor, jobId: input.jobId },
    { template: 'ProcessRestartAlert', jobId: input.jobId }
  );
}

/**
 * Backward-compatible wrapper for existing notification failure alert call sites.
 */
export async function sendNotificationFailureAlert(input: NotificationFailureAlertInput): Promise<void> {
  await sendTechnicalFailureAlert(input);
}
