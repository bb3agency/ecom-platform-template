import { Prisma, PrismaClient, Role, User } from '@prisma/client';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import {
  getAuthDevOtp,
  isAuthDevBypassEnabled,
  isDevelopmentLikeNodeEnv,
  withDevOtpField
} from '@common/auth/auth-dev-bypass';
import { isTurnstileVerificationEnabled } from '@common/auth/auth-turnstile';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { recordAuthAbuseEscalation, recordAuthChallenge, recordAuthRiskSignal } from '@common/observability/metrics';
import { isMatchedOtpUsable, normalizeOtpCode } from '@common/auth/otp-code.js';
import { resolveAdminPermissions } from '@common/auth/admin-permissions';
import { lockUserRow } from '@common/auth/lock-user-row';
import { deletePendingCodes, resetLinkPauseKey } from '@common/auth/pending-codes';
import { resolveNotificationRuntimeConfig } from '@common/notifications/notification-runtime-config';
import {
  assertOtpChannelDeliverable,
  resolveOtpChannelForTemplate,
  resolveOtpDeliveryChannels
} from '@common/notifications/otp-deliverability';
import { sendNotificationFailureAlert, sendTechnicalFailureAlert } from '@modules/notifications/notification-failure-alert';
import { normalisePhone, phoneSpellings } from '@common/rate-limit/phone-number';
import { countInWindow, endFullCounter } from '@common/redis/window-counter';
import { isSharedClientAddress } from '@common/security/shared-client-address';
import { isProductionLikeEnv } from '@common/security/webhook-allowlist';
import { OtpChannel } from './otp-channel';

type PublicUser = {
  id: string;
  email: string | null;
  phone: string;
  firstName: string | null;
  lastName: string | null;
  role: Role;
  isVerified: boolean;
};

type RegisterInput = {
  firstName: string;
  lastName: string;
  /** Optional for email-based registration. Required implicitly for OTP signup (separate endpoint). */
  phone?: string | null;
  email: string;
  password: string;
  turnstileToken?: string;
};

type LoginInput = {
  /** Accepts either an email address or a phone number. */
  identifier: string;
  password: string;
  turnstileToken?: string;
};

type CheckIdentifierInput = {
  identifier: string;
};

type OtpInput = {
  phone: string;
  channel?: OtpChannel;
  email?: string;
  turnstileToken?: string;
};

type ForgotPasswordInput = {
  email: string;
  turnstileToken?: string;
};

type ResetPasswordInput = {
  token: string;
  password: string;
  confirmPassword: string;
};

type VerifyOtpInput = {
  phone: string;
  otp: string;
};

type VerifyOtpSignupInput = {
  phone: string;
  otp: string;
  firstName?: string;
  lastName?: string;
  email?: string;
};

type AuthResult = {
  accessToken: string;
  refreshToken: string;
  user: PublicUser;
};

/**
 * Concurrency grace for single-use refresh tokens (Auth0-style "reuse interval").
 * Long enough for a browser's parallel 401-retry burst, short enough that a
 * replayed token is treated as theft almost immediately. Tightened from 60s to
 * 10s for pentest F-2 (2026-08-15).
 */
const REFRESH_REUSE_GRACE_MS = 10_000;

const OTP_TTL_SECONDS = 5 * 60;
const OTP_RESEND_SECONDS = 60;
const PASSWORD_RESET_RESEND_SECONDS = 60;
const OTP_MAX_ATTEMPTS = 3;
const OTP_ATTEMPT_WINDOW_SECONDS = 15 * 60;
/** Stored with a sign-in code in place of the account id when the number had no account yet. */
const OTP_FOR_SIGNUP = 'new';
/** Only misses count: someone testing a list mostly misses, customers mostly hit. */
const CHECK_IDENTIFIER_CAP = { maxMisses: 60, windowSeconds: 60 * 60 };
/** For an address that stands for many visitors: resets quickly, so one script cannot use it up for long. */
const CHECK_IDENTIFIER_SHARED_ADDRESS_CAP = { maxMisses: 10, windowSeconds: 60 };
const SHARED_ADDRESS_REPORT_MS = 60 * 60 * 1000;
const ACCESS_TOKEN_TTL = '15m';
const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TOKEN_BYTES = 24;
const PASSWORD_RESET_TOKEN_TTL_MS = 60 * 60 * 1000;
const LOGIN_ATTEMPT_WINDOW_SECONDS = 15 * 60;
const LOGIN_LOCK_THRESHOLD = 5;
const LOGIN_LOCK_BASE_SECONDS = 5 * 60;
const LOGIN_LOCK_MAX_SECONDS = 60 * 60;
const CHALLENGE_ATTEMPT_WINDOW_SECONDS = 10 * 60;
const CHALLENGE_LOCK_THRESHOLD = 3;
const CHALLENGE_LOCK_SECONDS = 15 * 60;
const RISK_SIGNAL_WINDOW_SECONDS = 60;
const RISK_BURST_THRESHOLD = 12;

type LoginContext = {
  clientIp?: string;
  audience?: AuthAudience;
  skipClearOnSuccess?: boolean;
  risk?: AbuseRiskContext;
};

type AuthAudience = 'customer' | 'admin';
type AbuseRiskContext = {
  sessionId?: string;
  deviceFingerprint?: string;
  tlsFingerprint?: string;
  userAgent?: string;
};

type TokenIssueContext = {
  sessionId: string;
  deviceKeyHash: string;
};

function sanitizeUser(user: User): PublicUser {
  return {
    id: user.id,
    email: user.email,
    phone: user.phone ?? '',
    firstName: user.firstName,
    lastName: user.lastName,
    role: user.role,
    isVerified: user.isVerified
  };
}

function resolveOtpForHash(rawOtp: string): string {
  const normalized = normalizeOtpCode(rawOtp);
  if (normalized.length !== 6) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'OTP must be exactly 6 digits', 400, {
      kind: 'validation',
      hintKey: 'otp_invalid_format'
    });
  }
  return normalized;
}

function hashOtp(otp: string): string {
  return crypto.createHash('sha256').update(otp).digest('hex');
}

function generateOtp(): string {
  return crypto.randomInt(100000, 999999).toString();
}

function stableHash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Refresh-token storage hash. bcrypt reads only the first 72 bytes of its input, and the
 * first 72 bytes of every HS256 refresh JWT issued to one user are identical (fixed header
 * plus the start of the payload, which is the user id), so bcrypt over the raw JWT never
 * covered the token. A SHA-256 digest covers the whole high-entropy signed token; a bcrypt
 * work factor adds nothing for a 256-bit secret. The prefix keeps legacy bcrypt rows
 * verifiable until they expire (7d).
 */
const REFRESH_HASH_PREFIX = 'sha256:';

function hashRefreshToken(refreshToken: string): string {
  return `${REFRESH_HASH_PREFIX}${stableHash(refreshToken)}`;
}

async function refreshTokenMatchesHash(refreshToken: string, storedHash: string): Promise<boolean> {
  if (storedHash.startsWith(REFRESH_HASH_PREFIX)) {
    const expected = Buffer.from(storedHash.slice(REFRESH_HASH_PREFIX.length), 'hex');
    const actual = Buffer.from(stableHash(refreshToken), 'hex');
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }
  // Legacy bcrypt row (issued before the SHA-256 switch). Only meaningful together with
  // the JWT signature + jti lookup the caller has already performed.
  return bcrypt.compare(refreshToken, storedHash);
}

export class AuthService {
  private sharedAddressReportedAt = 0;

  constructor(private readonly fastify: FastifyInstance) {}

  async getCustomerOtpChannelConfig(): Promise<{ channel: OtpChannel; availableChannels: OtpChannel[] }> {
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: 'default' },
      select: {
        notifyEmailEnabled: true,
        notifySmsEnabled: true,
        notifyWhatsappEnabled: true,
        primaryNotificationChannels: true
      }
    });
    const runtime = await resolveNotificationRuntimeConfig(this.fastify.prisma);
    const storeFlags = settings
      ? {
          emailEnabled: settings.notifyEmailEnabled,
          smsEnabled: settings.notifySmsEnabled,
          whatsappEnabled: settings.notifyWhatsappEnabled
        }
      : undefined;
    // The same rule sendOtp uses, so the screens name the channel the code really takes.
    const { channels, primaryChannel } = resolveOtpDeliveryChannels({
      templateKey: 'CustomerOtpVerification',
      storeFlags,
      primaryChannels: settings?.primaryNotificationChannels,
      runtime
    });
    return { channel: primaryChannel, availableChannels: channels };
  }

  async getAdminOtpChannelConfig(): Promise<{ channel: OtpChannel; availableChannels: OtpChannel[] }> {
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: 'default' },
      select: {
        notifyEmailEnabled: true,
        notifySmsEnabled: true,
        notifyWhatsappEnabled: true,
        primaryNotificationChannels: true
      }
    });
    const runtime = await resolveNotificationRuntimeConfig(this.fastify.prisma);
    const storeFlags = settings
      ? {
          emailEnabled: settings.notifyEmailEnabled,
          smsEnabled: settings.notifySmsEnabled,
          whatsappEnabled: settings.notifyWhatsappEnabled
        }
      : undefined;
    const resolved = resolveOtpChannelForTemplate({
      templateKey: 'OtpVerification',
      storeFlags,
      primaryChannels: settings?.primaryNotificationChannels,
      runtime,
      preferEmail: true
    });
    return { channel: resolved.channel, availableChannels: resolved.availableChannels };
  }

  private resolveRefreshSecret(): string {
    const secret = process.env.JWT_REFRESH_SECRET?.trim();
    if (!secret) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'JWT_REFRESH_SECRET is not configured', 500);
    }
    return secret;
  }

  /**
   * Binds refresh tokens to the device's User-Agent only.
   *
   * Client IP is deliberately NOT part of this binding. Mobile carriers rotate the
   * egress IP constantly (carrier-grade NAT, cell↔Wi-Fi handoff, VPN), and office
   * networks load-balance across multiple egress IPs. Including the IP meant a mere
   * network change between login and the next refresh produced a device mismatch,
   * which revokes the WHOLE session (see `refresh`) — the exact "logged out on reload /
   * works on desktop, drops on mobile" session-persistence failure. IP is still
   * captured as a soft abuse/risk signal elsewhere; it is just not a hard trust anchor
   * for session continuity. Client-supplied fingerprint headers remain ignored for
   * binding (spoofable), so the signed JWT + jti lookup and the full-token SHA-256 hash stay the stolen-cookie defense.
   */
  /**
   * Ties a session to the kind of browser it started in. Version and build numbers are left out:
   * browsers update themselves every few weeks, and each update used to end every session.
   */
  private deriveDeviceKeyHash(context?: LoginContext): string {
    const userAgent = context?.risk?.userAgent?.trim() || 'unknown-agent';
    const browser = userAgent.replace(/Build\/[^;)\s]+/g, 'Build').replace(/\d+(?:[._]\d+)*/g, '#');
    return stableHash(`ua|${browser}`);
  }

  /** Also accepts the exact browser string, which is what sessions from before the change hold. */
  private isSameDevice(storedHash: string, context?: LoginContext): boolean {
    const userAgent = context?.risk?.userAgent?.trim() || 'unknown-agent';
    return (
      storedHash === this.deriveDeviceKeyHash(context) || storedHash === stableHash(`ua|${userAgent}`)
    );
  }

  /** Always server-made: a client-chosen id could merge or split the token families that logout and reuse detection revoke. */
  private deriveTokenIssueContext(context?: LoginContext): TokenIssueContext {
    return {
      sessionId: crypto.randomUUID(),
      deviceKeyHash: this.deriveDeviceKeyHash(context)
    };
  }

  private async enqueueOutboxMessage(
    queueName: 'notifications',
    jobName: string,
    payload: Record<string, unknown>,
    jobId?: string
  ): Promise<void> {
    // BullMQ does not allow colons in jobIds. Sanitize by replacing with hyphens.
    const sanitizedJobId = jobId ? jobId.replace(/:/g, '-') : undefined;

    const outboxDelegate = (this.fastify as { prisma?: PrismaClient }).prisma?.outboxMessage;
    if (outboxDelegate) {
      await outboxDelegate.create({
        data: {
          queueName,
          jobName,
          payload: payload as Prisma.InputJsonValue,
          ...(sanitizedJobId ? { jobId: sanitizedJobId } : {})
        }
      });
      return;
    }

    await this.fastify.queues[queueName].add(jobName, payload, sanitizedJobId ? { jobId: sanitizedJobId } : undefined);
  }

  private async validateAuthChallenge(args: {
    action: 'login' | 'register' | 'forgot-password' | 'send-otp';
    token?: string;
    clientIp?: string;
    subject?: string;
    risk?: AbuseRiskContext;
  }): Promise<void> {
    if (args.clientIp) {
      await this.assertChallengeNotTemporarilyBlocked(args.action, args.subject ?? 'anonymous', args.clientIp);
      const riskLock = await this.observeRiskSignals(args.action, args.subject ?? 'anonymous', args.clientIp, args.risk);
      if (riskLock !== null) {
        throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Suspicious challenge traffic detected. Try again later.', 429, {
          retryAfterSeconds: riskLock
        });
      }
    }
    if (!isTurnstileVerificationEnabled()) {
      recordAuthChallenge(args.action, 'skipped');
      return;
    }
    const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
    if (!secret) {
      recordAuthChallenge(args.action, 'skipped');
      return;
    }
    if (!args.token) {
      recordAuthChallenge(args.action, 'failed');
      if (args.clientIp) {
        const lockSeconds = await this.registerChallengeFailure(args.action, args.subject ?? 'anonymous', args.clientIp);
        if (lockSeconds !== null) {
          throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many challenge failures. Try again later.', 429, {
            retryAfterSeconds: lockSeconds
          });
        }
      }
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Challenge token is required', 400);
    }

    try {
      const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          secret,
          response: args.token,
          ...(args.clientIp ? { remoteip: args.clientIp } : {})
        }),
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) {
        recordAuthChallenge(args.action, 'error');
        throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Challenge verification is unavailable', 502);
      }
      const payload = (await response.json()) as { success?: boolean };
      if (!payload.success) {
        recordAuthChallenge(args.action, 'failed');
        if (args.clientIp) {
          const lockSeconds = await this.registerChallengeFailure(args.action, args.subject ?? 'anonymous', args.clientIp);
          if (lockSeconds !== null) {
            throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many challenge failures. Try again later.', 429, {
              retryAfterSeconds: lockSeconds
            });
          }
        }
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Challenge verification failed', 400);
      }
      if (args.clientIp) {
        await this.clearChallengeFailures(args.action, args.subject ?? 'anonymous', args.clientIp);
      }
      recordAuthChallenge(args.action, 'passed');
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      recordAuthChallenge(args.action, 'error');
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Challenge verification is unavailable', 502);
    }
  }

  private normalizeCredentialIdentifier(identifier: string): string {
    return identifier.trim().toLowerCase();
  }

  private getChallengeAttemptKeys(
    action: 'login' | 'register' | 'forgot-password' | 'send-otp',
    subject: string,
    clientIp: string
  ): { attemptsKey: string; lockKey: string } {
    const normalized = this.normalizeCredentialIdentifier(subject);
    const base = `auth:challenge:${action}:${normalized}:${clientIp}`;
    return {
      attemptsKey: `${base}:count`,
      lockKey: `${base}:lock`
    };
  }

  private async observeRiskSignals(
    action: 'login' | 'register' | 'forgot-password' | 'send-otp',
    subject: string,
    clientIp: string,
    risk?: AbuseRiskContext
  ): Promise<number | null> {
    const normalizedSubject = this.normalizeCredentialIdentifier(subject);
    const minuteBucket = Math.floor(Date.now() / 60000);
    const burstKey = `auth:risk:burst:${action}:${normalizedSubject}:${clientIp}:${minuteBucket}`;
    const burstCount = await countInWindow(this.fastify.redis, burstKey, RISK_SIGNAL_WINDOW_SECONDS + 30);

    const signals: Array<{ name: 'session' | 'device' | 'tls_fingerprint' | 'user_agent'; value: string | undefined }> = [
      { name: 'session', value: risk?.sessionId },
      { name: 'device', value: risk?.deviceFingerprint },
      { name: 'tls_fingerprint', value: risk?.tlsFingerprint },
      { name: 'user_agent', value: risk?.userAgent }
    ];

    for (const signal of signals) {
      if (!signal.value?.trim()) {
        recordAuthRiskSignal(action, signal.name, 'missing');
        continue;
      }
      recordAuthRiskSignal(action, signal.name, 'observed');
    }

    const suspiciousSignals = signals.filter((signal) => !signal.value?.trim()).length;
    if (suspiciousSignals >= 2 || burstCount > RISK_BURST_THRESHOLD) {
      recordAuthRiskSignal(action, 'burst_anomaly', 'suspicious');
    } else {
      recordAuthRiskSignal(action, 'burst_anomaly', 'observed');
    }

    if (burstCount > RISK_BURST_THRESHOLD) {
      const { lockKey } = this.getChallengeAttemptKeys(action, subject, clientIp);
      await this.fastify.redis.set(lockKey, '1', 'EX', CHALLENGE_LOCK_SECONDS);
      recordAuthAbuseEscalation(action, 'temporary_block', 'blocked');
      return CHALLENGE_LOCK_SECONDS;
    }

    return null;
  }

  private async assertChallengeNotTemporarilyBlocked(
    action: 'login' | 'register' | 'forgot-password' | 'send-otp',
    subject: string,
    clientIp: string
  ): Promise<void> {
    const { lockKey } = this.getChallengeAttemptKeys(action, subject, clientIp);
    const ttl = await this.fastify.redis.ttl(lockKey);
    if (ttl > 0) {
      recordAuthAbuseEscalation(action, 'temporary_block', 'blocked');
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many challenge failures. Try again later.', 429, {
        retryAfterSeconds: ttl
      });
    }
  }

  private async clearChallengeFailures(
    action: 'login' | 'register' | 'forgot-password' | 'send-otp',
    subject: string,
    clientIp: string
  ): Promise<void> {
    const { attemptsKey, lockKey } = this.getChallengeAttemptKeys(action, subject, clientIp);
    await this.fastify.redis.del(attemptsKey, lockKey);
    recordAuthAbuseEscalation(action, 'challenge', 'cleared');
  }

  private async registerChallengeFailure(
    action: 'login' | 'register' | 'forgot-password' | 'send-otp',
    subject: string,
    clientIp: string
  ): Promise<number | null> {
    const { attemptsKey, lockKey } = this.getChallengeAttemptKeys(action, subject, clientIp);
    const failures = await countInWindow(this.fastify.redis, attemptsKey, CHALLENGE_ATTEMPT_WINDOW_SECONDS);
    recordAuthAbuseEscalation(action, 'challenge', 'observed');
    if (failures < CHALLENGE_LOCK_THRESHOLD) {
      return null;
    }
    await this.fastify.redis.set(lockKey, '1', 'EX', CHALLENGE_LOCK_SECONDS);
    recordAuthAbuseEscalation(action, 'temporary_block', 'blocked');
    return CHALLENGE_LOCK_SECONDS;
  }

  private getAuthAttemptKeys(identifier: string, clientIp: string, audience: AuthAudience): {
    attemptsKey: string;
    lockKey: string;
  } {
    const normalized = this.normalizeCredentialIdentifier(identifier);
    const base = `auth:attempts:${audience}:${normalized}:${clientIp}`;
    return {
      attemptsKey: `${base}:count`,
      lockKey: `${base}:lock`
    };
  }

  private async resolveActiveLockSeconds(
    identifier: string,
    clientIp: string,
    audience: AuthAudience
  ): Promise<number | null> {
    const { lockKey } = this.getAuthAttemptKeys(identifier, clientIp, audience);
    const ttl = await this.fastify.redis.ttl(lockKey);
    if (ttl <= 0) {
      return null;
    }
    return ttl;
  }

  private async assertAuthNotTemporarilyLocked(
    identifier: string,
    clientIp: string,
    audience: AuthAudience
  ): Promise<void> {
    const retryAfterSeconds = await this.resolveActiveLockSeconds(identifier, clientIp, audience);
    if (retryAfterSeconds !== null) {
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many attempts. Try again later.', 429, {
        retryAfterSeconds
      });
    }
  }

  private async clearFailedAuthAttempts(identifier: string, clientIp: string, audience: AuthAudience): Promise<void> {
    const { attemptsKey, lockKey } = this.getAuthAttemptKeys(identifier, clientIp, audience);
    await this.fastify.redis.del(attemptsKey, lockKey);
  }

  private async registerFailedAuthAttempt(
    identifier: string,
    clientIp: string,
    audience: AuthAudience
  ): Promise<number | null> {
    const { attemptsKey, lockKey } = this.getAuthAttemptKeys(identifier, clientIp, audience);
    const failures = await countInWindow(this.fastify.redis, attemptsKey, LOGIN_ATTEMPT_WINDOW_SECONDS);

    if (failures < LOGIN_LOCK_THRESHOLD) {
      return null;
    }

    const lockLevel = failures - LOGIN_LOCK_THRESHOLD;
    const lockSeconds = Math.min(LOGIN_LOCK_BASE_SECONDS * 2 ** lockLevel, LOGIN_LOCK_MAX_SECONDS);
    await this.fastify.redis.set(lockKey, '1', 'EX', lockSeconds);
    return lockSeconds;
  }

  /** Phone-only failure counter: never keyed by client-controlled headers or IP. */
  private getOtpVerifyFailKey(phone: string): string {
    return `otp:verify-fails:${phone}`;
  }

  /**
   * Records a wrong customer OTP guess. Once OTP_MAX_ATTEMPTS wrong guesses land on one
   * phone inside the window, the live OTP is burned and send-otp is refused for that phone
   * until the window expires, so rotating IPs or device/session headers cannot buy more
   * guesses. (The scoped counter is kept for the existing per-scope send-otp limit.)
   */
  private async registerOtpVerifyFailure(phone: string, otpKey: string, scopedAttemptsKey: string): Promise<void> {
    // Counted first: a matching code sent at the same moment reads this counter next.
    const failKey = this.getOtpVerifyFailKey(phone);
    const failures = await countInWindow(this.fastify.redis, failKey, OTP_ATTEMPT_WINDOW_SECONDS);
    if (failures >= OTP_MAX_ATTEMPTS) {
      await this.fastify.redis.del(otpKey);
    }
    await countInWindow(this.fastify.redis, scopedAttemptsKey, OTP_ATTEMPT_WINDOW_SECONDS);
  }

  /** Checks a matching customer code against the attempt limit. */
  private async assertCustomerOtpUsable(phone: string, otpKey: string, stored: string): Promise<void> {
    const limits = [{ key: this.getOtpVerifyFailKey(phone), max: OTP_MAX_ATTEMPTS }];
    if (!(await isMatchedOtpUsable(this.fastify.redis, otpKey, stored, limits))) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401, {
        kind: 'auth',
        hintKey: 'otp_invalid'
      });
    }
  }

  /** Finds the account for a phone number: the spelling as typed first, then any other saved spelling. */
  private async findUserByPhone(phone: string): Promise<User | null> {
    return (
      (await this.fastify.prisma.user.findFirst({ where: { phone: phone.trim() } })) ??
      (await this.fastify.prisma.user.findFirst({
        where: { phone: { in: phoneSpellings(phone) } },
        orderBy: { createdAt: 'asc' }
      }))
    );
  }

  /** The stored code's hash and the account it was sent for (absent on codes stored without one). */
  private parseStoredOtp(stored: string): { otpHash: string; issuedFor?: string } {
    const separatorIndex = stored.indexOf('||');
    return separatorIndex > 0
      ? { otpHash: stored.slice(separatorIndex + 2), issuedFor: stored.slice(0, separatorIndex) }
      : { otpHash: stored };
  }

  private getOtpScope(phone: string, context?: LoginContext): string {
    const clientIp = context?.clientIp?.trim() || 'unknown-ip';
    const device = context?.risk?.deviceFingerprint?.trim() || 'unknown-device';
    const session = context?.risk?.sessionId?.trim() || 'unknown-session';
    return `${phone}:${clientIp}:${device}:${session}`;
  }

  async register(input: RegisterInput, context?: { clientIp?: string; risk?: AbuseRiskContext }): Promise<AuthResult> {
    const emailNorm = input.email.trim().toLowerCase();
    await this.validateAuthChallenge({
      action: 'register',
      ...(input.turnstileToken ? { token: input.turnstileToken } : {}),
      ...(context?.clientIp ? { clientIp: context.clientIp } : {}),
      subject: emailNorm,
      ...(context?.risk ? { risk: context.risk } : {})
    });
    const phoneNorm = input.phone?.trim() ? normalisePhone(input.phone) : null;
    const whereOrClauses: Prisma.UserWhereInput[] = [{ email: emailNorm }];
    if (input.phone && phoneNorm) {
      whereOrClauses.push({ phone: { in: phoneSpellings(input.phone) } });
    }
    const existingUser = await this.fastify.prisma.user.findFirst({
      where: { OR: whereOrClauses }
    });
    if (existingUser) {
      throw new AppError(ERROR_CODES.CONFLICT, 'User already exists', 409);
    }

    const existingOpsUser = await this.fastify.prisma.opsUser.findUnique({ where: { email: emailNorm } });
    if (existingOpsUser) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Email is already in use', 409);
    }

    const passwordHash = await bcrypt.hash(input.password, 12);
    const user = await this.createCustomer({
      firstName: input.firstName,
      lastName: input.lastName,
      phone: phoneNorm,
      email: emailNorm,
      passwordHash,
      isVerified: true
    });

    return this.issueTokensForUser(
      user,
      this.deriveTokenIssueContext({
        audience: 'customer',
        ...(context?.clientIp ? { clientIp: context.clientIp } : {}),
        ...(context?.risk ? { risk: context.risk } : {})
      })
    );
  }

  /** Creates the account; a second request for the same email or phone at the same moment gets the usual 409. */
  private async createCustomer(data: Prisma.UserCreateInput): Promise<User> {
    try {
      return await this.fastify.prisma.user.create({ data });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new AppError(ERROR_CODES.CONFLICT, 'User already exists', 409);
      }
      throw error;
    }
  }

  /** Removes keys after a send that failed. If Redis is away too, the pause ends by itself within a minute. */
  private async releaseSendPause(...keys: string[]): Promise<void> {
    try {
      await this.fastify.redis.del(...keys);
    } catch (err) {
      this.fastify.log.error({ err }, 'Could not end the pause after a message that was not sent');
    }
  }

  /** Of several requests for one number at the same moment, one starts the pause; the others are told to wait. */
  private async startOtpPause(cooldownKey: string): Promise<void> {
    if ((await this.fastify.redis.set(cooldownKey, '1', 'EX', OTP_RESEND_SECONDS, 'NX')) !== 'OK') {
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'OTP recently sent. Try again shortly.', 429);
    }
  }

  async sendOtp(
    input: OtpInput,
    context?: { clientIp?: string; risk?: AbuseRiskContext }
  ): Promise<{ message: string; devOtp?: string }> {
    const phone = normalisePhone(input.phone);
    await this.validateAuthChallenge({
      action: 'send-otp',
      ...(input.turnstileToken ? { token: input.turnstileToken } : {}),
      ...(context?.clientIp ? { clientIp: context.clientIp } : {}),
      subject: phone,
      ...(context?.risk ? { risk: context.risk } : {})
    });
    const otpScope = this.getOtpScope(phone, context);
    const cooldownKey = `otp:cooldown:${otpScope}`;
    const globalCooldownKey = `otp:cooldown:${phone}`;
    const attemptsKey = `otp:attempts:${otpScope}`;
    const otpKey = `otp:${phone}`;

    const cooldownActive = await this.fastify.redis.get(cooldownKey) ?? await this.fastify.redis.get(globalCooldownKey);
    if (cooldownActive) {
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'OTP recently sent. Try again shortly.', 429);
    }

    const attempts = Number((await this.fastify.redis.get(attemptsKey)) ?? '0');
    if (attempts >= OTP_MAX_ATTEMPTS) {
      await endFullCounter(this.fastify.redis, attemptsKey, OTP_ATTEMPT_WINDOW_SECONDS);
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'OTP attempt limit exceeded', 429);
    }

    const phoneFailures = Number((await this.fastify.redis.get(this.getOtpVerifyFailKey(phone))) ?? '0');
    if (phoneFailures >= OTP_MAX_ATTEMPTS) {
      await endFullCounter(this.fastify.redis, this.getOtpVerifyFailKey(phone), OTP_ATTEMPT_WINDOW_SECONDS);
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'OTP attempt limit exceeded', 429);
    }

    const existingUser = await this.findUserByPhone(input.phone);
    if (existingUser && existingUser.role !== Role.CUSTOMER) {
      // Phone OTP is a customer-only sign-in. Admins use password + email OTP
      // (verifyAdminLoginOtp); never deliver a code that could mint admin tokens.
      // Respond like a successful send (cooldown included) so the endpoint does not
      // reveal which phone numbers belong to staff accounts.
      await this.startOtpPause(globalCooldownKey);
      await this.fastify.redis.set(cooldownKey, '1', 'EX', OTP_RESEND_SECONDS);
      return { message: 'OTP sent successfully' };
    }
    if (!existingUser) {
      const signupSettings = await this.fastify.prisma.storeSettings.findUnique({
        where: { singletonKey: 'default' },
        select: { mobileOtpSignupEnabled: true }
      });
      if (!signupSettings?.mobileOtpSignupEnabled) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Phone signup is not available', 400);
      }
    }

    const issuedFor = existingUser?.id ?? OTP_FOR_SIGNUP;
    if (isAuthDevBypassEnabled()) {
      const devOtp = getAuthDevOtp();
      const devOtpHash = hashOtp(devOtp);
      await this.startOtpPause(globalCooldownKey);
      await this.fastify.redis.set(otpKey, `${issuedFor}||${devOtpHash}`, 'EX', OTP_TTL_SECONDS);
      await this.fastify.redis.set(cooldownKey, '1', 'EX', OTP_RESEND_SECONDS);
      return withDevOtpField(
        { message: `Development mode: use OTP ${devOtp} (no SMS/email sent).` },
        devOtp
      );
    }

    const otp = generateOtp();
    const otpHash = hashOtp(otp);
    const customerEmail = input.email?.trim().toLowerCase() || undefined;
    const storeSettings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: 'default' },
      select: {
        storeName: true,
        notifyEmailEnabled: true,
        notifySmsEnabled: true,
        notifyWhatsappEnabled: true,
        primaryNotificationChannels: true
      }
    });
    const runtime = await resolveNotificationRuntimeConfig(this.fastify.prisma);
    const storeFlags = storeSettings
      ? {
          emailEnabled: storeSettings.notifyEmailEnabled,
          smsEnabled: storeSettings.notifySmsEnabled,
          whatsappEnabled: storeSettings.notifyWhatsappEnabled
        }
      : undefined;
    const { channels, primaryChannel, toggles } = resolveOtpDeliveryChannels({
      templateKey: 'CustomerOtpVerification',
      storeFlags,
      primaryChannels: storeSettings?.primaryNotificationChannels,
      runtime
    });
    assertOtpChannelDeliverable(primaryChannel, toggles, runtime);

    // An existing account uses its saved contact details, a sign-up the ones from the form.
    // The number is the same one in both cases (accounts are found by it), in its one spelling.
    const recipientPhone = phone;
    const recipientEmail = existingUser ? (existingUser.email ?? undefined) : customerEmail;

    // A missing address only drops email from the list. It is an error when email is the only channel.
    const deliveryChannels = channels.filter((ch) => ch !== 'email' || Boolean(recipientEmail));
    if (deliveryChannels.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Email is required for email OTP delivery', 400);
    }

    const storeName = (storeSettings?.storeName ?? '').trim() || 'Our Store';

    // Before the code is stored, so a request that has to wait cannot replace the code of the one that sends.
    await this.startOtpPause(globalCooldownKey);
    let currentChannel: OtpChannel = primaryChannel;
    const expiresAt = new Date(Date.now() + OTP_TTL_SECONDS * 1000).toISOString();
    try {
      await this.fastify.redis.set(cooldownKey, '1', 'EX', OTP_RESEND_SECONDS);
      await this.fastify.redis.set(otpKey, `${issuedFor}||${otpHash}`, 'EX', OTP_TTL_SECONDS);
      for (const ch of deliveryChannels) {
        currentChannel = ch;
        if (ch === 'email') {
          await this.enqueueOutboxMessage(
            'notifications',
            'send-email',
            {
              to: recipientEmail!,
              template: 'CustomerOtpVerification',
              data: { otp, storeName },
              expiresAt
            },
            `otp:email:${phone}:${Date.now()}`
          );
        } else if (ch === 'sms') {
          await this.enqueueOutboxMessage(
            'notifications',
            'send-sms',
            {
              phone: recipientPhone,
              template: 'CustomerOtpVerification',
              data: { otp, storeName },
              expiresAt
            },
            `otp:sms:${phone}:${Date.now()}`
          );
        } else {
          await this.enqueueOutboxMessage(
            'notifications',
            'send-whatsapp',
            {
              phone: recipientPhone,
              template: 'CustomerOtpVerification',
              data: { otp, storeName },
              expiresAt
            },
            `otp:whatsapp:${phone}:${Date.now()}`
          );
        }
      }
    } catch (error) {
      // No code is on its way, so the customer may ask again at once. Before the alert, which takes a while.
      await this.releaseSendPause(otpKey, cooldownKey, globalCooldownKey);
      await sendNotificationFailureAlert({
        prisma: this.fastify.prisma,
        template: 'CustomerOtpVerification',
        channel: currentChannel.toUpperCase() as 'SMS' | 'WHATSAPP' | 'EMAIL',
        recipient: currentChannel === 'email' ? (recipientEmail ?? recipientPhone) : recipientPhone,
        errorMessage: error instanceof Error ? error.message : 'Unable to enqueue OTP delivery',
        failureStage: 'QUEUE_ENQUEUE',
        queueName: 'notifications',
        jobName: currentChannel === 'email' ? 'send-email' : currentChannel === 'sms' ? 'send-sms' : 'send-whatsapp'
      });
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Unable to enqueue OTP delivery', 502);
    }

    return { message: 'OTP sent successfully' };
  }

  async verifyOtp(input: VerifyOtpInput, context?: LoginContext): Promise<AuthResult> {
    const phone = normalisePhone(input.phone);
    const otpKey = `otp:${phone}`;
    const otpScope = this.getOtpScope(phone, context);
    const attemptsKey = `otp:attempts:${otpScope}`;

    const stored = await this.fastify.redis.get(otpKey);
    if (!stored) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401);
    }

    const { otpHash, issuedFor } = this.parseStoredOtp(stored);
    const incomingHash = hashOtp(resolveOtpForHash(input.otp));
    if (incomingHash !== otpHash) {
      await this.registerOtpVerifyFailure(phone, otpKey, attemptsKey);
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401, {
        kind: 'auth',
        hintKey: 'otp_invalid'
      });
    }
    await this.assertCustomerOtpUsable(phone, otpKey, stored);

    // A code opens only the account it was sent for.
    let user: User | null = null;
    if (!issuedFor) {
      user = await this.findUserByPhone(input.phone);
    } else if (issuedFor !== OTP_FOR_SIGNUP) {
      user = await this.fastify.prisma.user.findUnique({ where: { id: issuedFor } });
    }
    if (!user?.phone || normalisePhone(user.phone) !== phone) {
      // Same answer as a wrong code. The code is left alone so it can still complete a sign-up.
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401, {
        kind: 'auth',
        hintKey: 'otp_invalid'
      });
    }

    await this.fastify.redis.del(otpKey, attemptsKey, this.getOtpVerifyFailKey(phone));
    if (user.role !== Role.CUSTOMER) {
      // Same guard as password login on the customer audience: phone OTP must never mint
      // ADMIN tokens (that would skip the admin password + email OTP steps).
      const retryAfterSeconds = await this.registerFailedAuthAttempt(
        phone,
        context?.clientIp?.trim() || 'unknown-ip',
        'customer'
      );
      if (retryAfterSeconds !== null) {
        throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many attempts. Try again later.', 429, {
          retryAfterSeconds
        });
      }
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401);
    }

    return this.issueTokensAfterSignIn(user, this.deriveTokenIssueContext(context));
  }

  async verifyOtpAndSignup(input: VerifyOtpSignupInput, context?: LoginContext): Promise<AuthResult> {
    const phone = normalisePhone(input.phone);
    const otpKey = `otp:${phone}`;
    const otpScope = this.getOtpScope(phone, context);
    const attemptsKey = `otp:attempts:${otpScope}`;

    const stored = await this.fastify.redis.get(otpKey);
    if (!stored) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401);
    }

    const { otpHash, issuedFor } = this.parseStoredOtp(stored);
    const incomingHash = hashOtp(resolveOtpForHash(input.otp));
    if (incomingHash !== otpHash) {
      await this.registerOtpVerifyFailure(phone, otpKey, attemptsKey);
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401, {
        kind: 'auth',
        hintKey: 'otp_invalid'
      });
    }
    await this.assertCustomerOtpUsable(phone, otpKey, stored);

    const signupSettings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: 'default' },
      select: { mobileOtpSignupEnabled: true }
    });
    if (!signupSettings?.mobileOtpSignupEnabled) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Phone signup is not available', 400);
    }

    const trimmedEmail = input.email?.trim().toLowerCase();
    const existingByPhone = await this.findUserByPhone(input.phone);
    if (existingByPhone || (issuedFor && issuedFor !== OTP_FOR_SIGNUP)) {
      throw new AppError(ERROR_CODES.CONFLICT, 'User already exists for the phone number', 409);
    }

    if (trimmedEmail) {
      const existingByEmail = await this.fastify.prisma.user.findUnique({ where: { email: trimmedEmail } });
      if (existingByEmail) {
        throw new AppError(ERROR_CODES.CONFLICT, 'User already exists for the email', 409);
      }
      const existingOpsUser = await this.fastify.prisma.opsUser.findUnique({ where: { email: trimmedEmail } });
      if (existingOpsUser) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Email is already in use', 409);
      }
    }

    const profileFirstName = input.firstName?.trim();
    const profileLastName = input.lastName?.trim();
    const passwordHash = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 12);

    const user = await this.createCustomer({
      phone,
      ...(trimmedEmail ? { email: trimmedEmail } : {}),
      ...(profileFirstName ? { firstName: profileFirstName } : {}),
      ...(profileLastName ? { lastName: profileLastName } : {}),
      passwordHash,
      role: Role.CUSTOMER,
      isVerified: true
    });

    await this.fastify.redis.del(otpKey, attemptsKey, this.getOtpVerifyFailKey(phone));
    return this.issueTokensForUser(user, this.deriveTokenIssueContext(context));
  }

  async requestPasswordReset(
    input: ForgotPasswordInput,
    context?: { clientIp?: string; risk?: AbuseRiskContext }
  ): Promise<{ message: string }> {
    const genericResponse = { message: 'If the account exists, a password reset email has been queued.' };
    // A failure up to the point where the account is known has nothing to do with the account, so it is shown.
    await this.validateAuthChallenge({
      action: 'forgot-password',
      ...(input.turnstileToken ? { token: input.turnstileToken } : {}),
      ...(context?.clientIp ? { clientIp: context.clientIp } : {}),
      subject: input.email,
      ...(context?.risk ? { risk: context.risk } : {})
    });

    let user: User | null = null;
    const emailNorm = input.email.trim().toLowerCase();
    // One link a minute per address, with the same answer: the link already sent stays valid.
    const pauseKey = resetLinkPauseKey(emailNorm);
    try {
      const started = await this.fastify.redis.set(pauseKey, '1', 'EX', PASSWORD_RESET_RESEND_SECONDS, 'NX');
      if (started !== 'OK') {
        return genericResponse;
      }
      user = await this.fastify.prisma.user.findUnique({
        where: { email: emailNorm }
      });
    } catch (err) {
      this.fastify.log.error({ err }, 'Password reset: the account could not be looked up');
      await this.releaseSendPause(pauseKey);
      throw new AppError(
        ERROR_CODES.INTERNAL_ERROR,
        'We could not send a reset link right now. Please try again in a few minutes.',
        503
      );
    }

    if (user) {
      const resetToken = crypto.randomBytes(PASSWORD_RESET_TOKEN_BYTES).toString('hex');
      const tokenHash = stableHash(resetToken);
      const expiresAt = new Date(Date.now() + PASSWORD_RESET_TOKEN_TTL_MS);

      try {
        // Links that still work stay: using one of them ends all of them (see resetPassword).
        await this.fastify.prisma.passwordResetToken.deleteMany({
          where: { userId: user.id, expiresAt: { lt: new Date() } }
        });
        await this.fastify.prisma.passwordResetToken.create({
          data: {
            userId: user.id,
            tokenHash,
            expiresAt
          }
        });
      } catch (err) {
        // Same answer as for an unknown address; the staff are told instead.
        this.fastify.log.error({ err, userId: user.id }, 'Password reset: the link could not be stored');
        await this.releaseSendPause(pauseKey);
        await sendTechnicalFailureAlert({
          prisma: this.fastify.prisma,
          template: 'PasswordReset',
          channel: 'EMAIL',
          recipient: user.email ?? input.email,
          errorMessage: `The reset link could not be stored, so no mail was sent: ${err instanceof Error ? err.message : 'unknown error'}`,
          failureStage: 'CORE_LOGIC',
          domain: 'auth',
          component: 'requestPasswordReset'
        });
        return genericResponse;
      }

      const storefrontUrl = process.env.STOREFRONT_URL?.trim();
      if (!storefrontUrl) {
        try {
          await sendTechnicalFailureAlert({
            prisma: this.fastify.prisma,
            template: 'PasswordReset',
            channel: 'EMAIL',
            recipient: user.email ?? input.email,
            errorMessage: 'STOREFRONT_URL is not configured — password reset email skipped',
            failureStage: 'CORE_LOGIC',
            domain: 'auth',
            component: 'requestPasswordReset'
          });
        } catch {
          // Alert failures must never block the password-reset response.
        }
        return genericResponse;
      }
      // Trailing slash would produce `https://shop.example.com//reset-password?...`,
      // which most hosts serve as a 404 — a dead link in every reset email, with no
      // error anywhere to explain it. The CORS plugin normalises the same value.
      const resetUrl = `${storefrontUrl.replace(/\/+$/, '')}/reset-password?token=${encodeURIComponent(resetToken)}`;
      const jobId = `password-reset-${user.id}-${Date.now()}`;
      try {
        await this.enqueueOutboxMessage('notifications', 'send-email', {
          to: user.email,
          template: 'PasswordReset',
          data: {
            email: user.email,
            userId: user.id,
            // `resetToken` is deliberately NOT sent: outbox rows persist in Postgres
            // long after delivery, and the token already travels inside resetUrl —
            // storing it twice doubled the exposure for nothing. The email template
            // only ever used resetUrl.
            resetUrl
          },
          expiresAt: expiresAt.toISOString()
        }, jobId);
      } catch (error) {
        await this.releaseSendPause(pauseKey);
        try {
          await sendNotificationFailureAlert({
            prisma: this.fastify.prisma,
            template: 'PasswordReset',
            channel: 'EMAIL',
            recipient: user.email ?? input.email,
            errorMessage: error instanceof Error ? error.message : 'Unable to enqueue password reset email',
            failureStage: 'QUEUE_ENQUEUE',
            queueName: 'notifications',
            jobName: 'send-email',
            jobId
          });
        } catch {
          // Notification alert failures must never break password-reset request flow.
        }
      }
    }

    return genericResponse;
  }

  async resetPassword(input: ResetPasswordInput): Promise<{ message: string }> {
    if (input.password !== input.confirmPassword) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Passwords do not match', 400);
    }
    if (input.password.length < 8 || input.password.length > 128) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Password must be 8–128 characters', 400);
    }

    const trimmedToken = input.token.trim();
    const tokenHash = stableHash(trimmedToken);

    const tokenRecord = await this.fastify.prisma.passwordResetToken.findUnique({
      where: { tokenHash }
    });

    // One indistinguishable rejection for "never existed", "already used" and
    // "expired". Separate codes let anyone holding a candidate token learn whether
    // it was ever real — a probing oracle over a 48-hex space that also confirms an
    // account exists. The user-facing remedy is identical in every case: request a
    // new link.
    // Explicitly typed so TypeScript treats calls as never-returning and narrows
    // `tokenRecord` after them.
    const rejectToken: () => never = () => {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired reset token', 401);
    };

    if (!tokenRecord) {
      rejectToken();
    }

    if (tokenRecord.expiresAt < new Date()) {
      await this.fastify.prisma.passwordResetToken.delete({
        where: { id: tokenRecord.id }
      });
      rejectToken();
    }

    // A banned account must not be recoverable: resetting the password would hand
    // back a working credential to someone the merchant deliberately locked out.
    // Same generic rejection — do not disclose the ban through this endpoint.
    const targetUser = await this.fastify.prisma.user.findUnique({
      where: { id: tokenRecord.userId },
      select: { isBanned: true }
    });
    if (!targetUser || targetUser.isBanned) {
      await this.fastify.prisma.passwordResetToken.deleteMany({
        where: { userId: tokenRecord.userId }
      });
      rejectToken();
    }

    const passwordHash = await bcrypt.hash(input.password, 10);

    const account = await this.fastify.prisma.$transaction(async (tx) => {
      // The link was read before the hashing above. Under the lock it must still be there: another
      // use of it, or a change of the email address, removes it.
      await lockUserRow(tx, tokenRecord.userId);
      const used = await tx.passwordResetToken.deleteMany({ where: { id: tokenRecord.id } });
      if (used.count === 0) {
        rejectToken();
      }
      const updated = await tx.user.update({
        where: { id: tokenRecord.userId },
        data: { passwordHash }
      });
      await tx.passwordResetToken.deleteMany({
        where: { userId: tokenRecord.userId }
      });
      // Revoke all active refresh sessions so existing logins cannot continue
      // with a compromised (pre-reset) password.
      await tx.refreshToken.updateMany({
        where: { userId: tokenRecord.userId, revokedAt: null },
        data: { revokedAt: new Date() }
      });
      return updated;
    });
    await deletePendingCodes(this.fastify, account);

    return { message: 'Password has been reset successfully' };
  }

  /**
   * Lightweight identifier check used by login forms, so a visitor without an account is told so
   * early. It is a convenience: sign-in itself never depends on the answer.
   *
   * Past the cap on misses the answer is "exists" for everyone, without a lookup. A list of
   * identifiers can then no longer be tested here, and a registered customer who shares the
   * address (mobile carriers, offices) still continues to the code or password step, which give
   * the same answer whether or not the account exists. It must never refuse: OWASP warns that a
   * lockout tied to the source address is itself a denial of service.
   * https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html
   */
  async checkIdentifier(
    input: CheckIdentifierInput,
    clientIp: string
  ): Promise<{ exists: boolean; identifierType: 'phone' | 'email' }> {
    const raw = input.identifier.trim();
    const identifierType: 'phone' | 'email' = raw.includes('@') ? 'email' : 'phone';

    const shared = isSharedClientAddress(clientIp);
    if (shared) this.reportSharedClientAddress(clientIp);
    const cap = shared ? CHECK_IDENTIFIER_SHARED_ADDRESS_CAP : CHECK_IDENTIFIER_CAP;
    const missKey = `auth:check-identifier:misses:${stableHash(clientIp)}`;
    const misses = Number((await this.fastify.redis.get(missKey)) ?? '0');
    if (misses >= cap.maxMisses) {
      await endFullCounter(this.fastify.redis, missKey, cap.windowSeconds);
      return { exists: true, identifierType };
    }

    const user =
      identifierType === 'email'
        ? await this.fastify.prisma.user.findUnique({ where: { email: raw.toLowerCase() }, select: { id: true } })
        : await this.findUserByPhone(raw);

    if (!user) {
      await countInWindow(this.fastify.redis, missKey, cap.windowSeconds);
    }
    return { exists: !!user, identifierType };
  }

  /** In production a visitor should never appear under an infrastructure address. */
  private reportSharedClientAddress(clientIp: string): void {
    const now = Date.now();
    if (!isProductionLikeEnv(process.env.NODE_ENV) || now - this.sharedAddressReportedAt < SHARED_ADDRESS_REPORT_MS) return;
    this.sharedAddressReportedAt = now;
    this.fastify.log.warn(
      { clientIp },
      'Visitors are arriving under a proxy or CDN address, so limits per address apply to all of them together. ' +
        'Check TRUSTED_PROXY_ALLOWLIST_CIDR and that the proxy passes on the real client address.'
    );
  }

  async login(input: LoginInput, context?: LoginContext): Promise<AuthResult> {
    const clientIp = context?.clientIp ?? 'unknown';
    const audience = context?.audience ?? 'customer';

    // One identifier per account for the limits: lowercase for email, one spelling for phone.
    const raw = input.identifier.trim();
    const isEmail = raw.includes('@');
    const identifierNorm = isEmail ? raw.toLowerCase() : normalisePhone(raw);

    if (audience === 'customer') {
      await this.validateAuthChallenge({
        action: 'login',
        ...(input.turnstileToken ? { token: input.turnstileToken } : {}),
        clientIp,
        subject: identifierNorm,
        ...(context?.risk ? { risk: context.risk } : {})
      });
    }
    await this.assertAuthNotTemporarilyLocked(identifierNorm, clientIp, audience);

    // Look up user by email or phone depending on what was entered.
    const user = isEmail
      ? await this.fastify.prisma.user.findUnique({ where: { email: identifierNorm } })
      : await this.findUserByPhone(raw);

    if (!user) {
      const retryAfterSeconds = await this.registerFailedAuthAttempt(identifierNorm, clientIp, audience);
      if (retryAfterSeconds !== null) {
        throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many attempts. Try again later.', 429, {
          retryAfterSeconds
        });
      }
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid credentials', 401);
    }

    // Guard: passwordHash should always be set, but handle the null case gracefully.
    if (!user.passwordHash) {
      const retryAfterSeconds = await this.registerFailedAuthAttempt(identifierNorm, clientIp, audience);
      if (retryAfterSeconds !== null) {
        throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many attempts. Try again later.', 429, {
          retryAfterSeconds
        });
      }
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid credentials', 401);
    }

    const validPassword = await bcrypt.compare(input.password, user.passwordHash);
    if (!validPassword) {
      const retryAfterSeconds = await this.registerFailedAuthAttempt(identifierNorm, clientIp, audience);
      if (retryAfterSeconds !== null) {
        throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many attempts. Try again later.', 429, {
          retryAfterSeconds
        });
      }
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid credentials', 401);
    }
    if (user.role === Role.ADMIN && audience === 'customer') {
      const retryAfterSeconds = await this.registerFailedAuthAttempt(identifierNorm, clientIp, audience);
      if (retryAfterSeconds !== null) {
        throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many attempts. Try again later.', 429, {
          retryAfterSeconds
        });
      }
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid credentials', 401);
    }

    if (!context?.skipClearOnSuccess) {
      await this.clearFailedAuthAttempts(identifierNorm, clientIp, audience);
    }
    return this.issueTokensAfterSignIn(user, this.deriveTokenIssueContext(context));
  }

  private static readonly ADMIN_LOGIN_OTP_TTL_SECONDS = 5 * 60;
  private static readonly ADMIN_LOGIN_OTP_MAX_ATTEMPTS = 5;
  /** Wrong codes per account across codes: past this, no new code until the window ends. */
  private static readonly ADMIN_LOGIN_OTP_MAX_FAILURES = 15;
  private static readonly ADMIN_LOGIN_OTP_FAILURE_WINDOW_SECONDS = 60 * 60;

  private getAdminLoginOtpFailKey(emailNorm: string): string {
    return `auth:admin:login-otp-fails:${stableHash(emailNorm)}`;
  }

  /**
   * Step 1 of admin login: verify email + password, then send a 6-digit OTP to the admin's email.
   * Unknown email / non-admin role: generic success (anti-enumeration).
   * Known admin with wrong password or deactivated account: 401 (no OTP issued).
   */
  async requestAdminLoginOtp(input: {
    email: string;
    password: string;
    clientIp: string;
    turnstileToken?: string;
    risk?: AbuseRiskContext;
  }): Promise<{ message: string; expiresAt: string; devOtp?: string }> {
    const clientIp = input.clientIp ?? 'unknown';
    const emailNorm = input.email.trim().toLowerCase();
    const emailHash = stableHash(emailNorm);
    const otpKey = `auth:admin:login-otp:${emailHash}`;
    const attemptKey = `auth:admin:login-otp-attempts:${emailHash}`;
    const fallbackExpiresAt = new Date(Date.now() + AuthService.ADMIN_LOGIN_OTP_TTL_SECONDS * 1000).toISOString();
    await this.validateAuthChallenge({
      action: 'login',
      ...(input.turnstileToken ? { token: input.turnstileToken } : {}),
      clientIp,
      subject: input.email,
      ...(input.risk ? { risk: input.risk } : {})
    });
    await this.assertAuthNotTemporarilyLocked(input.email, clientIp, 'admin');

    const user = await this.fastify.prisma.user.findUnique({ where: { email: emailNorm } });
    const genericMessage = 'If a registered admin account exists for this email, an OTP has been sent.';

    if (!user || user.role !== Role.ADMIN) {
      await this.registerFailedAuthAttempt(input.email, clientIp, 'admin');
      return { message: genericMessage, expiresAt: fallbackExpiresAt };
    }

    const validPassword = await bcrypt.compare(input.password, user.passwordHash);
    if (!validPassword) {
      await this.registerFailedAuthAttempt(input.email, clientIp, 'admin');
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Incorrect password', 401);
    }

    if (user.isBanned) {
      await this.registerFailedAuthAttempt(input.email, clientIp, 'admin');
      await this.fastify.redis.del(otpKey, attemptKey);
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Admin account not found or inactive', 401);
    }

    const expiresAt = new Date(Date.now() + AuthService.ADMIN_LOGIN_OTP_TTL_SECONDS * 1000).toISOString();

    if (isAuthDevBypassEnabled()) {
      const devOtp = getAuthDevOtp();
      const devOtpHash = hashOtp(devOtp);
      await this.fastify.redis.set(otpKey, `${user.id}||${devOtpHash}`, 'EX', AuthService.ADMIN_LOGIN_OTP_TTL_SECONDS);
      await this.fastify.redis.del(attemptKey);
      const ciKey = `auth:admin:login-otp:ci-plaintext:${emailHash}`;
      await this.fastify.redis.set(ciKey, devOtp, 'EX', AuthService.ADMIN_LOGIN_OTP_TTL_SECONDS);
      return withDevOtpField(
        {
          message: `Development mode: use OTP ${devOtp} (no email/SMS sent).`,
          expiresAt
        },
        devOtp
      );
    }

    const failKey = this.getAdminLoginOtpFailKey(emailNorm);
    if (Number((await this.fastify.redis.get(failKey)) ?? '0') >= AuthService.ADMIN_LOGIN_OTP_MAX_FAILURES) {
      await endFullCounter(this.fastify.redis, failKey, AuthService.ADMIN_LOGIN_OTP_FAILURE_WINDOW_SECONDS);
      const retryAfterSeconds = await this.fastify.redis.ttl(failKey);
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many wrong codes. Try again later.', 429, {
        ...(retryAfterSeconds > 0 ? { retryAfterSeconds } : {})
      });
    }

    const runtime = await resolveNotificationRuntimeConfig(this.fastify.prisma);
    const storeSettingsForFlags = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: 'default' },
      select: {
        notifyEmailEnabled: true,
        notifySmsEnabled: true,
        notifyWhatsappEnabled: true,
        primaryNotificationChannels: true
      }
    });
    const adminStoreFlags = storeSettingsForFlags
      ? {
          emailEnabled: storeSettingsForFlags.notifyEmailEnabled,
          smsEnabled: storeSettingsForFlags.notifySmsEnabled,
          whatsappEnabled: storeSettingsForFlags.notifyWhatsappEnabled
        }
      : undefined;
    // Admin login OTP prefers email, and (when OTP_WHATSAPP_ENABLED is on AND the admin has a
    // phone number) ALSO fans the same OTP out to WhatsApp — identical mechanism to the customer
    // flow (same OTP, one hash, verified identically).
    const { channels, primaryChannel, toggles } = resolveOtpDeliveryChannels({
      templateKey: 'OtpVerification',
      storeFlags: adminStoreFlags,
      primaryChannels: storeSettingsForFlags?.primaryNotificationChannels,
      runtime,
      preferEmail: true
    });
    assertOtpChannelDeliverable(primaryChannel, toggles, runtime);

    const otp = generateOtp();
    const otpHash = hashOtp(otp);

    await this.fastify.redis.set(otpKey, `${user.id}||${otpHash}`, 'EX', AuthService.ADMIN_LOGIN_OTP_TTL_SECONDS);
    await this.fastify.redis.del(attemptKey);

    // Read by scripts/admin-contract-check.js. NODE_ENV must be set explicitly: unset counts as
    // development elsewhere, and a server that forgot it must not leave live codes in Redis.
    if (process.env.NODE_ENV?.trim() && isDevelopmentLikeNodeEnv()) {
      const ciKey = `auth:admin:login-otp:ci-plaintext:${emailHash}`;
      await this.fastify.redis.set(ciKey, otp, 'EX', AuthService.ADMIN_LOGIN_OTP_TTL_SECONDS);
    }

    // SMS/WhatsApp need the admin's phone. A hard error only if the PRIMARY channel needs a phone
    // the admin lacks; a phone-less admin just doesn't get the extra WhatsApp/SMS copy (email still sends).
    if (primaryChannel !== 'email' && !user.phone) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `Admin phone number is required for ${primaryChannel.toUpperCase()} OTP delivery`,
        400
      );
    }
    const deliveryChannels = channels.filter((ch) => ch === 'email' || Boolean(user.phone));

    let currentChannel: OtpChannel = primaryChannel;
    try {
      for (const ch of deliveryChannels) {
        currentChannel = ch;
        const jobId = `admin-login-otp-${ch}-${user.id}-${Date.now()}`;
        if (ch === 'email') {
          await this.fastify.queues.notifications.add(
            'send-email',
            { to: user.email, template: 'OtpVerification', data: { otp }, expiresAt },
            { jobId }
          );
        } else if (ch === 'sms') {
          await this.fastify.queues.notifications.add(
            'send-sms',
            { phone: user.phone!, template: 'OtpVerification', data: { otp }, expiresAt },
            { jobId }
          );
        } else {
          await this.fastify.queues.notifications.add(
            'send-whatsapp',
            { phone: user.phone!, template: 'OtpVerification', data: { otp }, expiresAt },
            { jobId }
          );
        }
      }
    } catch (error) {
      await sendNotificationFailureAlert({
        prisma: this.fastify.prisma,
        template: 'OtpVerification',
        channel: currentChannel.toUpperCase() as 'SMS' | 'WHATSAPP' | 'EMAIL',
        recipient: currentChannel === 'email' ? (user.email ?? input.email) : (user.phone ?? input.email),
        errorMessage: error instanceof Error ? error.message : 'Unable to enqueue admin login OTP',
        failureStage: 'QUEUE_ENQUEUE',
        queueName: 'notifications',
        jobName: currentChannel === 'email' ? 'send-email' : currentChannel === 'sms' ? 'send-sms' : 'send-whatsapp',
        jobId: `admin-login-otp-${currentChannel}-${user.id}`
      });
      throw error;
    }

    return { message: genericMessage, expiresAt };
  }

  /**
   * Step 2 of admin login: verify the OTP and issue JWT access + refresh tokens.
   */
  async verifyAdminLoginOtp(input: {
    email: string;
    otp: string;
    clientIp: string;
    risk?: AbuseRiskContext;
  }): Promise<AuthResult> {
    const emailNorm = input.email.trim().toLowerCase();
    const otpKey = `auth:admin:login-otp:${stableHash(emailNorm)}`;
    const attemptKey = `auth:admin:login-otp-attempts:${stableHash(emailNorm)}`;

    if (isAuthDevBypassEnabled() && normalizeOtpCode(input.otp) === getAuthDevOtp()) {
      const user = await this.fastify.prisma.user.findUnique({ where: { email: emailNorm } });
      if (!user || user.role !== Role.ADMIN || user.isBanned) {
        throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired login OTP', 401);
      }
      await this.fastify.redis.del(otpKey, attemptKey);
      await this.clearFailedAuthAttempts(input.email, input.clientIp, 'admin');
      return this.issueTokensAfterSignIn(
        user,
        this.deriveTokenIssueContext({
          clientIp: input.clientIp,
          audience: 'admin',
          ...(input.risk ? { risk: input.risk } : {})
        })
      );
    }

    const stored = await this.fastify.redis.get(otpKey);
    if (!stored) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired login OTP', 401);
    }

    const separatorIndex = stored.indexOf('||');
    const userId = separatorIndex > 0 ? stored.slice(0, separatorIndex) : undefined;
    const storedOtpHash = separatorIndex > 0 ? stored.slice(separatorIndex + 2) : undefined;
    if (!userId || !storedOtpHash) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired login OTP', 401);
    }

    const incomingHash = hashOtp(resolveOtpForHash(input.otp));
    // Kept apart from the count per code, which every new code starts again.
    const failKey = this.getAdminLoginOtpFailKey(emailNorm);
    if (incomingHash !== storedOtpHash) {
      const attempts = await countInWindow(this.fastify.redis, attemptKey, AuthService.ADMIN_LOGIN_OTP_TTL_SECONDS);
      const failures = await countInWindow(this.fastify.redis, failKey, AuthService.ADMIN_LOGIN_OTP_FAILURE_WINDOW_SECONDS);
      if (attempts >= AuthService.ADMIN_LOGIN_OTP_MAX_ATTEMPTS || failures >= AuthService.ADMIN_LOGIN_OTP_MAX_FAILURES) {
        await this.fastify.redis.del(otpKey, attemptKey);
      }
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired login OTP', 401, {
        kind: 'auth',
        hintKey: 'admin_login_otp_invalid'
      });
    }
    const limits = [
      { key: attemptKey, max: AuthService.ADMIN_LOGIN_OTP_MAX_ATTEMPTS },
      { key: failKey, max: AuthService.ADMIN_LOGIN_OTP_MAX_FAILURES }
    ];
    if (!(await isMatchedOtpUsable(this.fastify.redis, otpKey, stored, limits))) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired login OTP', 401, {
        kind: 'auth',
        hintKey: 'admin_login_otp_invalid'
      });
    }

    await this.fastify.redis.del(otpKey, attemptKey);

    const user = await this.fastify.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.role !== Role.ADMIN) {
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Admin account not found or inactive', 401);
    }
    if (user.isBanned) {
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Admin account not found or inactive', 401);
    }

    await this.clearFailedAuthAttempts(input.email, input.clientIp, 'admin');
    await this.fastify.redis.del(failKey);
    return this.issueTokensAfterSignIn(
      user,
      this.deriveTokenIssueContext({
        clientIp: input.clientIp,
        audience: 'admin',
        ...(input.risk ? { risk: input.risk } : {})
      })
    );
  }

  /** Ends a user's sessions (one, or all without `sessionId`), including one that is being refreshed right now. */
  private async revokeSessions(target: { userId: string; sessionId?: string }): Promise<number> {
    return this.fastify.prisma.$transaction(async (tx) => {
      await lockUserRow(tx, target.userId);
      const revoked = await tx.refreshToken.updateMany({
        where: { ...target, revokedAt: null },
        data: { revokedAt: new Date() }
      });
      return revoked.count;
    });
  }

  /**
   * Refresh-token REUSE DETECTION (RFC 9700 §4.14.2 / OAuth 2.0 Security BCP).
   *
   * A refresh token is single-use. Presenting one that was already consumed —
   * outside the short concurrency grace — means two parties hold the same token,
   * i.e. it leaked. The safe response is to revoke the whole family so the
   * legitimate user AND the thief both lose the session and the user must sign in
   * again; leaving only the replayed request to 401 would let a thief who rotated
   * first keep working. Best-effort: a failure here must not mask the 401.
   */
  private async revokeSessionFamilyOnReuse(userId: string, sessionId: string, reason: string): Promise<void> {
    try {
      const revokedCount = await this.revokeSessions({ userId, sessionId });
      this.fastify.log?.warn(
        { userId, sessionId, reason, revokedCount },
        'Refresh token reuse detected — session family revoked'
      );
    } catch (error) {
      this.fastify.log?.error({ err: error, userId, sessionId, reason }, 'Failed to revoke session family on refresh reuse');
    }
  }

  async refresh(refreshToken: string, context?: LoginContext): Promise<{ accessToken: string; refreshToken: string }> {
    let payload: { sub: string; role: Role; jti: string; sid: string; permissions?: string[] };
    try {
      payload = jwt.verify(
        refreshToken,
        this.resolveRefreshSecret(),
        {
          algorithms: ['HS256']
        }
      ) as { sub: string; role: Role; jti: string; sid: string; permissions?: string[] };
    } catch {
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Invalid refresh token', 401);
    }

    const tokenRecord = await this.fastify.prisma.refreshToken.findUnique({
      where: { jti: payload.jti }
    });
    if (
      !tokenRecord ||
      tokenRecord.userId !== payload.sub ||
      tokenRecord.expiresAt <= new Date() ||
      tokenRecord.revokedAt !== null ||
      tokenRecord.sessionId !== payload.sid
    ) {
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Invalid refresh token', 401);
    }
    // Concurrent-refresh grace: single-use rotation + a shared httpOnly cookie means
    // parallel requests (multiple tabs, or an admin page bursting several 401'd GETs
    // at token expiry) can all present the SAME refresh token — only the first CAS
    // wins, and hard-rejecting the rest logged the whole session out ("randomly
    // logged out on desktop"). Industry-standard fix (Auth0 "reuse interval"):
    // a token consumed within the grace window — same device, hash verified below —
    // may still mint tokens WITHOUT consuming again.
    //
    // Pentest F-2 (2026-08-15) replayed a rotated token inside this window and read
    // the 200 as "rotation not enforced". Two changes: the window is now 10s (still
    // far longer than a browser's parallel-401 burst, ~1/6th the replay surface),
    // and — the substantive fix — a replay OUTSIDE the window is treated as token
    // THEFT rather than a stale request: it revokes the entire session family per
    // RFC 9700 §4.14.2. Previously it merely 401'd, so a thief who rotated a stolen
    // token first kept a valid session while the victim was quietly logged out.
    const withinReuseGrace =
      tokenRecord.consumedAt !== null &&
      Date.now() - tokenRecord.consumedAt.getTime() <= REFRESH_REUSE_GRACE_MS;
    if (tokenRecord.consumedAt !== null && !withinReuseGrace) {
      await this.revokeSessionFamilyOnReuse(payload.sub, payload.sid, 'consumed-token-replayed');
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Invalid refresh token', 401);
    }
    const deviceContext = this.deriveTokenIssueContext(context);
    const isMatch = await refreshTokenMatchesHash(refreshToken, tokenRecord.tokenHash);
    if (!isMatch || !this.isSameDevice(tokenRecord.deviceKeyHash, context)) {
      await this.revokeSessions({ userId: payload.sub, sessionId: payload.sid });
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Invalid refresh token', 401);
    }
    // Whatever ends sessions (sign-out, password reset, identifier change) takes the same lock on the
    // user's row. So either it runs first and is seen here, or it also ends the token stored below.
    const issued = await this.fastify.prisma.$transaction(async (tx) => {
      await lockUserRow(tx, payload.sub);
      const current = await tx.refreshToken.findUnique({
        where: { id: tokenRecord.id },
        select: { consumedAt: true, revokedAt: true }
      });
      if (!current || current.revokedAt) {
        throw new AppError(ERROR_CODES.UNAUTHORISED, 'Invalid refresh token', 401);
      }
      if (!current.consumedAt) {
        await tx.refreshToken.updateMany({
          where: { id: tokenRecord.id, consumedAt: null },
          data: { consumedAt: new Date() }
        });
      } else if (Date.now() - current.consumedAt.getTime() > REFRESH_REUSE_GRACE_MS) {
        return null;
      }

      const user = await tx.user.findUnique({
        where: { id: payload.sub }
      });
      if (!user) {
        throw new AppError(ERROR_CODES.UNAUTHORISED, 'User not found', 401);
      }
      // Ban check handled inside issueTokensForUser for all roles
      return this.issueTokensForUser(
        user,
        {
          sessionId: payload.sid,
          deviceKeyHash: deviceContext.deviceKeyHash
        },
        tx
      );
    });
    if (!issued) {
      // Same reuse signal as above, seen under the lock instead of in the pre-check.
      await this.revokeSessionFamilyOnReuse(payload.sub, payload.sid, 'consumed-token-replayed-race');
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Refresh token already consumed', 401);
    }
    return {
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken
    };
  }

  /**
   * Signs out one session. `userId` is null when the request had no valid access token; then only
   * the session named in the signed cookie is ended.
   */
  async logout(userId: string | null, refreshToken?: string, sessionId?: string): Promise<{ message: string }> {
    if (refreshToken) {
      // Identify the session from the signed cookie JWT itself. The previous bcrypt scan
      // matched EVERY row for the user (bcrypt truncates at 72 bytes) and so often revoked
      // an old, already-dead session while the live token stayed valid. An expired but
      // genuinely signed token is still accepted so its session family can be closed.
      let payload: { sub?: unknown; sid?: unknown } | null = null;
      try {
        const decoded = jwt.verify(refreshToken, this.resolveRefreshSecret(), {
          algorithms: ['HS256'],
          ignoreExpiration: true
        });
        payload = typeof decoded === 'object' && decoded !== null ? decoded : null;
      } catch {
        payload = null;
      }
      const owner = typeof payload?.sub === 'string' ? payload.sub : '';
      if (owner && (userId === null || owner === userId) && typeof payload?.sid === 'string' && payload.sid) {
        await this.revokeSessions({ userId: owner, sessionId: payload.sid });
        return { message: 'Logged out successfully' };
      }
    }

    if (userId === null) {
      return { message: 'Logged out successfully' };
    }

    await this.revokeSessions({ userId, ...(sessionId ? { sessionId } : {}) });
    return { message: 'Logged out successfully' };
  }

  /**
   * Starts the session of a sign-in whose password or code was checked against `checked`. A password
   * reset, identifier change or suspension takes the same lock on the user's row. So either it has
   * committed and is seen here, or it also ends the session stored below.
   */
  private async issueTokensAfterSignIn(checked: User, tokenContext: TokenIssueContext): Promise<AuthResult> {
    return this.fastify.prisma.$transaction(async (tx) => {
      await lockUserRow(tx, checked.id);
      const current = await tx.user.findUnique({ where: { id: checked.id } });
      if (
        !current ||
        current.passwordHash !== checked.passwordHash ||
        current.email !== checked.email ||
        current.phone !== checked.phone ||
        current.role !== checked.role
      ) {
        throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid credentials', 401);
      }
      return this.issueTokensForUser(current, tokenContext, tx);
    });
  }

  private async issueTokensForUser(
    user: User,
    tokenContext: TokenIssueContext,
    db: Prisma.TransactionClient = this.fastify.prisma
  ): Promise<AuthResult> {
    if (user.isBanned) {
      const isAdmin = user.role === Role.ADMIN;
      throw new AppError(
        ERROR_CODES.UNAUTHORISED,
        isAdmin ? 'Admin account not found or inactive' : 'Your account has been suspended. Please contact support.',
        401
      );
    }

    if (user.role === Role.CUSTOMER && !user.isVerified) {
      await db.user.updateMany({
        where: { id: user.id, isVerified: false },
        data: { isVerified: true }
      });
      user = { ...user, isVerified: true };
    }

    // PERMISSION SNAPSHOT CAVEAT: admin permissions are resolved from the DB at token issuance and
    // embedded in the JWT payload.  The access token is valid for ACCESS_TOKEN_TTL (15 m) from this
    // point.  If an AdminPermissionGrant row is added, modified, or removed during that window the
    // change will not take effect until the next token refresh.  To force immediate revocation, call
    // logout() for the target session — this marks all RefreshTokens revoked so the next refresh
    // attempt fails, preventing a new access token from being issued with stale permissions.
    const adminPermissions = user.role === Role.ADMIN
      ? await resolveAdminPermissions(db, user.id)
      : undefined;
    const payload = {
      sub: user.id,
      role: user.role,
      sid: tokenContext.sessionId,
      ...(adminPermissions ? { permissions: adminPermissions } : {})
    };

    const accessToken = this.fastify.jwt.sign(payload, {
      expiresIn: ACCESS_TOKEN_TTL
    });

    const refreshJti = crypto.randomUUID();
    const refreshToken = jwt.sign({ ...payload, jti: refreshJti }, this.resolveRefreshSecret(), {
      expiresIn: '7d',
      algorithm: 'HS256'
    });

    const refreshTokenHash = hashRefreshToken(refreshToken);

    await db.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: refreshTokenHash,
        jti: refreshJti,
        sessionId: tokenContext.sessionId,
        deviceKeyHash: tokenContext.deviceKeyHash,
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS)
      }
    });

    return {
      accessToken,
      refreshToken,
      user: sanitizeUser(user)
    };
  }
}

