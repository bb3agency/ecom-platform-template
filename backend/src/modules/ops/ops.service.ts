import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyRequest } from 'fastify';
import { normalizeMerchantGrantablePermissions } from '@common/auth/admin-permissions';
import { getAuthDevOtp, isAuthDevBypassEnabled } from '@common/auth/auth-dev-bypass';
import { normalizeStoredOpsPermissions } from '@common/auth/ops-permissions';
import { assertTurnstileToken } from '@common/auth/turnstile-verify';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { invalidateLoadShedProcessCache } from '@common/reliability/load-shed.guard';
import { forgetDeliveryModeMemo, readDeliveryMode, writeDeliveryMode } from '@common/reliability/delivery-mode';
import {
  buildMaintenanceActivationJobId,
  DEFAULT_MAINTENANCE_PENDING_WINDOW_MS,
  invalidateMaintenanceProcessCache,
  readMaintenanceState,
  writeMaintenanceState,
  type LoadShedModeWithMaintenance,
  type MaintenancePhase,
  type MaintenanceStatePrismaLike,
  type MaintenanceStateRedisLike,
  type MaintenanceStateRecord
} from '@common/reliability/maintenance-state';
import { decryptOpsConfigValue, encryptOpsConfigValue, maskSecretValue, resolveOpsEncryptionKeyVersion } from '@common/security/ops-config-crypto';
import { isMatchedOtpUsable } from '@common/auth/otp-code.js';
import { checkOpsIpAllowlist, isOpsIpAllowlistEnforced, isValidIpAllowlistEntry, type OpsIpAllowlistVerdict } from '@common/security/ops-ip-allowlist';
import { normalisePhone, phoneSpellings } from '@common/rate-limit/phone-number';
import { countInWindow, endFullCounter } from '@common/redis/window-counter';
import { validateSetupBaseUrl } from '@common/security/setup-base-url';
import { parseWebhookIpAllowlist } from '@common/security/webhook-allowlist';
import { OPS_SYSTEM_ACTOR_EMAIL, sendNotificationFailureAlert, sendTechnicalFailureAlert } from '@modules/notifications/notification-failure-alert';
import {
  computeRequiredOpsConfigKeys,
  findMissingStrictOpsConfigKeys,
  isOpsConfigBootstrapKey,
  isOpsConfigMutableKey,
  isOpsConfigRuntimeOverlayKey,
  OPS_CONFIG_OVERVIEW_GROUPS,
  OpsConfigDomain,
  resolveOpsConfigDomainForKey
} from './ops-config-contract';
import {
  hashOpsAuditEntryV2,
  OPS_AUDIT_GENESIS,
  OPS_AUDIT_HASH_VERSION,
  verifyOpsAuditChain,
  type OpsAuditChainReport,
  type OpsAuditChainRow
} from './ops-audit-chain';
import { deploymentEnvValue, replacedDeploymentEnv } from './ops-config-runtime';
import { normalizeOpsOtpCode } from './ops-otp-code.js';
import { hashOpsOtpRequest, opsOtpRequestContext, type OpsOtpRequestContext } from './ops-otp-request-context';
import { computeRestartPendingKeys, summarizeOpsQueues, type OpsOverviewQueueLike, type OpsOverviewQueueSummary } from './ops-overview';

type LoadShedMode = LoadShedModeWithMaintenance;

/**
 * Public-facing snapshot of the durable maintenance/load-shed state. Returned
 * from `GET /api/v1/ops/load-shed` and the public
 * `GET /api/v1/maintenance/status` route so the frontend banner can render
 * a countdown and the Ops console can label the current phase.
 */
export interface LoadShedStatusSnapshot {
  mode: LoadShedMode;
  phase: MaintenancePhase | null;
  pendingUntil: string | null;
  activatedAt: string | null;
  reason: string | null;
}

type OpsActionTypeValue =
  | 'LOAD_SHED_CHANGE'
  | 'ENV_READ'
  | 'ENV_UPDATE'
  | 'CONTAINER_RESTART'
  | 'DB_BACKUP'
  | 'DB_RESTORE'
  | 'FEATURE_FLAG_TOGGLE'
  | 'INVITE_CREATED'
  | 'INVITE_CONSUMED'
  | 'INVITE_EXPIRED_CLEANED'
  | 'INVITE_REVOKED'
  | 'OTP_CHALLENGE_REQUESTED'
  | 'OTP_CHALLENGE_VERIFIED'
  | 'OTP_CHALLENGE_FAILED'
  | 'USER_DEACTIVATED'
  | 'OPS_USER_LOGGED_IN'
  | 'OPS_USER_LOGGED_OUT'
  | 'QUEUE_MUTATION'
  | 'DELIVERY_MODE_CHANGE'
  | 'ADMIN_PERMISSIONS_UPDATED'
  | 'IP_ALLOWLIST_VIOLATION';

type OpsActionStatusValue = 'EXECUTED' | 'FAILED';


/** Response of GET /api/v1/ops/overview. */
export interface OpsOverviewSnapshot {
  generatedAt: string;
  loadShed: LoadShedStatusSnapshot;
  config: {
    runtimeProfile: 'development-like' | 'production-like';
    /** Required keys missing in a production-like profile (always [] in development). */
    missingRequiredKeys: string[];
    /** Saved config keys waiting for an API/worker restart. */
    restartPendingKeys: string[];
  };
  queues: OpsOverviewQueueSummary;
  people: {
    operatorsActive: number;
    operatorsTotal: number;
    merchantAdminsActive: number;
    merchantAdminsTotal: number;
    /** Unexpired invites still waiting to be accepted. */
    pendingOpsInvites: number;
    pendingAdminInvites: number;
  };
  audit: {
    failedLast24h: number;
    recent: Array<{
      id: string;
      actionType: OpsActionTypeValue;
      actionStatus: OpsActionStatusValue;
      createdAt: string;
      actor: { id: string; name: string; email: string } | null;
    }>;
  };
  /** The caller's own unexpired, unused OTP challenges. */
  pendingOtpChallenges: number;
}

type OpsConfigValidationInputValue = string | number | boolean | null | undefined;

type OpsConfigValidationIssue = {
  key: string;
  code: string;
  message: string;
};

const DEVELOPMENT_LIKE_NODE_ENVS = new Set(['development', 'test']);


const OPS_AUDIT_CHAIN_LOCK_KEY = 'ops:audit:chain:lock';
const OPS_AUDIT_CHAIN_LOCK_WAIT_TIMEOUT_MS = 2_000;
const OPS_AUDIT_CHAIN_LOCK_TTL_MS = 5_000;
const OPS_AUDIT_CHAIN_LOCK_RETRY_DELAY_MS = 50;
/**
 * Budget for work done while holding the audit lock. Must stay below the lock TTL: if the lock
 * expired mid-transaction, a second writer could append to the same position in the chain.
 */
const OPS_AUDIT_TX_OPTIONS = { maxWait: 1_000, timeout: 3_500 } as const;
const OPS_AUDIT_VERIFY_DEFAULT_ENTRIES = 2_000;
const OPS_AUDIT_VERIFY_MAX_ENTRIES = 10_000;
const OPS_AUDIT_VERIFY_PAGE_SIZE = 500;
/** One log line and audit entry per operator, IP and mode in this window; the console polls every few seconds. */
const OPS_IP_ALLOWLIST_REPORT_WINDOW_SECONDS = 60 * 60;
const OPS_INVITE_TTL_MS = 10 * 60 * 1000;
/** Invites cleaned per call, so the transaction fits the lock budget. Run it again for more. */
const OPS_INVITE_CLEANUP_BATCH = 100;
const OPS_OTP_TTL_MS = 10 * 60 * 1000;
const OPS_OTP_MAX_ATTEMPTS = 3;

export const OPS_CRITICAL_OTP_ACTIONS = [
  'config-save',
  'load-shed-change',
  'user-deactivate',
  'admin-user-deactivate',
  'admin-permissions-update',
  'system-restart',
  'invite-revoke',
  'delivery-mode'
] as const;

export type OpsCriticalOtpAction = (typeof OPS_CRITICAL_OTP_ACTIONS)[number];

const OPS_CRITICAL_OTP_ACTION_SET = new Set<string>(OPS_CRITICAL_OTP_ACTIONS);
const OPS_INVITE_SETUP_OTP_TTL_SECONDS = 5 * 60;
const OPS_INVITE_SETUP_OTP_MAX_ATTEMPTS = 3;

/** Read once at startup, where an entry that cannot be parsed stops the API from starting. */
const BOOT_PARSED_ALLOWLIST_KEYS = [
  'TRUSTED_PROXY_ALLOWLIST_CIDR',
  'RAZORPAY_WEBHOOK_ALLOWLIST_CIDR',
  'SHIPPING_WEBHOOK_ALLOWLIST_CIDR'
] as const;

const NUMBER_KEY = /_(MS|SECONDS|DAYS|THRESHOLD|PAISE)$/;

/** Number settings for which 0 means just that: no cooldown, no clock difference allowed, no charge. */
const NUMBER_KEYS_THAT_MAY_BE_ZERO: ReadonlySet<string> = new Set([
  'PAYMENT_CB_COOLDOWN_MS',
  'RAZORPAY_WEBHOOK_MAX_SKEW_SECONDS',
  'SHIPPING_NOTIFICATION_SURCHARGE_PAISE',
  'WHATSAPP_OTP_COST_PAISE'
]);

function getLoginOtpTtlSeconds(): number {
  const raw = Number(process.env.OPS_LOGIN_OTP_TTL_SECONDS ?? 300);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 300;
}

function getBrowserSessionTtlSeconds(): number {
  const raw = Number(process.env.OPS_BROWSER_SESSION_TTL_SECONDS ?? 3600);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 3600;
}

/** `name@example.com` or `Shop name <name@example.com>`. */
const SENDER_ADDRESS = /^(?:[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+|[^<>]*<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>)$/;
const OPS_LOGIN_OTP_MAX_ATTEMPTS = 5;
const OPS_LOGIN_OTP_MAX_FAILURES = 15;
const OPS_LOGIN_OTP_FAILURE_WINDOW_SECONDS = 60 * 60;
/** Removes the code if it is still the one we read and neither counter is full. Returns its remaining life in ms, or 0. */
const TAKE_LOGIN_OTP_SCRIPT = `
if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end
if tonumber(redis.call('get', KEYS[2]) or 0) >= tonumber(ARGV[2]) then return 0 end
if tonumber(redis.call('get', KEYS[3]) or 0) >= tonumber(ARGV[3]) then return 0 end
local ttl = redis.call('pttl', KEYS[1])
redis.call('del', KEYS[1])
return ttl
`;
export const OPS_BROWSER_SESSION_COOKIE_NAME = 'ops_session';
const OPS_BROWSER_SESSION_REDIS_PREFIX = 'ops:browser-session:';

type OpsOtpChallengeStatus = 'PENDING' | 'VERIFIED' | 'EXPIRED' | 'FAILED';

type OpsAuditLogRecord = {
  id: string;
  requestId: string;
  actionType: OpsActionTypeValue;
  actionStatus: OpsActionStatusValue;
  requestPath: string;
  method: string;
  summary?: unknown;
  createdAt: Date;
  chainHash: string;
};

export interface OpsAuditEntryInput {
  opsUserId: string;
  actionType: OpsActionTypeValue;
  actionStatus: OpsActionStatusValue;
  requestId: string;
  requestIp: string;
  requestPath: string;
  method: string;
  previousState?: unknown;
  newState?: unknown;
  summary?: unknown;
}

/** Handed to work that must commit together with its audit entry. */
export interface OpsAuditedMutationContext {
  tx: Prisma.TransactionClient;
  audit(entry: OpsAuditEntryInput): Promise<void>;
}

interface OpsOtpActionInput {
  opsUserId: string;
  challengeId: string;
  code: string;
  expectedAction: OpsCriticalOtpAction;
  /** Id of the record being changed. Compared with the target the code was requested for, if any. */
  targetId?: string;
  requestIp: string;
  requestPath: string;
  method: string;
}

type OpsUserProfileRecord = {
  id: string;
  email: string;
  phone?: string | null;
  name: string;
  permissions: string[];
  ipAllowlist: string[];
  lastLoginAt: Date | null;
  isActive: boolean;
  createdAt?: Date;
};

type OpsUserInviteStatus = 'CREATED' | 'EMAIL_SENT' | 'CONSUMED' | 'EXPIRED_CLEANED' | 'CANCELLED';

type OpsUserInviteRecord = {
  id: string;
  inviteEmail: string;
  inviteName: string;
  inviteTokenHash: string;
  setupBaseUrl: string;
  status: OpsUserInviteStatus;
  permissions: string[];
  ipAllowlist: string[];
  expiresAt: Date;
  createdAt: Date;
  createdByOpsUserId: string | null;
};

type OpsOtpChallengeRecord = {
  id: string;
  opsUserId: string;
  action: string;
  codeHash: string;
  status: OpsOtpChallengeStatus;
  expiresAt: Date;
  failedAttempts: number;
  targetId?: string | null;
  consumedAt?: Date | null;
  requestHash?: string | null;
};

type MerchantAdminUserListRecord = {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  isBanned: boolean;
  isVerified: boolean;
  bannedAt: Date | null;
  bannedReason: string | null;
  createdAt: Date;
  adminPermissionGrants: Array<{ permission: string }>;
};

type OpsPrismaLike = {
  user: {
    findMany(args: {
      where: { role: 'ADMIN'; isBanned?: boolean };
      orderBy?: { createdAt: 'asc' | 'desc' };
      skip?: number;
      take?: number;
      select?: Record<string, unknown>;
    }): Promise<MerchantAdminUserListRecord[]>;
    count(args: { where: { role: 'ADMIN'; isBanned?: boolean } }): Promise<number>;
  };
  opsUser: {
    findUnique(args: {
      where: { id?: string; email?: string };
      select?: {
        id?: true;
        email?: true;
        name?: true;
        permissions?: true;
        ipAllowlist?: true;
        lastLoginAt?: true;
        isActive?: true;
        phone?: true;
        createdAt?: true;
      };
    }): Promise<OpsUserProfileRecord | null>;
    findFirst(args: {
      where: { phone?: { in: string[] } };
      select?: { id?: true };
    }): Promise<{ id: string } | null>;
    findMany(args: {
      where?: Record<string, unknown>;
      orderBy?: { createdAt: 'asc' | 'desc' };
      skip?: number;
      take?: number;
      select?: Record<string, boolean>;
    }): Promise<OpsUserProfileRecord[]>;
    count(args: { where?: Record<string, unknown> }): Promise<number>;
    create(args: { data: Record<string, unknown> }): Promise<OpsUserProfileRecord>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<OpsUserProfileRecord>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  opsUserInvite: {
    create(args: { data: Record<string, unknown> }): Promise<OpsUserInviteRecord>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<OpsUserInviteRecord>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
    findUnique(args: { where: { inviteTokenHash?: string; id?: string } }): Promise<OpsUserInviteRecord | null>;
    findFirst(args: { where: Record<string, unknown> }): Promise<OpsUserInviteRecord | null>;
    findMany(args: {
      where: Record<string, unknown>;
      orderBy?: { createdAt: 'asc' | 'desc' };
      skip?: number;
      take?: number;
    }): Promise<OpsUserInviteRecord[]>;
    count(args: { where: Record<string, unknown> }): Promise<number>;
  };
  opsOtpChallenge: {
    create(args: { data: Record<string, unknown> }): Promise<OpsOtpChallengeRecord>;
    findUnique(args: { where: { id: string } }): Promise<OpsOtpChallengeRecord | null>;
    findMany(args: {
      where: Record<string, unknown>;
      orderBy?: { createdAt: 'asc' | 'desc' };
    }): Promise<OpsOtpChallengeRecord[]>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<OpsOtpChallengeRecord>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
    updateManyAndReturn(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<OpsOtpChallengeRecord[]>;
  };
  opsConfigSecret: {
    findMany(args: {
      where: {
        isActive: true;
        domain?: 'CORE' | 'PAYMENTS' | 'SHIPPING' | 'NOTIFICATIONS' | 'OPS_SECURITY';
      };
      orderBy: Array<{ domain: 'asc' | 'desc' } | { secretKey: 'asc' | 'desc' }>;
    }): Promise<Array<{
      domain: string;
      secretKey: string;
      encryptedValue: string;
      keyVersion: number;
      requiresRestart: boolean;
      updatedAt: Date;
    }>>;
    upsert(args: {
      where: { domain_secretKey: { domain: string; secretKey: string } };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }): Promise<unknown>;
    updateMany(args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }): Promise<{ count: number }>;
  };
  opsAuditLog: {
    findFirst(args: { orderBy: { createdAt: 'desc' }; select: { chainHash: true; createdAt: true } }): Promise<OpsAuditLogRecord | null>;
    create(args: {
      data: {
        opsUserId: string;
        actionType: OpsActionTypeValue;
        actionStatus: OpsActionStatusValue;
        requestId: string;
        requestIp: string;
        requestPath: string;
        method: string;
        previousState?: unknown;
        newState?: unknown;
        summary?: unknown;
        chainHash: string;
        previousChainHash?: string;
        hashVersion: number;
        createdAt: Date;
      };
    }): Promise<unknown>;
    findMany(args: {
      where?: { actionStatus?: OpsActionStatusValue; actionType?: OpsActionTypeValue; opsUserId?: string };
      orderBy?: { createdAt: 'asc' | 'desc' };
      skip?: number;
      take?: number;
      select: {
        id: true;
        requestId: true;
        actionType: true;
        actionStatus: true;
        requestPath: true;
        method: true;
        summary: true;
        createdAt: true;
        opsUser?: { select: { id: true; name: true; email: true } };
      };
    }): Promise<Array<Omit<OpsAuditLogRecord, 'chainHash'> & { opsUser?: { id: string; name: string; email: string } | null }>>;
    count(args: { where?: { actionStatus?: OpsActionStatusValue; actionType?: OpsActionTypeValue; opsUserId?: string } }): Promise<number>;
  };
};

/** The one refusal used at sign-in and on every request while the allowlist is enforced. */
export function opsIpNotAllowedError(): AppError {
  return new AppError(ERROR_CODES.FORBIDDEN, 'This network is not allowed for your ops account', 403, {
    kind: 'permission',
    hintKey: 'ops_ip_not_allowed',
    retryable: false,
    retryAfterSeconds: null,
    remediation: 'Connect from an allowed network, or ask the platform owner to set OPS_IP_ALLOWLIST_ENFORCED=false and restart.'
  });
}

function getNormalizedNodeEnv(): string {
  return (process.env.NODE_ENV ?? 'development').trim().toLowerCase();
}

function isProductionLikeProfile(nodeEnv: string = getNormalizedNodeEnv()): boolean {
  return !DEVELOPMENT_LIKE_NODE_ENVS.has(nodeEnv);
}

function isPlaceholderValue(value: string | undefined): boolean {
  const normalized = (value ?? '').trim().toLowerCase();
  return (
    normalized.startsWith('replace_with_') ||
    normalized.startsWith('change_me') ||
    normalized.startsWith('<')
  );
}

function normalizeConfigValue(value: OpsConfigValidationInputValue): string {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value).trim();
}

function hashOpaqueToken(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}



function toPrismaOpsConfigDomain(domain: OpsConfigDomain): 'CORE' | 'PAYMENTS' | 'SHIPPING' | 'NOTIFICATIONS' | 'OPS_SECURITY' {
  if (domain === 'core' || domain === 'media') return 'CORE';
  if (domain === 'payments') return 'PAYMENTS';
  if (domain === 'shipping') return 'SHIPPING';
  if (domain === 'notifications') return 'NOTIFICATIONS';
  return 'OPS_SECURITY';
}

export class OpsService {
  constructor(private readonly fastify: FastifyInstance) {}

  private setupPayloadKey(inviteTokenHash: string): string {
    return `ops-invite:setup:payload:${inviteTokenHash}`;
  }

  private setupOtpKey(inviteTokenHash: string): string {
    return `ops-invite:setup:otp:${inviteTokenHash}`;
  }

  private setupAttemptKey(inviteTokenHash: string): string {
    return `ops-invite:setup:attempts:${inviteTokenHash}`;
  }

  private async resolveActiveOpsInviteOrThrow(inviteToken: string) {
    const prisma = this.prisma();
    const inviteTokenHash = hashOpaqueToken(inviteToken.trim());
    const invite = await prisma.opsUserInvite.findUnique({ where: { inviteTokenHash } });
    if (!invite) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Ops invite is invalid or already consumed', 404);
    }
    if (!['CREATED', 'EMAIL_SENT'].includes(invite.status)) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Ops invite is no longer active', 409);
    }
    if (invite.expiresAt.getTime() < Date.now()) {
      // Atomic CAS: only mark EXPIRED_CLEANED if still active (prevents races).
      // Use updateMany so the audit trail is preserved; hard-delete would erase history.
      await prisma.opsUserInvite.updateMany({
        where: { id: invite.id, status: { in: ['CREATED', 'EMAIL_SENT'] } },
        data: { status: 'EXPIRED_CLEANED' }
      });
      throw new AppError(ERROR_CODES.TOKEN_EXPIRED, 'Ops invite has expired', 401);
    }
    return { invite, inviteTokenHash };
  }

  private async resolveAuditActorOpsUserId(preferredOpsUserId?: string): Promise<string> {
    if (preferredOpsUserId) {
      return preferredOpsUserId;
    }
    const prisma = this.prisma();
    const existing = await prisma.opsUser.findUnique({ where: { email: OPS_SYSTEM_ACTOR_EMAIL } });
    if (existing) {
      return existing.id;
    }
    try {
      const created = await prisma.opsUser.create({
        data: {
          email: OPS_SYSTEM_ACTOR_EMAIL,
          name: 'Ops System',
          // Synthetic audit-actor row only (no password, no invite, cannot log in).
          // Least privilege: it exists to satisfy the OpsAuditLog FK.
          permissions: ['OPS_READ'],
          isActive: false
        }
      });

      return created.id;
    } catch {
      const concurrentExisting = await prisma.opsUser.findUnique({ where: { email: OPS_SYSTEM_ACTOR_EMAIL } });
      if (concurrentExisting) {
        return concurrentExisting.id;
      }
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Unable to resolve ops system audit actor', 500);
    }
  }

  private async withOpsAuditChainLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockToken = crypto.randomUUID();
    const startedAt = Date.now();

    while (true) {
      const acquired = await this.fastify.redis.set(
        OPS_AUDIT_CHAIN_LOCK_KEY,
        lockToken,
        'PX',
        OPS_AUDIT_CHAIN_LOCK_TTL_MS,
        'NX'
      );
      if (acquired === 'OK') {
        break;
      }
      if (Date.now() - startedAt >= OPS_AUDIT_CHAIN_LOCK_WAIT_TIMEOUT_MS) {
        throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Timed out acquiring ops audit chain lock', 503, {
          kind: 'transient',
          hintKey: 'ops_audit_chain_lock_timeout',
          retryable: true,
          retryAfterSeconds: 1,
          remediation: 'Retry the operation. If contention persists, inspect Redis health and lock latency.'
        });
      }
      await new Promise((resolve) => setTimeout(resolve, OPS_AUDIT_CHAIN_LOCK_RETRY_DELAY_MS));
    }

    try {
      return await fn();
    } finally {
      await this.fastify.redis.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        OPS_AUDIT_CHAIN_LOCK_KEY,
        lockToken
      );
    }
  }

  /**
   * Commits a change together with its audit entry, or neither.
   *
   * The chain lock is taken BEFORE the change, so a lock timeout (503, retryable) means nothing
   * happened. Do not call external services inside `run`; it has a few seconds at most.
   *
   * @param run - Receives the transaction client and an `audit` function that must be called for the change.
   */
  async runAuditedMutation<T>(run: (context: OpsAuditedMutationContext) => Promise<T>): Promise<T> {
    return this.withOpsAuditChainLock(() =>
      this.fastify.prisma.$transaction(
        (tx) => run({ tx, audit: (entry) => this.insertAuditEntry(tx as unknown as OpsPrismaLike, entry) }),
        OPS_AUDIT_TX_OPTIONS
      )
    );
  }

  /**
   * Like `runAuditedMutation`, and uses up the operator's OTP in the same transaction: if the change
   * fails for any reason, the code has not been used either and the same request can be sent again.
   */
  async runOtpAuthorisedMutation<T>(
    otp: OpsOtpActionInput,
    run: (context: OpsAuditedMutationContext) => Promise<T>
  ): Promise<T> {
    const challenge = await this.checkOtpChallenge(otp);
    return this.runAuditedMutation(async (context) => {
      await this.claimOtpChallenge(context, otp, challenge);
      return run(context);
    });
  }

  /**
   * Wrap a route whose action calls `verifyEmailOtp` and then does work that cannot share its
   * transaction (Redis, queues). If that work fails with a retryable error, the identical request
   * may be sent again with the same code; any other request may not.
   */
  async runOtpProtected<T>(
    request: Pick<FastifyRequest, 'method' | 'url' | 'body'>,
    opsUserId: string,
    run: () => Promise<T>
  ): Promise<T> {
    const context: OpsOtpRequestContext = {
      requestHash: hashOpsOtpRequest({ opsUserId, method: request.method, url: request.url, body: request.body }),
      claimedChallengeId: null
    };
    try {
      return await opsOtpRequestContext.run(context, run);
    } catch (error) {
      const retryable = error instanceof AppError && (error.details as { retryable?: unknown } | undefined)?.retryable === true;
      if (context.claimedChallengeId && retryable) {
        try {
          await this.prisma().opsOtpChallenge.updateMany({
            where: { id: context.claimedChallengeId, opsUserId },
            data: { consumedAt: null, requestHash: context.requestHash }
          });
        } catch (releaseError) {
          // The operator needs a new code; report the original failure, not this one.
          this.fastify.log.warn({ err: releaseError, opsUserId }, 'Could not release ops OTP after a failed action');
        }
      }
      throw error;
    }
  }

  /**
   * Checks an operator's IP allowlist and records a violation. While enforcement is off
   * (`OPS_IP_ALLOWLIST_ENFORCED`, the default) the request continues and the entry says it would
   * have been blocked.
   *
   * @returns True when the request must be refused.
   */
  async isBlockedByIpAllowlist(input: {
    opsUserId: string;
    ipAllowlist: readonly string[] | null | undefined;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<boolean> {
    const { verdict, invalidEntries } = checkOpsIpAllowlist(input.requestIp, input.ipAllowlist);
    if (verdict !== 'not_allowed') return false;

    const enforced = isOpsIpAllowlistEnforced();
    try {
      const reportKey = `ops:ip-allowlist:reported:${input.opsUserId}:${hashOpaqueToken(input.requestIp)}:${enforced ? 'on' : 'off'}`;
      const firstInWindow = await this.fastify.redis.set(reportKey, '1', 'EX', OPS_IP_ALLOWLIST_REPORT_WINDOW_SECONDS, 'NX');
      if (firstInWindow === 'OK') {
        this.fastify.log.warn(
          { opsUserId: input.opsUserId, requestIp: input.requestIp, enforced, invalidEntries },
          enforced
            ? 'Ops request blocked: IP is not in the operator allowlist'
            : 'Ops request would be blocked by the operator IP allowlist (OPS_IP_ALLOWLIST_ENFORCED is off)'
        );
        await this.appendAuditLog({
          opsUserId: input.opsUserId,
          actionType: 'IP_ALLOWLIST_VIOLATION',
          actionStatus: enforced ? 'FAILED' : 'EXECUTED',
          requestId: `ip-allowlist:${crypto.randomUUID()}`,
          requestIp: input.requestIp,
          requestPath: input.requestPath,
          method: input.method,
          summary: { blocked: enforced, wouldBlock: true, invalidEntries }
        });
      }
    } catch (error) {
      // Recording must not decide access.
      this.fastify.log.error({ err: error, opsUserId: input.opsUserId, enforced }, 'Could not record ops IP allowlist violation');
    }
    return enforced;
  }

  async getOpsSessionProfile(opsUserId: string, clientIp: string): Promise<{
    id: string;
    email: string;
    name: string;
    permissions: string[];
    ipAllowlist: string[];
    lastLoginAt: string | null;
    /** The address the server sees for this request, i.e. the one an allowlist is checked against. */
    clientIp: string;
    ipAllowlistStatus: OpsIpAllowlistVerdict;
    ipAllowlistEnforced: boolean;
  }> {
    const opsUser = await this.prisma().opsUser.findUnique({
      where: { id: opsUserId },
      select: {
        id: true,
        email: true,
        name: true,
        permissions: true,
        ipAllowlist: true,
        lastLoginAt: true
      }
    });

    if (!opsUser) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Ops user not found', 404);
    }
    // Read-only normalisation. The permission set stored on the row is the
    // source of truth; it is never widened or written back from a read path.
    const permissions = normalizeStoredOpsPermissions(opsUser.permissions);

    return {
      id: opsUser.id,
      email: opsUser.email,
      name: opsUser.name,
      permissions,
      ipAllowlist: opsUser.ipAllowlist,
      lastLoginAt: opsUser.lastLoginAt ? opsUser.lastLoginAt.toISOString() : null,
      clientIp,
      ipAllowlistStatus: checkOpsIpAllowlist(clientIp, opsUser.ipAllowlist).verdict,
      ipAllowlistEnforced: isOpsIpAllowlistEnforced()
    };
  }

  async getStoredConfigSecrets(domain?: OpsConfigDomain): Promise<Array<{
    domain: OpsConfigDomain;
    key: string;
    maskedValue: string;
    /**
     * Plaintext stored value — present for **every** active DB-overlay row,
     * including real cryptographic secrets (`_SECRET`, `_TOKEN`, `_PASSWORD`,
     * `_API_KEY`, `_AUTH_KEY`, `_APP_SECRET`, signed approval tokens, ops
     * cookie secret).
     *
     * SECURITY POSTURE (deliberate operator-UX choice): the Ops console is
     * the platform-operator surface, behind ops login + email OTP for writes,
     * with fail-closed `ops:read`/`ops:write` permissions and tamper-evident
     * audit chain logging. It is **not** a customer or merchant-admin UI.
     * Returning every stored value in plaintext lets the operator see and
     * edit what is actually saved (e.g. rotate `RAZORPAY_KEY_SECRET` while
     * verifying the current value), instead of having to keep an external
     * vault in sync to know what was last persisted.
     *
     * This intentionally overrides the generic frontend rule "never show
     * plaintext secrets in admin UI" because that rule targets merchant
     * admin / customer surfaces, not the platform-operator console. Anyone
     * who can reach this response already has full encryption-key access
     * (`OPS_DB_ENCRYPTION_KEY`) via the backend they authenticated to, so
     * masking the value at the HTTP boundary buys no real defense — it only
     * makes the editor unusable.
     *
     * `maskedValue` is still returned alongside for any consumer that wants
     * the masked form (e.g. audit log summary, list views).
     *
     * `isOpsConfigSecretKey()` (in ops-config-contract.ts) is **still used**
     * — it controls UI rendering (password-type input + eye-toggle) and may
     * gate future audit hooks — but it no longer gates plaintext disclosure
     * over the wire.
     */
    plaintextValue: string;
    keyVersion: number;
    requiresRestart: boolean;
    updatedAt: string;
  }>> {
    const prisma = this.prisma();
    const rows = await prisma.opsConfigSecret.findMany({
      where: {
        isActive: true,
        ...(domain ? { domain: toPrismaOpsConfigDomain(domain) } : {})
      },
      orderBy: [{ domain: 'asc' }, { secretKey: 'asc' }]
    });

    const domainMap: Record<string, OpsConfigDomain> = {
      CORE: 'core',
      PAYMENTS: 'payments',
      SHIPPING: 'shipping',
      NOTIFICATIONS: 'notifications',
      OPS_SECURITY: 'opsSecurity'
    };

    const mediaKeys = new Set(
      OPS_CONFIG_OVERVIEW_GROUPS.find((group) => group.domain === 'media')?.items.map((item) => item.key) ?? []
    );

    return rows.map((row: {
      domain: string;
      secretKey: string;
      encryptedValue: string;
      keyVersion: number;
      requiresRestart: boolean;
      updatedAt: Date;
    }) => {
      const decrypted = decryptOpsConfigValue(row.encryptedValue);
      return {
        domain: mediaKeys.has(row.secretKey) ? 'media' : (domainMap[row.domain] ?? 'core'),
        key: row.secretKey,
        maskedValue: maskSecretValue(decrypted),
        plaintextValue: decrypted,
        keyVersion: row.keyVersion,
        requiresRestart: row.requiresRestart,
        updatedAt: row.updatedAt.toISOString()
      };
    });
  }

  async createOpsInvite(input: {
    createdByOpsUserId?: string;
    inviteEmail: string;
    inviteName: string;
    permissions?: Array<'OPS_READ' | 'OPS_WRITE'>;
    ipAllowlist?: string[];
    setupBaseUrl: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{ inviteId: string; expiresAt: string; setupUrl: string }> {
    validateSetupBaseUrl(input.setupBaseUrl);
    const ipAllowlist = (input.ipAllowlist ?? []).map((entry) => entry.trim()).filter(Boolean);
    const invalidEntry = ipAllowlist.find((entry) => !isValidIpAllowlistEntry(entry));
    if (invalidEntry !== undefined) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `Not a valid IP address or CIDR range: ${invalidEntry}`,
        400
      );
    }
    const prisma = this.prisma();
    const inviteEmail = input.inviteEmail.trim().toLowerCase();
    const inviteName = input.inviteName.trim();
    if (!inviteEmail || !inviteEmail.includes('@')) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Valid invite email is required', 400);
    }
    if (!inviteName) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invite name is required', 400);
    }
    const existingUser = await this.fastify.prisma.user.findUnique({
      where: { email: inviteEmail },
      select: { role: true, isBanned: true }
    });
    if (existingUser) {
      if (existingUser.role === 'ADMIN' && existingUser.isBanned) {
        throw new AppError(
          ERROR_CODES.CONFLICT,
          'Email belongs to a deactivated merchant admin. Use a merchant admin invite (below) to restore access.',
          409
        );
      }
      throw new AppError(ERROR_CODES.CONFLICT, 'Email is already in use by a customer or admin account', 409);
    }
    // A deactivated operator can be invited again; accepting the invite reactivates the account.
    const existingOpsUser = await prisma.opsUser.findUnique({ where: { email: inviteEmail } });
    if (existingOpsUser?.isActive) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Ops user already exists for invite email', 409);
    }
    const existingActiveInvite = await prisma.opsUserInvite.findFirst({
      where: { inviteEmail, status: { in: ['CREATED', 'EMAIL_SENT'] }, expiresAt: { gt: new Date() } }
    });
    if (existingActiveInvite) {
      throw new AppError(ERROR_CODES.CONFLICT, 'An active ops invite already exists for this email', 409);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const inviteTokenHash = hashOpaqueToken(token);
    const expiresAt = new Date(Date.now() + OPS_INVITE_TTL_MS);
    const permissions = normalizeStoredOpsPermissions(input.permissions);

    const actorOpsUserId = await this.resolveAuditActorOpsUserId(input.createdByOpsUserId);
    const invite = await this.runAuditedMutation(async ({ tx, audit }) => {
      const created = await (tx as unknown as OpsPrismaLike).opsUserInvite.create({
        data: {
          inviteEmail,
          inviteName,
          inviteTokenHash,
          setupBaseUrl: input.setupBaseUrl,
          status: 'CREATED',
          permissions,
          ipAllowlist,
          expiresAt,
          ...(input.createdByOpsUserId ? { createdByOpsUserId: input.createdByOpsUserId } : {})
        }
      });
      await audit({
        opsUserId: actorOpsUserId,
        actionType: 'INVITE_CREATED',
        actionStatus: 'EXECUTED',
        requestId: `invite-create:${created.id}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: {
          inviteId: created.id,
          inviteEmail,
          expiresAt: expiresAt.toISOString()
        }
      });
      return created;
    });

    const setupUrl = `${input.setupBaseUrl.replace(/\/$/, '')}/ops/setup?token=${encodeURIComponent(token)}`;

    const inviteJobId = `ops-invite-${invite.id}-${Date.now()}`;
    try {
      await this.fastify.queues.notifications.add('send-email', {
        to: inviteEmail,
        template: 'OpsInviteSetup',
        data: {
          email: inviteEmail,
          inviteName,
          setupUrl,
          expiresAt: expiresAt.toISOString()
        }
      }, { jobId: inviteJobId });
    } catch (error) {
      await sendNotificationFailureAlert({
        prisma: this.fastify.prisma,
        template: 'OpsInviteSetup',
        channel: 'EMAIL',
        recipient: inviteEmail,
        errorMessage: error instanceof Error ? error.message : 'Unable to enqueue ops invite email',
        failureStage: 'QUEUE_ENQUEUE',
        queueName: 'notifications',
        jobName: 'send-email',
        jobId: inviteJobId
      });
      // The caller is told this failed, so the unsent invite must not block the next attempt.
      try {
        await this.runAuditedMutation(async ({ tx, audit }) => {
          const cancelled = await (tx as unknown as OpsPrismaLike).opsUserInvite.updateMany({
            where: { id: invite.id, status: 'CREATED' },
            data: { status: 'CANCELLED' }
          });
          if (cancelled.count === 0) return;
          await audit({
            opsUserId: actorOpsUserId,
            actionType: 'INVITE_REVOKED',
            actionStatus: 'EXECUTED',
            requestId: `invite-unsent:${invite.id}`,
            requestIp: input.requestIp,
            requestPath: input.requestPath,
            method: input.method,
            summary: { inviteId: invite.id, inviteEmail, reason: 'email_enqueue_failed' }
          });
        });
      } catch (cancelError) {
        this.fastify.log.error({ err: cancelError, inviteId: invite.id }, 'Could not cancel an ops invite whose email was not sent');
      }
      throw error;
    }

    const sentResult = await prisma.opsUserInvite.updateMany({
      where: { id: invite.id, status: 'CREATED' },
      data: { status: 'EMAIL_SENT' }
    });
    if (sentResult.count === 0) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Ops invite state changed concurrently before email sent marker', 409);
    }

    return {
      inviteId: invite.id,
      expiresAt: expiresAt.toISOString(),
      setupUrl
    };
  }

  async sendInviteSetupOtp(input: {
    inviteToken: string;
    name: string;
    phone?: string;
  }): Promise<{ message: string; expiresAt: string }> {
    const prisma = this.prisma();
    const { invite, inviteTokenHash } = await this.resolveActiveOpsInviteOrThrow(input.inviteToken);

    const setupName = input.name.trim();
    if (!setupName) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Name is required', 400);
    }
    const setupPhone = input.phone?.trim() ? normalisePhone(input.phone) : null;

    const existingUserByEmail = await this.fastify.prisma.user.findUnique({ where: { email: invite.inviteEmail } });
    if (existingUserByEmail) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Email is already in use by a customer or admin account', 409);
    }
    const existingByEmail = await prisma.opsUser.findUnique({ where: { email: invite.inviteEmail } });
    if (existingByEmail?.isActive) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Ops user already exists for invite email', 409);
    }

    if (setupPhone) {
      const existingByPhone = await prisma.opsUser.findFirst({ where: { phone: { in: phoneSpellings(setupPhone) } } });
      if (existingByPhone && existingByPhone.id !== existingByEmail?.id) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Ops user already exists for invite phone number', 409);
      }
    }

    const otp = crypto.randomInt(100000, 999999).toString();
    const otpHash = hashOpaqueToken(otp);

    const ttlSeconds = Math.max(1, Math.floor((invite.expiresAt.getTime() - Date.now()) / 1000));
    const otpTtlSeconds = Math.min(OPS_INVITE_SETUP_OTP_TTL_SECONDS, ttlSeconds);
    const otpExpiresAt = new Date(Date.now() + otpTtlSeconds * 1000).toISOString();
    const payloadKey = this.setupPayloadKey(inviteTokenHash);
    const otpKey = this.setupOtpKey(inviteTokenHash);
    const attemptKey = this.setupAttemptKey(inviteTokenHash);

    await this.fastify.redis.set(payloadKey, JSON.stringify({ name: setupName, phone: setupPhone }), 'EX', ttlSeconds);
    await this.fastify.redis.set(otpKey, otpHash, 'EX', otpTtlSeconds);
    await this.fastify.redis.del(attemptKey);

    const setupOtpJobId = `ops-invite-setup-otp-${invite.id}-${Date.now()}`;
    try {
      await this.fastify.queues.notifications.add('send-email', {
        to: invite.inviteEmail,
        template: 'OpsActionOtp',
        data: {
          name: setupName,
          action: 'ops-invite-setup',
          code: otp,
          expiresAt: otpExpiresAt
        }
      }, { jobId: setupOtpJobId });
    } catch (error) {
      await sendNotificationFailureAlert({
        prisma: this.fastify.prisma,
        template: 'OpsActionOtp',
        channel: 'EMAIL',
        recipient: invite.inviteEmail,
        errorMessage: error instanceof Error ? error.message : 'Unable to enqueue ops setup OTP',
        failureStage: 'QUEUE_ENQUEUE',
        queueName: 'notifications',
        jobName: 'send-email',
        jobId: setupOtpJobId
      });
      throw error;
    }

    return {
      message: 'OTP sent successfully',
      expiresAt: otpExpiresAt
    };
  }

  async consumeOpsInvite(input: {
    inviteToken: string;
    otp: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{
    opsUserId: string;
    email: string;
    name: string;
    permissions: string[];
  }> {
    const prisma = this.prisma();
    const { invite, inviteTokenHash } = await this.resolveActiveOpsInviteOrThrow(input.inviteToken);

    const payloadKey = this.setupPayloadKey(inviteTokenHash);
    const otpKey = this.setupOtpKey(inviteTokenHash);
    const attemptKey = this.setupAttemptKey(inviteTokenHash);

    const payloadRaw = await this.fastify.redis.get(payloadKey);
    if (!payloadRaw) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Setup OTP verification is required before account creation', 400);
    }
    const setupPayload = JSON.parse(payloadRaw) as { name: string; phone: string | null };

    const storedOtpHash = await this.fastify.redis.get(otpKey);
    if (!storedOtpHash) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401);
    }

    const normalizedSetupOtp = normalizeOpsOtpCode(input.otp);
    if (normalizedSetupOtp.length !== 6) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'OTP must be exactly 6 digits', 400, {
        kind: 'validation',
        hintKey: 'ops_otp_invalid_format'
      });
    }
    const incomingOtpHash = hashOpaqueToken(normalizedSetupOtp);
    if (incomingOtpHash !== storedOtpHash) {
      const attempts = await countInWindow(this.fastify.redis, attemptKey, OPS_INVITE_SETUP_OTP_TTL_SECONDS);
      if (attempts >= OPS_INVITE_SETUP_OTP_MAX_ATTEMPTS) {
        await this.fastify.redis.del(otpKey, payloadKey, attemptKey);
      }
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401, {
        kind: 'auth',
        hintKey: 'ops_otp_invalid',
        attemptsRemaining: Math.max(0, OPS_INVITE_SETUP_OTP_MAX_ATTEMPTS - attempts),
        retryable: attempts < OPS_INVITE_SETUP_OTP_MAX_ATTEMPTS
      });
    }
    const limits = [{ key: attemptKey, max: OPS_INVITE_SETUP_OTP_MAX_ATTEMPTS }];
    if (!(await isMatchedOtpUsable(this.fastify.redis, otpKey, storedOtpHash, limits))) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401, {
        kind: 'auth',
        hintKey: 'ops_otp_invalid'
      });
    }

    const existingUserByEmail = await this.fastify.prisma.user.findUnique({ where: { email: invite.inviteEmail } });
    if (existingUserByEmail) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Email is already in use by a customer or admin account', 409);
    }
    const existing = await prisma.opsUser.findUnique({ where: { email: invite.inviteEmail } });
    if (existing?.isActive) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Ops user already exists for invite email', 409);
    }

    if (setupPayload.phone) {
      const existingByPhone = await prisma.opsUser.findFirst({ where: { phone: { in: phoneSpellings(setupPayload.phone) } } });
      if (existingByPhone && existingByPhone.id !== existing?.id) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Ops user already exists for invite phone number', 409);
      }
    }

    if (existing) {
      // While the account is still deactivated nobody can sign in, so none can appear after this.
      await this.deleteBrowserSessions(existing.id);
    }

    // The account, the invite and the audit entry commit together; a CAS race must not leave a
    // dangling opsUser row.
    const opsUser = await this.runAuditedMutation(async ({ tx: rawTx, audit }) => {
      const tx = rawTx as unknown as OpsPrismaLike;
      // First, so a second accept at the same moment gets the 409; undone if the account cannot be created.
      const consumeResult = await tx.opsUserInvite.updateMany({
        where: { id: invite.id, status: { in: ['CREATED', 'EMAIL_SENT'] } },
        data: { status: 'CONSUMED', consumedAt: new Date() }
      });
      if (consumeResult.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Ops invite is no longer active or was already consumed', 409);
      }

      const account = {
        phone: setupPayload.phone ?? null,
        name: setupPayload.name,
        ipAllowlist: invite.ipAllowlist,
        permissions: normalizeStoredOpsPermissions(invite.permissions)
      };
      let user: Pick<OpsUserProfileRecord, 'id' | 'email' | 'name' | 'permissions'>;
      if (existing) {
        const reactivated = await tx.opsUser.updateMany({
          where: { id: existing.id, isActive: false },
          data: { ...account, isActive: true }
        });
        if (reactivated.count === 0) {
          throw new AppError(ERROR_CODES.CONFLICT, 'Ops user already exists for invite email', 409);
        }
        user = { id: existing.id, email: existing.email, name: account.name, permissions: account.permissions };
      } else {
        user = await tx.opsUser.create({ data: { ...account, email: invite.inviteEmail } });
      }

      await audit({
        opsUserId: user.id,
        actionType: 'INVITE_CONSUMED',
        actionStatus: 'EXECUTED',
        requestId: `invite-consume:${invite.id}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: {
          inviteId: invite.id,
          inviteEmail: invite.inviteEmail,
          ...(existing ? { reactivated: true } : {})
        }
      });
      return user;
    });

    await this.fastify.redis.del(otpKey, payloadKey, attemptKey);

    return {
      opsUserId: opsUser.id,
      email: opsUser.email,
      name: opsUser.name,
      permissions: opsUser.permissions
    };
  }

  async requestEmailOtp(input: {
    opsUserId: string;
    action: string;
    /** Record the action will change. Optional so untargeted actions and older clients keep working. */
    targetId?: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{ challengeId: string; expiresAt: string }> {
    if (!OPS_CRITICAL_OTP_ACTION_SET.has(input.action)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Unsupported OTP action', 400);
    }

    const prisma = this.prisma();
    const opsUser = await prisma.opsUser.findUnique({ where: { id: input.opsUserId } });
    if (!opsUser || !opsUser.isActive) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Ops user not found', 404);
    }
    const targetLabel = input.targetId ? await this.resolveOtpTargetLabel(input.action, input.targetId) : null;
    const code = crypto.randomInt(100000, 999999).toString();
    const codeHash = hashOpaqueToken(code);
    const expiresAt = new Date(Date.now() + OPS_OTP_TTL_MS);
    const challenge = await this.runAuditedMutation(async ({ tx, audit }) => {
      const created = await (tx as unknown as OpsPrismaLike).opsOtpChallenge.create({
        data: {
          opsUserId: opsUser.id,
          action: input.action,
          ...(input.targetId ? { targetId: input.targetId } : {}),
          codeHash,
          status: 'PENDING',
          expiresAt
        }
      });
      await audit({
        opsUserId: opsUser.id,
        actionType: 'OTP_CHALLENGE_REQUESTED',
        actionStatus: 'EXECUTED',
        requestId: `otp-request:${created.id}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: {
          challengeId: created.id,
          action: input.action,
          expiresAt: expiresAt.toISOString(),
          ...(input.targetId ? { targetId: input.targetId } : {})
        }
      });
      return created;
    });

    const opsOtpJobId = `ops-otp-${challenge.id}-${Date.now()}`;
    try {
      await this.fastify.queues.notifications.add('send-email', {
        to: opsUser.email,
        template: 'OpsActionOtp',
        data: {
          name: opsUser.name,
          // Naming the target lets the operator spot a code requested for something else.
          action: targetLabel ? `${input.action} (${targetLabel})` : input.action,
          code,
          expiresAt: expiresAt.toISOString()
        }
      }, { jobId: opsOtpJobId });
    } catch (error) {
      await sendNotificationFailureAlert({
        prisma: this.fastify.prisma,
        template: 'OpsActionOtp',
        channel: 'EMAIL',
        recipient: opsUser.email,
        errorMessage: error instanceof Error ? error.message : 'Unable to enqueue ops action OTP email',
        failureStage: 'QUEUE_ENQUEUE',
        queueName: 'notifications',
        jobName: 'send-email',
        jobId: opsOtpJobId
      });
      throw error;
    }

    return {
      challengeId: challenge.id,
      expiresAt: expiresAt.toISOString()
    };
  }

  /** Human-readable target for the OTP email. Refuses a target that does not exist. */
  private async resolveOtpTargetLabel(action: string, targetId: string): Promise<string> {
    const prisma = this.fastify.prisma;
    let label: string | null | undefined = targetId;
    if (action === 'user-deactivate') {
      label = (await prisma.opsUser.findUnique({ where: { id: targetId }, select: { email: true } }))?.email;
    } else if (action === 'admin-user-deactivate' || action === 'admin-permissions-update') {
      const user = await prisma.user.findUnique({ where: { id: targetId }, select: { email: true, role: true } });
      label = user?.role === 'ADMIN' ? (user.email ?? targetId) : null;
    } else if (action === 'invite-revoke') {
      const select = { inviteEmail: true } as const;
      label =
        (await prisma.opsUserInvite.findUnique({ where: { id: targetId }, select }))?.inviteEmail ??
        (await prisma.adminUserInvite.findUnique({ where: { id: targetId }, select }))?.inviteEmail;
    }
    if (!label) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'The record this code is for was not found', 404);
    }
    return label;
  }

  /**
   * Verifies an emailed OTP.
   *
   * With `expectedAction` the code is used up: it cannot authorise anything else afterwards. Without
   * it (`POST /ops/otp/verify`) the code is only confirmed and the action still has to use it.
   *
   * Prefer `runOtpAuthorisedMutation`, which uses the code in the same transaction as the change.
   */
  async verifyEmailOtp(input: {
    opsUserId: string;
    challengeId: string;
    code: string;
    expectedAction?: OpsCriticalOtpAction;
    targetId?: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{ verified: true }> {
    const challenge = await this.checkOtpChallenge(input);

    if (input.expectedAction) {
      const claim: OpsOtpActionInput = { ...input, expectedAction: input.expectedAction };
      await this.runAuditedMutation((context) => this.claimOtpChallenge(context, claim, challenge));
      const requestContext = opsOtpRequestContext.getStore();
      if (requestContext) requestContext.claimedChallengeId = challenge.id;
      return { verified: true };
    }

    if (challenge.status === 'VERIFIED') {
      return { verified: true };
    }
    await this.runAuditedMutation(async ({ tx, audit }) => {
      // Atomic CAS: only verify if still pending (prevents races with concurrent verification)
      const result = await (tx as unknown as OpsPrismaLike).opsOtpChallenge.updateMany({
        where: { id: challenge.id, status: 'PENDING', consumedAt: null, failedAttempts: { lt: OPS_OTP_MAX_ATTEMPTS } },
        data: { status: 'VERIFIED', verifiedAt: new Date() }
      });
      if (result.count === 0) throw this.otpUsedConcurrentlyError();
      await audit({
        opsUserId: input.opsUserId,
        actionType: 'OTP_CHALLENGE_VERIFIED',
        actionStatus: 'EXECUTED',
        requestId: `otp-verified:${challenge.id}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: { challengeId: challenge.id }
      });
    });
    return { verified: true };
  }

  private otpUsedConcurrentlyError(): AppError {
    return new AppError(
      ERROR_CODES.CONFLICT,
      'OTP challenge was concurrently consumed. Request a fresh OTP and retry.',
      409,
      {
        kind: 'business_rule',
        hintKey: 'ops_otp_challenge_consumed_concurrently',
        retryable: false,
        remediation: 'Click "Send OTP to email" to request a new code, then retry the action.'
      }
    );
  }

  /** Marks the code as used, inside the caller's transaction. */
  private async claimOtpChallenge(
    { tx, audit }: OpsAuditedMutationContext,
    input: OpsOtpActionInput,
    challenge: OpsOtpChallengeRecord
  ): Promise<void> {
    const now = new Date();
    const result = await (tx as unknown as OpsPrismaLike).opsOtpChallenge.updateMany({
      // The attempts are checked again here: wrong codes sent at the same time may have used them up.
      // So is the operator: another one may have deactivated this account since the code was checked.
      where: {
        id: challenge.id,
        status: challenge.status,
        consumedAt: null,
        failedAttempts: { lt: OPS_OTP_MAX_ATTEMPTS },
        opsUser: { isActive: true }
      },
      data: { status: 'VERIFIED', consumedAt: now, ...(challenge.status === 'PENDING' ? { verifiedAt: now } : {}) }
    });
    if (result.count === 0) throw this.otpUsedConcurrentlyError();
    await audit({
      opsUserId: input.opsUserId,
      actionType: 'OTP_CHALLENGE_VERIFIED',
      actionStatus: 'EXECUTED',
      // A retry after a transient failure uses the same challenge again; `requestId` is unique.
      requestId: `otp-used:${challenge.id}${challenge.requestHash ? `:retry-${now.getTime()}` : ''}`,
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method,
      summary: {
        challengeId: challenge.id,
        action: input.expectedAction,
        ...(input.targetId ? { targetId: input.targetId, targetWasBound: Boolean(challenge.targetId) } : {})
      }
    });
  }

  /** Every check that does not change the challenge, plus counting a wrong code. */
  private async checkOtpChallenge(input: {
    opsUserId: string;
    challengeId: string;
    code: string;
    expectedAction?: OpsCriticalOtpAction;
    targetId?: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<OpsOtpChallengeRecord> {
    const prisma = this.prisma();
    const challenge = await prisma.opsOtpChallenge.findUnique({ where: { id: input.challengeId } });
    if (!challenge || challenge.opsUserId !== input.opsUserId) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'OTP challenge not found', 404, {
        kind: 'auth',
        hintKey: 'ops_otp_challenge_not_found',
        retryable: false
      });
    }
    if (input.expectedAction && challenge.action !== input.expectedAction) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'OTP challenge action mismatch', 403, {
        kind: 'auth',
        hintKey: 'ops_otp_action_mismatch',
        retryable: false
      });
    }
    if (input.expectedAction && challenge.targetId && challenge.targetId !== input.targetId) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'This code was requested for a different record', 403, {
        kind: 'auth',
        hintKey: 'ops_otp_target_mismatch',
        retryable: false,
        remediation: 'Click "Send OTP to email" to request a code for this record.'
      });
    }
    const normalizedCode = normalizeOpsOtpCode(input.code);
    if (normalizedCode.length !== 6) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'OTP must be exactly 6 digits', 400, {
        kind: 'validation',
        hintKey: 'ops_otp_invalid_format'
      });
    }

    // After a transient failure only the identical request may use the code again.
    const reservedForOtherRequest =
      Boolean(challenge.requestHash) && challenge.requestHash !== opsOtpRequestContext.getStore()?.requestHash;
    const usable =
      (challenge.status === 'PENDING' || challenge.status === 'VERIFIED') &&
      challenge.failedAttempts < OPS_OTP_MAX_ATTEMPTS &&
      !challenge.consumedAt &&
      !reservedForOtherRequest;
    if (!usable) {
      const currentStatus = challenge.consumedAt || reservedForOtherRequest ? 'USED' : challenge.status;
      throw new AppError(
        ERROR_CODES.CONFLICT,
        `OTP challenge is not pending (current status: ${currentStatus}). Request a fresh OTP and retry.`,
        409,
        {
          kind: 'business_rule',
          hintKey: 'ops_otp_challenge_not_pending',
          retryable: false,
          remediation: 'Click "Send OTP to email" to request a new code, then retry the action.',
          currentStatus
        }
      );
    }
    if (challenge.expiresAt.getTime() < Date.now()) {
      // Atomic CAS: only mark expired if still pending (prevents races)
      await prisma.opsOtpChallenge.updateMany({
        where: { id: challenge.id, status: 'PENDING' },
        data: { status: 'EXPIRED' }
      });
      throw new AppError(ERROR_CODES.TOKEN_EXPIRED, 'OTP challenge expired', 401, {
        kind: 'auth',
        hintKey: 'ops_otp_expired',
        retryable: false,
        remediation: 'Click "Send OTP to email" to request a new code, then retry the action.'
      });
    }

    if (hashOpaqueToken(normalizedCode) !== challenge.codeHash) {
      // Counted by the database: codes tried at the same moment all read the same count above.
      const [counted] = await prisma.opsOtpChallenge.updateManyAndReturn({
        where: { id: challenge.id, failedAttempts: { lt: OPS_OTP_MAX_ATTEMPTS } },
        data: { failedAttempts: { increment: 1 } }
      });
      // No row: other attempts have already used up the limit.
      const attempts = counted?.failedAttempts ?? OPS_OTP_MAX_ATTEMPTS;
      if (attempts >= OPS_OTP_MAX_ATTEMPTS) {
        await prisma.opsOtpChallenge.updateMany({
          where: { id: challenge.id, status: { in: ['PENDING', 'VERIFIED'] }, consumedAt: null },
          data: { status: 'FAILED' }
        });
      }

      await this.appendAuditLog({
        opsUserId: input.opsUserId,
        actionType: 'OTP_CHALLENGE_FAILED',
        actionStatus: 'FAILED',
        requestId: `otp-failed:${challenge.id}:${crypto.randomUUID()}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: {
          challengeId: challenge.id,
          failedAttempts: attempts
        }
      });

      const attemptsRemaining = Math.max(0, OPS_OTP_MAX_ATTEMPTS - attempts);
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid OTP code', 401, {
        kind: 'auth',
        hintKey: 'ops_otp_invalid',
        attemptsRemaining,
        retryable: attemptsRemaining > 0,
        remediation:
          attemptsRemaining > 0
            ? 'Check the latest email for the 6-digit code and try again.'
            : 'Maximum attempts reached. Click "Send OTP to email" to request a new code.'
      });
    }

    return challenge;
  }

  async saveConfigDraft(input: {
    opsUserId: string;
    domain?: OpsConfigDomain;
    values: Record<string, OpsConfigValidationInputValue>;
    challengeId: string;
    otpCode: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{
    valid: boolean;
    savedKeys: string[];
    domain: OpsConfigDomain;
    requiresRestart: boolean;
    masked: Array<{ key: string; maskedValue: string }>;
  }> {
    const otp: OpsOtpActionInput = {
      opsUserId: input.opsUserId,
      challengeId: input.challengeId,
      code: input.otpCode,
      expectedAction: 'config-save',
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method
    };
    // Check the code before reporting on the draft.
    await this.checkOtpChallenge(otp);

    const validation = await this.validateConfigDraft({
      opsUserId: input.opsUserId,
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method,
      ...(input.domain ? { domain: input.domain } : {}),
      values: input.values,
      skipAuditLog: true
    });
    if (!validation.valid) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Config draft failed validation', 400, {
        errors: validation.errors,
        warnings: validation.warnings
      });
    }

    const keyVersion = resolveOpsEncryptionKeyVersion();
    const savedKeys: string[] = [];
    const masked: Array<{ key: string; maskedValue: string }> = [];
    const writes: Array<{ key: string; prismaDomain: ReturnType<typeof toPrismaOpsConfigDomain>; value: string }> = [];
    let primaryDomain: OpsConfigDomain | null = input.domain ?? null;

    for (const [key, value] of Object.entries(input.values)) {
      if (!isOpsConfigRuntimeOverlayKey(key)) {
        continue;
      }

      const resolvedDomain = input.domain ?? resolveOpsConfigDomainForKey(key);
      if (!resolvedDomain) {
        continue;
      }
      primaryDomain = primaryDomain ?? resolvedDomain;
      const normalized = normalizeConfigValue(value);
      writes.push({ key, prismaDomain: toPrismaOpsConfigDomain(resolvedDomain), value: normalized });
      savedKeys.push(key);
      masked.push({ key, maskedValue: normalized ? maskSecretValue(normalized) : '••••••••' });
    }

    const responseDomain = primaryDomain ?? input.domain ?? 'core';

    // All keys, the used code and the audit entry are saved together, or none of them are.
    await this.runOtpAuthorisedMutation(otp, async ({ tx, audit }) => {
      const prisma = tx as unknown as OpsPrismaLike;
      for (const { key, prismaDomain, value } of writes) {
        if (!value) {
          await prisma.opsConfigSecret.updateMany({
            where: {
              domain: prismaDomain,
              secretKey: key,
              isActive: true
            },
            data: {
              isActive: false,
              opsUserId: input.opsUserId
            }
          });
          continue;
        }

        const saved = {
          opsUserId: input.opsUserId,
          encryptedValue: encryptOpsConfigValue(value),
          keyVersion,
          requiresRestart: true,
          isActive: true
        };
        await prisma.opsConfigSecret.upsert({
          where: { domain_secretKey: { domain: prismaDomain, secretKey: key } },
          create: { ...saved, domain: prismaDomain, secretKey: key },
          update: saved
        });
      }

      await audit({
        opsUserId: input.opsUserId,
        actionType: 'ENV_UPDATE',
        actionStatus: 'EXECUTED',
        requestId: `config-save:${crypto.randomUUID()}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: {
          domain: responseDomain,
          savedKeys,
          requiresRestart: true,
          dbBacked: true
        }
      });
    });

    return {
      valid: true,
      savedKeys,
      domain: responseDomain,
      requiresRestart: true,
      masked
    };
  }

  async cleanupExpiredInvites(input: {
    requestIp: string;
    requestPath: string;
    method: string;
    actorOpsUserId?: string;
  }): Promise<{ cleaned: number }> {
    const resolvedActorId = await this.resolveAuditActorOpsUserId(input.actorOpsUserId);
    return this.runAuditedMutation(async ({ tx, audit }) => {
      const prisma = tx as unknown as OpsPrismaLike;
      const active = { status: { in: ['CREATED', 'EMAIL_SENT'] } };
      const expired = await prisma.opsUserInvite.findMany({
        where: { ...active, expiresAt: { lt: new Date() } },
        orderBy: { createdAt: 'asc' },
        take: OPS_INVITE_CLEANUP_BATCH
      });

      let cleaned = 0;
      for (const invite of expired) {
        const result = await prisma.opsUserInvite.updateMany({
          where: { id: invite.id, ...active },
          data: { status: 'EXPIRED_CLEANED' }
        });
        if (result.count === 0) continue;
        cleaned += 1;
        await audit({
          opsUserId: resolvedActorId,
          actionType: 'INVITE_EXPIRED_CLEANED',
          actionStatus: 'EXECUTED',
          requestId: `invite-cleanup:${invite.id}`,
          requestIp: input.requestIp,
          requestPath: input.requestPath,
          method: input.method,
          summary: {
            inviteId: invite.id,
            inviteEmail: invite.inviteEmail
          }
        });
      }
      return { cleaned };
    });
  }

  async getConfigOverview(input: {
    opsUserId: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{
    generatedAt: string;
    runtimeProfile: 'development-like' | 'production-like';
    domains: Array<{
      domain: OpsConfigDomain;
      label: string;
      items: Array<{
        key: string;
        present: boolean;
        placeholder: boolean;
        mutableViaOps: boolean;
        requiresRestart: boolean;
        runtimeSource?: 'env-bootstrap' | 'db-overlay';
        note?: string;
        /** A saved DB-overlay value differs from what this process is running with. */
        restartPending: boolean;
      }>;
    }>;
    strictProfileHealth: {
      noPlaceholdersInStrict: boolean;
      missingRequiredKeysInStrict: string[];
    };
  }> {
    const profile = isProductionLikeProfile() ? 'production-like' : 'development-like';
    const restartPending = new Set(await this.resolveRestartPendingConfigKeys());
    const strictMissing = profile === 'production-like' ? findMissingStrictOpsConfigKeys(process.env) : [];
    // Kept apart from strictMissing: /health/ready uses that list too and counts a placeholder as filled in.
    const strictPlaceholderViolations =
      profile === 'production-like'
        ? computeRequiredOpsConfigKeys(process.env, true).filter((key) => isPlaceholderValue(process.env[key]))
        : [];

    await this.appendAuditLog({
      opsUserId: input.opsUserId,
      actionType: 'ENV_READ',
      actionStatus: 'EXECUTED',
      requestId: `config-overview:${crypto.randomUUID()}`,
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method,
      summary: { runtimeProfile: profile, strictMissingCount: strictMissing.length }
    });

    return {
      generatedAt: new Date().toISOString(),
      runtimeProfile: profile,
      domains: OPS_CONFIG_OVERVIEW_GROUPS.map((group) => ({
        domain: group.domain,
        label: group.label,
        items: group.items.map((item) => {
          const value = process.env[item.key];
          return {
            key: item.key,
            present: Boolean(value && value.trim().length > 0),
            placeholder: isPlaceholderValue(value),
            mutableViaOps: item.mutableViaOps,
            requiresRestart: item.requiresRestart,
            ...(item.runtimeSource ? { runtimeSource: item.runtimeSource } : {}),
            ...(item.note ? { note: item.note } : {}),
            restartPending: restartPending.has(item.key)
          };
        })
      })),
      strictProfileHealth: {
        noPlaceholdersInStrict: strictPlaceholderViolations.length === 0,
        missingRequiredKeysInStrict: strictMissing
      }
    };
  }

  async validateConfigDraft(input: {
    opsUserId: string;
    requestIp: string;
    requestPath: string;
    method: string;
    domain?: OpsConfigDomain;
    values: Record<string, OpsConfigValidationInputValue>;
    skipAuditLog?: boolean;
  }): Promise<{
    valid: boolean;
    domain: OpsConfigDomain | null;
    checkedKeys: string[];
    errors: OpsConfigValidationIssue[];
    warnings: OpsConfigValidationIssue[];
    requiresRestart: boolean;
  }> {
    const errors: OpsConfigValidationIssue[] = [];
    const warnings: OpsConfigValidationIssue[] = [];
    const checkedKeys = Object.keys(input.values);

    if (checkedKeys.length === 0) {
      errors.push({
        key: 'values',
        code: 'EMPTY_DRAFT',
        message: 'At least one config key must be provided for validation.'
      });
    }

    const bootstrapKeys = checkedKeys.filter((key) => isOpsConfigBootstrapKey(key));
    for (const key of bootstrapKeys) {
      errors.push({
        key,
        code: 'BOOTSTRAP_KEY_NOT_DB_APPLICABLE',
        message: `${key} must be configured in the deployment environment and cannot be activated from DB-backed ops config.`
      });
    }

    const unknownKeys = checkedKeys.filter((key) => !isOpsConfigBootstrapKey(key) && !isOpsConfigMutableKey(key));
    for (const key of unknownKeys) {
      errors.push({
        key,
        code: 'KEY_NOT_ALLOWLISTED',
        message: `${key} is not allowlisted for ops config validation.`
      });
    }

    const draftEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const [key, value] of Object.entries(input.values)) {
      draftEnv[key] = normalizeConfigValue(value);
      if (isPlaceholderValue(draftEnv[key])) {
        warnings.push({
          key,
          code: 'PLACEHOLDER_VALUE',
          message: `${key} looks like a placeholder value.`
        });
      }
    }

    const strictProfile = isProductionLikeProfile();

    // Validate only keys in this save batch — full go-live requirements stay on /health/ready.
    if (checkedKeys.includes('PAYMENT_PROVIDER')) {
      const paymentProvider = (draftEnv.PAYMENT_PROVIDER ?? '').trim().toLowerCase();
      if (paymentProvider && !['razorpay', 'cod', 'noop'].includes(paymentProvider)) {
        errors.push({
          key: 'PAYMENT_PROVIDER',
          code: 'UNSUPPORTED_PROVIDER',
          message: `Unsupported PAYMENT_PROVIDER: ${paymentProvider}`
        });
      } else if (strictProfile && paymentProvider === 'noop') {
        errors.push({
          key: 'PAYMENT_PROVIDER',
          code: 'NOOP_BLOCKED_IN_STRICT_PROFILE',
          message: 'PAYMENT_PROVIDER=noop is not allowed in production-like profiles.'
        });
      }
    }

    // SHIPPING_PROVIDER validation removed — mutableViaOps: false means it cannot appear
    // in a config draft. Routing auto-detects from credentials (resolveDualShippingRuntime).

    if (checkedKeys.includes('SMS_PROVIDER')) {
      const smsProvider = (draftEnv.SMS_PROVIDER ?? '').trim().toLowerCase();
      if (smsProvider && !['msg91', 'fast2sms', 'noop'].includes(smsProvider)) {
        errors.push({
          key: 'SMS_PROVIDER',
          code: 'UNSUPPORTED_PROVIDER',
          message: `Unsupported SMS_PROVIDER: ${smsProvider}`
        });
      } else if (strictProfile && smsProvider === 'noop') {
        // The worker process refuses to start with it.
        errors.push({
          key: 'SMS_PROVIDER',
          code: 'NOOP_BLOCKED_IN_STRICT_PROFILE',
          message: 'SMS_PROVIDER=noop is not allowed in production-like profiles.'
        });
      }
    }

    if (checkedKeys.includes('MEDIA_STORAGE_PROVIDER')) {
      const mediaProvider = (draftEnv.MEDIA_STORAGE_PROVIDER ?? '').trim().toLowerCase();
      if (mediaProvider && !['local', 'r2', 'cloudflare-r2'].includes(mediaProvider)) {
        errors.push({
          key: 'MEDIA_STORAGE_PROVIDER',
          code: 'UNSUPPORTED_PROVIDER',
          message: `Unsupported MEDIA_STORAGE_PROVIDER: ${mediaProvider}`
        });
      } else if (strictProfile && mediaProvider === 'local') {
        errors.push({
          key: 'MEDIA_STORAGE_PROVIDER',
          code: 'LOCAL_MEDIA_IN_STRICT_PROFILE',
          message: 'MEDIA_STORAGE_PROVIDER=local is for development only; use r2 in production.'
        });
      }
    }

    for (const key of ['R2_PUBLIC_BASE_URL', 'MEDIA_CDN_BASE_URL']) {
      const value = checkedKeys.includes(key) ? (draftEnv[key] ?? '') : '';
      if (value && !(value.startsWith('https://') && URL.canParse(value))) {
        errors.push({
          key,
          code: 'INVALID_MEDIA_BASE_URL',
          message: `${key} must be a full address that starts with https://, for example https://cdn.example.com.`
        });
      }
    }

    for (const key of ['RESEND_API_KEY', 'RESEND_FROM']) {
      if (!checkedKeys.includes(key)) {
        continue;
      }
      const value = draftEnv[key] ?? '';
      const fallback = deploymentEnvValue(key)?.trim();
      if (!value && (!fallback || isPlaceholderValue(fallback))) {
        errors.push({
          key,
          code: 'NEEDED_FOR_SIGN_IN',
          message: `${key} cannot be empty: the .env file has no value for it, and ops and admin sign-in codes are sent by email.`
        });
      } else if (value && key === 'RESEND_API_KEY' && !value.startsWith('re_')) {
        errors.push({ key, code: 'INVALID_RESEND_API_KEY', message: 'RESEND_API_KEY must start with re_.' });
      } else if (value && key === 'RESEND_FROM' && !SENDER_ADDRESS.test(value)) {
        errors.push({
          key,
          code: 'INVALID_RESEND_FROM',
          message: 'RESEND_FROM must be an email address, for example orders@example.com or My Shop <orders@example.com>.'
        });
      } else {
        warnings.push({
          key,
          code: 'SIGN_IN_EMAIL_DEPENDS_ON_THIS',
          message:
            'Ops and admin sign-in codes are sent with this. If the value is wrong, nobody can sign in after the restart and it has to be corrected on the server. Check it in Resend before saving.'
        });
      }
    }

    for (const key of BOOT_PARSED_ALLOWLIST_KEYS) {
      if (!checkedKeys.includes(key)) {
        continue;
      }
      try {
        parseWebhookIpAllowlist(draftEnv[key]);
      } catch (error) {
        errors.push({
          key,
          code: 'INVALID_IP_ALLOWLIST',
          message: `${key} must be IP addresses or CIDR ranges separated by commas. ${error instanceof Error ? error.message : ''}`.trim()
        });
      }
    }

    for (const key of checkedKeys) {
      if (isOpsConfigBootstrapKey(key) || !isOpsConfigMutableKey(key)) {
        continue;
      }
      const value = (draftEnv[key] ?? '').trim();
      if (!value) {
        continue;
      }
      if (strictProfile && isPlaceholderValue(value)) {
        errors.push({
          key,
          code: 'PLACEHOLDER_BLOCKED_IN_STRICT_PROFILE',
          message: `${key} cannot use placeholder values in production-like profiles.`
        });
      }
      const smallest = NUMBER_KEYS_THAT_MAY_BE_ZERO.has(key) ? 0 : 1;
      if (NUMBER_KEY.test(key) && !(/^\d+$/.test(value) && Number(value) >= smallest)) {
        errors.push({
          key,
          code: 'INVALID_NUMBER',
          message: `${key} must be a whole number of ${smallest} or more, without a unit. Leave it empty to remove the saved value.`
        });
      }
    }

    const result = {
      valid: errors.length === 0,
      domain: input.domain ?? null,
      checkedKeys,
      errors,
      warnings,
      requiresRestart: checkedKeys.length > 0
    };

    if (!input.skipAuditLog) {
      await this.appendAuditLog({
        opsUserId: input.opsUserId,
        actionType: 'ENV_READ',
        actionStatus: result.valid ? 'EXECUTED' : 'FAILED',
        requestId: crypto.randomUUID(),
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: {
          dryRun: true,
          domain: input.domain ?? null,
          checkedKeys,
          errors: errors.length,
          warnings: warnings.length
        }
      });
    }

    return result;
  }

  /**
   * Lists ops user invites, optionally filtered by status.
   * @param query - Optional status filter and pagination params.
   * @returns Paginated list of invites with metadata.
   */
  async listOpsInvites(query: {
    status?: OpsUserInviteStatus;
    page?: number;
    limit?: number;
  }): Promise<{
    items: Array<{
      id: string;
      inviteEmail: string;
      inviteName: string;
      status: OpsUserInviteStatus;
      permissions: string[];
      ipAllowlist: string[];
      expiresAt: string;
      createdAt: string;
      createdByOpsUserId: string | null;
    }>;
    page: number;
    limit: number;
    total: number;
  }> {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const skip = (page - 1) * limit;
    const where: Record<string, unknown> = query.status ? { status: query.status } : {};

    const [items, total] = await Promise.all([
      this.prisma().opsUserInvite.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
      }),
      this.prisma().opsUserInvite.count({ where })
    ]);

    return {
      items: items.map((invite) => ({
        id: invite.id,
        inviteEmail: invite.inviteEmail,
        inviteName: invite.inviteName,
        status: invite.status,
        permissions: invite.permissions,
        ipAllowlist: invite.ipAllowlist,
        expiresAt: invite.expiresAt.toISOString(),
        createdAt: invite.createdAt.toISOString(),
        createdByOpsUserId: invite.createdByOpsUserId ?? null
      })),
      page,
      limit,
      total
    };
  }

  /**
   * Revokes an active ops invite by ID, preventing it from being consumed.
   * @param input - Invite ID, revoking ops user, and audit context.
   * @returns The revoked invite ID and new status.
   */
  async revokeOpsInvite(input: {
    inviteId: string;
    revokerOpsUserId: string;
    challengeId: string;
    otpCode: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{ inviteId: string; revoked: true }> {
    const otp: OpsOtpActionInput = {
      opsUserId: input.revokerOpsUserId,
      challengeId: input.challengeId,
      code: input.otpCode,
      expectedAction: 'invite-revoke',
      targetId: input.inviteId,
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method
    };
    return this.runOtpAuthorisedMutation(otp, async ({ tx, audit }) => {
      const prisma = tx as unknown as OpsPrismaLike;
      const invite = await prisma.opsUserInvite.findUnique({ where: { id: input.inviteId } });

      if (!invite) {
        throw new AppError(ERROR_CODES.NOT_FOUND, 'Ops invite not found', 404);
      }
      if (!['CREATED', 'EMAIL_SENT'].includes(invite.status)) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Ops invite is no longer active and cannot be revoked', 409);
      }

      const revokeResult = await prisma.opsUserInvite.updateMany({
        where: { id: input.inviteId, status: { in: ['CREATED', 'EMAIL_SENT'] } },
        data: { status: 'CANCELLED' }
      });
      if (revokeResult.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Ops invite was concurrently consumed or revoked', 409);
      }

      await audit({
        opsUserId: input.revokerOpsUserId,
        actionType: 'INVITE_REVOKED',
        actionStatus: 'EXECUTED',
        requestId: `invite-revoke:${input.inviteId}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: {
          inviteId: input.inviteId,
          inviteEmail: invite.inviteEmail
        }
      });

      return { inviteId: input.inviteId, revoked: true as const };
    });
  }

  /**
   * Lists ops users with optional active/inactive filter and pagination.
   * @param query - Optional isActive filter and pagination params.
   * @returns Paginated list of ops user summaries.
   */
  async listOpsUsers(query: {
    isActive?: boolean;
    page?: number;
    limit?: number;
  }): Promise<{
    items: Array<{
      id: string;
      email: string;
      name: string;
      permissions: string[];
      isActive: boolean;
      ipAllowlist: string[];
      lastLoginAt: string | null;
      createdAt: string;
    }>;
    page: number;
    limit: number;
    total: number;
  }> {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const skip = (page - 1) * limit;
    const where: Record<string, unknown> = {
      email: { not: OPS_SYSTEM_ACTOR_EMAIL },
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {})
    };

    const [items, total] = await Promise.all([
      this.prisma().opsUser.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          email: true,
          name: true,
          permissions: true,
          isActive: true,
          ipAllowlist: true,
          lastLoginAt: true,
          createdAt: true
        }
      }),
      this.prisma().opsUser.count({ where })
    ]);

    return {
      items: items.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        permissions: normalizeStoredOpsPermissions(u.permissions),
        isActive: u.isActive,
        ipAllowlist: u.ipAllowlist,
        lastLoginAt: u.lastLoginAt ? u.lastLoginAt.toISOString() : null,
        createdAt: u.createdAt ? u.createdAt.toISOString() : new Date(0).toISOString()
      })),
      page,
      limit,
      total
    };
  }

  /**
   * Returns full profile for a single ops user by ID.
   * @param opsUserId - The ops user's UUID.
   * @returns Full profile including permissions and IP allowlist.
   */
  async getOpsUserById(opsUserId: string): Promise<{
    id: string;
    email: string;
    name: string;
    phone: string | null;
    permissions: string[];
    isActive: boolean;
    ipAllowlist: string[];
    lastLoginAt: string | null;
    createdAt: string;
  }> {
    const opsUser = await this.prisma().opsUser.findUnique({
      where: { id: opsUserId },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        permissions: true,
        isActive: true,
        ipAllowlist: true,
        lastLoginAt: true,
        createdAt: true
      }
    });

    if (!opsUser) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Ops user not found', 404);
    }

    return {
      id: opsUser.id,
      email: opsUser.email,
      name: opsUser.name,
      phone: opsUser.phone ?? null,
      permissions: normalizeStoredOpsPermissions(opsUser.permissions),
      isActive: opsUser.isActive,
      ipAllowlist: opsUser.ipAllowlist,
      lastLoginAt: opsUser.lastLoginAt ? opsUser.lastLoginAt.toISOString() : null,
      createdAt: opsUser.createdAt ? opsUser.createdAt.toISOString() : new Date(0).toISOString()
    };
  }

  /**
   * Deactivates an ops user. All session guards perform a live isActive DB check,
   * so any existing sessions are immediately rejected. Cannot deactivate self.
   * @param input - Target user ID, requestor ID, and audit context.
   * @returns Deactivation confirmation.
   */
  async deactivateOpsUser(input: {
    targetOpsUserId: string;
    requestorOpsUserId: string;
    reason: string;
    challengeId: string;
    otpCode: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{ opsUserId: string; deactivated: true }> {
    if (input.targetOpsUserId === input.requestorOpsUserId) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'Ops user cannot deactivate their own account', 403);
    }

    const otp: OpsOtpActionInput = {
      opsUserId: input.requestorOpsUserId,
      challengeId: input.challengeId,
      code: input.otpCode,
      expectedAction: 'user-deactivate',
      targetId: input.targetOpsUserId,
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method
    };
    return this.runOtpAuthorisedMutation(otp, async ({ tx, audit }) => {
      const prisma = tx as unknown as OpsPrismaLike;
      const target = await prisma.opsUser.findUnique({ where: { id: input.targetOpsUserId } });
      if (!target) {
        throw new AppError(ERROR_CODES.NOT_FOUND, 'Ops user not found', 404);
      }
      if (!target.isActive) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Ops user is already deactivated', 409);
      }

      // Atomic CAS: only deactivate if still active (prevents races with concurrent deactivation)
      const deactivateResult = await prisma.opsUser.updateMany({
        where: { id: input.targetOpsUserId, isActive: true },
        data: { isActive: false }
      });
      if (deactivateResult.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Ops user was concurrently deactivated', 409);
      }

      await audit({
        opsUserId: input.requestorOpsUserId,
        actionType: 'USER_DEACTIVATED',
        actionStatus: 'EXECUTED',
        requestId: `user-deactivate:${input.targetOpsUserId}:${crypto.randomUUID()}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: {
          targetOpsUserId: input.targetOpsUserId,
          targetEmail: target.email,
          reason: input.reason
        }
      });

      return { opsUserId: input.targetOpsUserId, deactivated: true as const };
    });
  }

  /**
   * Lists merchant admin accounts (User.role = ADMIN) for the ops control plane.
   * @param query - Optional active filter (maps to !isBanned) and pagination.
   */
  async listMerchantAdminUsers(query: {
    isActive?: boolean;
    page?: number;
    limit?: number;
  }): Promise<{
    items: Array<{
      id: string;
      email: string;
      name: string;
      permissions: string[];
      isActive: boolean;
      isVerified: boolean;
      phone: string | null;
      createdAt: string;
      deactivatedAt: string | null;
      deactivatedReason: string | null;
    }>;
    page: number;
    limit: number;
    total: number;
  }> {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const skip = (page - 1) * limit;
    const where: { role: 'ADMIN'; isBanned?: boolean } = { role: 'ADMIN' };
    if (query.isActive !== undefined) {
      where.isBanned = !query.isActive;
    }

    const [items, total] = await Promise.all([
      this.prisma().user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          phone: true,
          isBanned: true,
          isVerified: true,
          bannedAt: true,
          bannedReason: true,
          createdAt: true,
          adminPermissionGrants: {
            select: { permission: true }
          }
        }
      }),
      this.prisma().user.count({ where })
    ]);

    return {
      items: items.map((user) => {
        const nameParts = [user.firstName, user.lastName].filter((part): part is string => Boolean(part?.trim()));
        const name = nameParts.join(' ').trim() || user.email || 'Merchant admin';
        return {
          id: user.id,
          email: user.email ?? '',
          name,
          permissions: user.adminPermissionGrants.map((grant) => grant.permission),
          isActive: !user.isBanned,
          isVerified: user.isVerified,
          phone: user.phone,
          createdAt: user.createdAt.toISOString(),
          deactivatedAt: user.bannedAt ? user.bannedAt.toISOString() : null,
          deactivatedReason: user.bannedReason
        };
      }),
      page,
      limit,
      total
    };
  }

  /**
   * Deactivates a merchant admin (sets isBanned, revokes refresh sessions).
   * Login and token refresh fail closed while deactivated. Re-onboard via merchant admin invite (reactivates same user id; audit history retained).
   */
  async deactivateMerchantAdminUser(input: {
    targetAdminUserId: string;
    requestorOpsUserId: string;
    reason: string;
    challengeId: string;
    otpCode: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{ adminUserId: string; deactivated: true }> {
    const otp: OpsOtpActionInput = {
      opsUserId: input.requestorOpsUserId,
      challengeId: input.challengeId,
      code: input.otpCode,
      expectedAction: 'admin-user-deactivate',
      targetId: input.targetAdminUserId,
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method
    };
    return this.runOtpAuthorisedMutation(otp, async ({ tx, audit }) => {
      const target = await this.findActiveMerchantAdminOrThrow(tx, input.targetAdminUserId);

      const deactivateResult = await tx.user.updateMany({
        where: { id: input.targetAdminUserId, role: 'ADMIN', isBanned: false },
        data: {
          isBanned: true,
          bannedAt: new Date(),
          bannedReason: `[ops:deactivate] ${input.reason.trim()}`
        }
      });
      if (deactivateResult.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Merchant admin was concurrently deactivated', 409);
      }

      await tx.refreshToken.updateMany({
        where: { userId: input.targetAdminUserId, revokedAt: null },
        data: { revokedAt: new Date() }
      });

      const nameParts = [target.firstName, target.lastName].filter((part): part is string => Boolean(part?.trim()));
      const displayName = nameParts.join(' ').trim() || target.email || 'Merchant admin';

      await audit({
        opsUserId: input.requestorOpsUserId,
        actionType: 'USER_DEACTIVATED',
        actionStatus: 'EXECUTED',
        requestId: `admin-user-deactivate:${input.targetAdminUserId}:${crypto.randomUUID()}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: {
          targetType: 'merchant_admin',
          targetAdminUserId: input.targetAdminUserId,
          targetEmail: target.email,
          targetName: displayName,
          reason: input.reason
        }
      });

      return { adminUserId: input.targetAdminUserId, deactivated: true as const };
    });
  }

  private async findActiveMerchantAdminOrThrow(tx: Prisma.TransactionClient, adminUserId: string) {
    const target = await tx.user.findUnique({
      where: { id: adminUserId },
      select: { id: true, email: true, role: true, isBanned: true, firstName: true, lastName: true }
    });
    if (!target || target.role !== 'ADMIN') {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Merchant admin user not found', 404);
    }
    if (target.isBanned) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Merchant admin is already deactivated', 409);
    }
    return target;
  }

  /**
   * Replaces a merchant admin's permission grants. Ops permissions are never grantable here.
   *
   * Takes effect when the admin's access token is next issued (refresh or sign-in): permissions are
   * a snapshot inside the token. To cut access off at once, deactivate the account instead.
   */
  async updateMerchantAdminPermissions(input: {
    targetAdminUserId: string;
    requestorOpsUserId: string;
    permissions: string[];
    reason: string;
    challengeId: string;
    otpCode: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{ adminUserId: string; permissions: string[] }> {
    const permissions = normalizeMerchantGrantablePermissions(input.permissions);
    const otp: OpsOtpActionInput = {
      opsUserId: input.requestorOpsUserId,
      challengeId: input.challengeId,
      code: input.otpCode,
      expectedAction: 'admin-permissions-update',
      targetId: input.targetAdminUserId,
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method
    };
    return this.runOtpAuthorisedMutation(otp, async ({ tx, audit }) => {
      const target = await this.findActiveMerchantAdminOrThrow(tx, input.targetAdminUserId);
      const grants = await tx.adminPermissionGrant.findMany({
        where: { userId: target.id },
        select: { permission: true },
        orderBy: { permission: 'asc' }
      });
      const before = grants.map((grant) => grant.permission);

      await tx.adminPermissionGrant.deleteMany({
        where: { userId: target.id, permission: { notIn: permissions } }
      });
      await tx.adminPermissionGrant.createMany({
        data: permissions.map((permission) => ({ userId: target.id, permission })),
        skipDuplicates: true
      });

      await audit({
        opsUserId: input.requestorOpsUserId,
        actionType: 'ADMIN_PERMISSIONS_UPDATED',
        actionStatus: 'EXECUTED',
        requestId: `admin-permissions:${crypto.randomUUID()}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        previousState: { permissions: before },
        newState: { permissions },
        summary: {
          targetType: 'merchant_admin',
          targetAdminUserId: target.id,
          targetEmail: target.email,
          added: permissions.filter((permission) => !before.includes(permission)),
          removed: before.filter((permission) => !(permissions as string[]).includes(permission)),
          reason: input.reason
        }
      });

      return { adminUserId: target.id, permissions };
    });
  }

  /**
   * Returns pending OTP challenges for the requesting ops user.
   * Used to surface challenge state when the user suspects their OTP email was lost.
   * @param opsUserId - The ops user requesting visibility.
   * @returns List of pending challenges with action label and expiry.
   */
  async listPendingOtpChallenges(opsUserId: string): Promise<{
    items: Array<{
      id: string;
      action: string;
      expiresAt: string;
    }>;
  }> {
    const challenges = await this.prisma().opsOtpChallenge.findMany({
      where: {
        opsUserId,
        status: 'PENDING',
        expiresAt: { gt: new Date() }
      },
      orderBy: { createdAt: 'desc' }
    });

    return {
      items: challenges.map((c) => ({
        id: c.id,
        action: c.action,
        expiresAt: c.expiresAt.toISOString()
      }))
    };
  }

  private prisma(): OpsPrismaLike {
    return this.fastify.prisma as unknown as OpsPrismaLike;
  }

  async setLoadShedModeDirect(input: {
    request: FastifyRequest;
    requesterId: string;
    mode: LoadShedMode;
    reason: string;
    challengeId: string;
    otpCode: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{ mode: LoadShedMode; updated: true; phase: MaintenancePhase | null; pendingUntil: string | null }> {
    await this.verifyEmailOtp({
      opsUserId: input.requesterId,
      challengeId: input.challengeId,
      code: input.otpCode,
      expectedAction: 'load-shed-change',
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method
    });

    const prisma = this.fastify.prisma as unknown as MaintenanceStatePrismaLike;
    const redis = (this.fastify.redis as unknown) as MaintenanceStateRedisLike;
    const previous = await readMaintenanceState({ prisma, redis });

    // Build the next durable record. 'maintenance' is a multi-step transition
    // (pending → activation job → active); every other mode is a direct flip.
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let nextRecord: Omit<MaintenanceStateRecord, 'updatedAt'>;
    let activationJobId: string | null = null;

    if (input.mode === 'maintenance') {
      // Honour an existing 'active' state — flipping maintenance to maintenance
      // is a no-op (keeps the original pendingUntil/activatedAt).
      if (previous.mode === 'maintenance' && previous.phase === 'active') {
        nextRecord = {
          mode: 'maintenance',
          phase: 'active',
          pendingUntil: previous.pendingUntil,
          activatedAt: previous.activatedAt ?? nowIso,
          reason: input.reason,
          setByOpsUserId: input.requesterId,
          setAt: nowIso
        };
      } else {
        // Fresh maintenance request — start a pending window. The
        // cart-cleanup worker handles the `maintenance-activation` job
        // after the warning timer + queue + payment drain completes.
        const pendingUntilIso = new Date(nowMs + DEFAULT_MAINTENANCE_PENDING_WINDOW_MS).toISOString();
        nextRecord = {
          mode: 'maintenance',
          phase: 'pending',
          pendingUntil: pendingUntilIso,
          activatedAt: null,
          reason: input.reason,
          setByOpsUserId: input.requesterId,
          setAt: nowIso
        };
        activationJobId = buildMaintenanceActivationJobId(nowIso);
      }
    } else {
      // Exiting maintenance (or staying in normal/reduced/emergency). Clear
      // phase/pendingUntil/activatedAt unconditionally so a stale activation
      // job (if it ever lands after we exit) doesn't flip us back to active.
      nextRecord = {
        mode: input.mode,
        phase: null,
        pendingUntil: null,
        activatedAt: null,
        reason: input.reason,
        setByOpsUserId: input.requesterId,
        setAt: nowIso
      };
    }

    // Persist to Postgres first (source of truth), then refresh the Redis
    // fallback copy + in-process memo.
    await writeMaintenanceState({ prisma, redis, record: nextRecord, now: () => nowMs });
    invalidateLoadShedProcessCache();
    invalidateMaintenanceProcessCache();

    // The cutover job of a pending window that this change just ended must not cut
    // over the next one early. The worker also ignores a job whose window is over, so
    // a failed removal is harmless.
    if (previous.mode === 'maintenance' && previous.phase === 'pending') {
      const staleJobId = buildMaintenanceActivationJobId(previous.setAt);
      try {
        await this.fastify.queues?.cartCleanup?.remove(staleJobId);
      } catch (removeErr) {
        this.fastify.log.warn(
          { err: removeErr, jobId: staleJobId },
          '[setLoadShedModeDirect] stale maintenance-activation job could not be removed; the worker will ignore it'
        );
      }
    }

    // For maintenance transitions that need an activation job, enqueue it
    // after the durable write succeeds. The worker drains queues + payments
    // and then flips phase → 'active'. We use a delay equal to the warning
    // window so the worker only starts draining at the cutover moment.
    //
    // Why we do NOT throw if the queue is unavailable: the operator's intent
    // is already recorded in the durable `MaintenanceState` row. Failing the
    // request now would tell ops "your maintenance didn't take effect" when
    // in fact it did (the row says so). Instead we log loudly + send a tech
    // alert + let the read-side self-heal in `maintenance-state.ts` recover.
    // The new BullMQ-aware fast-promote (post-2026-05-26 fix) makes that
    // recovery effectively instant on the next read instead of waiting the
    // full `MAINTENANCE_ACTIVATION_GRACE_MS` window.
    if (input.mode === 'maintenance' && nextRecord.phase === 'pending' && activationJobId) {
      const cartCleanupQueue = this.fastify.queues?.cartCleanup;
      if (!cartCleanupQueue) {
        // LOUD-FAIL: queue plugin didn't register at boot but the process
        // kept running. Previously this branch silently no-op'd and the
        // operator only noticed when the storefront didn't cut over for
        // ~7 minutes. Now we make the failure observable immediately.
        this.fastify.log.error(
          { opsUserId: input.requesterId, activationJobId },
          '[setLoadShedModeDirect] fastify.queues.cartCleanup is undefined — maintenance-activation NOT enqueued. Read-side fast-promote will flip phase=active on the next request reaching readMaintenanceState (no 7-min wait). Investigate src/common/plugins/bullmq.plugin.ts boot path.'
        );
        void sendTechnicalFailureAlert({
          prisma: this.fastify.prisma,
          template: 'MaintenanceActivationEnqueue',
          channel: 'UNKNOWN',
          recipient: 'ops-maintenance',
          errorMessage:
            'Maintenance set successfully (durable state written) but the cart-cleanup BullMQ queue is unavailable on this backend instance. The maintenance-activation job was NOT enqueued. The read-side fast-promote path will activate the cutover on the next request, but the queue plugin should be investigated — without it, no future maintenance window will drain in-flight payments/jobs cleanly.',
          failureStage: 'QUEUE_ENQUEUE',
          domain: 'ops',
          component: 'maintenance-activation'
        });
      } else {
        try {
          await cartCleanupQueue.add(
            'maintenance-activation',
            {
              requestedBy: input.requesterId,
              reason: input.reason,
              pendingUntil: nextRecord.pendingUntil
            },
            { jobId: activationJobId, delay: DEFAULT_MAINTENANCE_PENDING_WINDOW_MS }
          );
        } catch (enqueueErr) {
          // Enqueue failure does not roll back the durable state — the read
          // path's fast-promote will recover. We still alert ops so they know
          // the activation has to be retried manually.
          this.fastify.log.error(
            { err: enqueueErr, opsUserId: input.requesterId, activationJobId },
            '[setLoadShedModeDirect] maintenance-activation enqueue failed; read-side fast-promote will recover'
          );
          void sendTechnicalFailureAlert({
            prisma: this.fastify.prisma,
            template: 'MaintenanceActivationEnqueue',
            channel: 'UNKNOWN',
            recipient: input.requesterId,
            errorMessage:
              enqueueErr instanceof Error ? enqueueErr.message : 'Unable to enqueue maintenance-activation',
            failureStage: 'QUEUE_ENQUEUE',
            domain: 'ops',
            component: 'maintenance-activation'
          });
        }
      }
    }

    const requestId = crypto.randomUUID();
    await this.appendAuditLog({
      opsUserId: input.requesterId,
      actionType: 'LOAD_SHED_CHANGE',
      actionStatus: 'EXECUTED',
      requestId,
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method,
      previousState: { mode: previous.mode, phase: previous.phase },
      newState: { mode: nextRecord.mode, phase: nextRecord.phase, pendingUntil: nextRecord.pendingUntil },
      summary: { reason: input.reason }
    });

    return {
      mode: nextRecord.mode,
      updated: true,
      phase: nextRecord.phase,
      pendingUntil: nextRecord.pendingUntil
    };
  }

  /**
   * Delivery switch for the ops console, with how many orders are still in the delivery
   * pipeline (they keep shipping whatever the switch says). Unlike checkout code, this fails
   * when the state cannot be read: an operator must not be shown a guess.
   */
  async getDeliveryMode(): Promise<{
    deliveryEnabled: boolean;
    reason: string | null;
    setAt: string | null;
    setByOpsUserId: string | null;
    openDeliveryOrders: number;
  }> {
    const [mode, openDeliveryOrders] = await Promise.all([
      readDeliveryMode(this.fastify.prisma),
      this.fastify.prisma.order.count({
        where: {
          deliveryEnabled: true,
          status: { in: ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY'] }
        }
      })
    ]);
    return {
      deliveryEnabled: mode.deliveryEnabled,
      reason: mode.reason,
      setAt: mode.setAt?.toISOString() ?? null,
      setByOpsUserId: mode.setByOpsUserId,
      openDeliveryOrders
    };
  }

  /**
   * Turns the delivery layer on or off for NEW checkouts, after OTP confirmation. Takes effect
   * without a restart; existing orders keep the mode they were placed with.
   * `updated` is false when the switch already had the requested value (still audited).
   */
  async setDeliveryMode(input: {
    requesterId: string;
    deliveryEnabled: boolean;
    reason: string;
    challengeId: string;
    otpCode: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{ deliveryEnabled: boolean; updated: boolean; setAt: string }> {
    const otp: OpsOtpActionInput = {
      opsUserId: input.requesterId,
      challengeId: input.challengeId,
      code: input.otpCode,
      expectedAction: 'delivery-mode',
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method
    };

    const result = await this.runOtpAuthorisedMutation(otp, async ({ tx, audit }) => {
      const previous = await readDeliveryMode(tx);
      const setAt = new Date();
      await writeDeliveryMode(tx, {
        deliveryEnabled: input.deliveryEnabled,
        reason: input.reason,
        setByOpsUserId: input.requesterId,
        setAt
      });

      await audit({
        opsUserId: input.requesterId,
        actionType: 'DELIVERY_MODE_CHANGE',
        actionStatus: 'EXECUTED',
        requestId: crypto.randomUUID(),
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        previousState: { deliveryEnabled: previous.deliveryEnabled },
        newState: { deliveryEnabled: input.deliveryEnabled },
        summary: { reason: input.reason }
      });

      return {
        deliveryEnabled: input.deliveryEnabled,
        updated: previous.deliveryEnabled !== input.deliveryEnabled,
        setAt: setAt.toISOString()
      };
    });
    // After the commit: this process answers with the new mode straight away.
    forgetDeliveryModeMemo(this.fastify.prisma);
    return result;
  }

  /**
   * Returns the current load-shed/maintenance snapshot for both the Ops
   * console (`GET /api/v1/ops/load-shed`) and the public storefront banner
   * (`GET /api/v1/maintenance/status`). Reads through the durable state
   * helper so it survives Redis loss.
   */
  async getLoadShedStatus(): Promise<LoadShedStatusSnapshot> {
    const prisma = this.fastify.prisma as unknown as MaintenanceStatePrismaLike;
    const redis = (this.fastify.redis as unknown) as MaintenanceStateRedisLike;
    const record = await readMaintenanceState({ prisma, redis });
    return {
      mode: record.mode,
      phase: record.phase,
      pendingUntil: record.pendingUntil,
      activatedAt: record.activatedAt,
      reason: record.reason
    };
  }

  /**
   * Saved or cleared config keys the running process has not picked up yet (needs an API/worker
   * restart). Never throws: an undecryptable row (e.g. mid key rotation) yields [].
   */
  private async resolveRestartPendingConfigKeys(): Promise<string[]> {
    try {
      const stored = await this.getStoredConfigSecrets();
      return computeRestartPendingKeys(stored, process.env, replacedDeploymentEnv());
    } catch {
      return [];
    }
  }

  /**
   * Everything the ops console landing screen needs, in one read-only call:
   * traffic mode, config health, queue backlog, people/invite counts, failed
   * privileged actions in the last 24h and the latest audit entries.
   * Not audited (it reveals no values — only key names and counts, which the
   * public readiness endpoint already exposes).
   */
  async getOpsOverview(opsUserId: string): Promise<OpsOverviewSnapshot> {
    const prisma = this.fastify.prisma;
    const now = new Date();
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const pendingInviteWhere = { status: { in: ['CREATED', 'EMAIL_SENT'] as Array<'CREATED' | 'EMAIL_SENT'> }, expiresAt: { gt: now } };
    const profile = isProductionLikeProfile() ? 'production-like' : 'development-like';
    const missingRequiredKeys = profile === 'production-like' ? findMissingStrictOpsConfigKeys(process.env) : [];

    const [
      loadShed,
      restartPendingKeys,
      queues,
      operatorsTotal,
      operatorsActive,
      merchantAdminsTotal,
      merchantAdminsActive,
      pendingOpsInvites,
      pendingAdminInvites,
      failedLast24h,
      pendingOtpChallenges,
      recent
    ] = await Promise.all([
      this.getLoadShedStatus(),
      this.resolveRestartPendingConfigKeys(),
      summarizeOpsQueues((this.fastify.queues ?? {}) as unknown as Record<string, OpsOverviewQueueLike | undefined>),
      prisma.opsUser.count({ where: { email: { not: OPS_SYSTEM_ACTOR_EMAIL } } }),
      prisma.opsUser.count({ where: { email: { not: OPS_SYSTEM_ACTOR_EMAIL }, isActive: true } }),
      prisma.user.count({ where: { role: 'ADMIN' } }),
      prisma.user.count({ where: { role: 'ADMIN', isBanned: false } }),
      prisma.opsUserInvite.count({ where: pendingInviteWhere }),
      prisma.adminUserInvite.count({ where: pendingInviteWhere }),
      prisma.opsAuditLog.count({ where: { actionStatus: 'FAILED', createdAt: { gte: since } } }),
      prisma.opsOtpChallenge.count({ where: { opsUserId, status: 'PENDING', expiresAt: { gt: now } } }),
      this.listAuditLogs({ page: 1, limit: 6 })
    ]);

    return {
      generatedAt: now.toISOString(),
      loadShed,
      config: {
        runtimeProfile: profile,
        missingRequiredKeys,
        restartPendingKeys
      },
      queues,
      people: {
        operatorsActive,
        operatorsTotal,
        merchantAdminsActive,
        merchantAdminsTotal,
        pendingOpsInvites,
        pendingAdminInvites
      },
      audit: {
        failedLast24h,
        recent: recent.items.map((item) => ({
          id: item.id,
          actionType: item.actionType,
          actionStatus: item.actionStatus,
          createdAt: item.createdAt,
          actor: item.actor
        }))
      },
      pendingOtpChallenges
    };
  }

  async listAuditLogs(query: {
    actionStatus?: OpsActionStatusValue;
    actionType?: OpsActionTypeValue;
    opsUserId?: string;
    page?: number;
    limit?: number;
  }): Promise<{
    items: Array<{
      id: string;
      requestId: string;
      actionType: OpsActionTypeValue;
      actionStatus: OpsActionStatusValue;
      requestPath: string;
      method: string;
      summary: unknown;
      createdAt: string;
      /** Operator who performed the action. Null only if the row predates the relation. */
      actor: { id: string; name: string; email: string } | null;
    }>;
    page: number;
    limit: number;
    total: number;
  }> {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const skip = (page - 1) * limit;
    const where: { actionStatus?: OpsActionStatusValue; actionType?: OpsActionTypeValue; opsUserId?: string } = {};
    if (query.actionStatus) where.actionStatus = query.actionStatus;
    if (query.actionType) where.actionType = query.actionType as OpsActionTypeValue;
    if (query.opsUserId) where.opsUserId = query.opsUserId;

    const [items, total] = await Promise.all([
      this.prisma().opsAuditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          requestId: true,
          actionType: true,
          actionStatus: true,
          requestPath: true,
          method: true,
          summary: true,
          createdAt: true,
          opsUser: { select: { id: true, name: true, email: true } }
        }
      }),
      this.prisma().opsAuditLog.count({ where })
    ]);

    return {
      items: items.map((item) => ({
        id: item.id,
        requestId: item.requestId,
        actionType: item.actionType,
        actionStatus: item.actionStatus,
        requestPath: item.requestPath,
        method: item.method,
        summary: item.summary,
        createdAt: item.createdAt.toISOString(),
        actor: item.opsUser ? { id: item.opsUser.id, name: item.opsUser.name, email: item.opsUser.email } : null
      })),
      page,
      limit,
      total
    };
  }

  /**
   * Step 1 of browser login: send a 6-digit OTP to the ops user's registered email.
   * The OTP hash is stored in Redis only (never DB). Returns same message regardless
   * of whether the email exists to prevent user enumeration.
   */
  async requestLoginOtp(input: {
    email: string;
    requestIp: string;
    turnstileToken?: string;
  }): Promise<{ message: string; expiresAt: string; devOtp?: string }> {
    await assertTurnstileToken({
      clientIp: input.requestIp,
      ...(input.turnstileToken ? { turnstileToken: input.turnstileToken } : {})
    });

    const email = input.email.trim().toLowerCase();
    const prisma = this.prisma();
    const opsUser = await prisma.opsUser.findUnique({ where: { email } });

    const ttl = getLoginOtpTtlSeconds();

    // Same reply as an unknown account, so the allowlist does not reveal which emails exist.
    const blockedByIp =
      opsUser?.isActive === true &&
      (await this.isBlockedByIpAllowlist({
        opsUserId: opsUser.id,
        ipAllowlist: opsUser.ipAllowlist,
        requestIp: input.requestIp,
        requestPath: '/api/v1/ops/auth/login/request-otp',
        method: 'POST'
      }));

    if (!opsUser || !opsUser.isActive || blockedByIp) {
      // Blind audit: record the failed attempt using system actor to preserve anti-enumeration
      // (same response regardless — attacker cannot distinguish found vs not-found)
      const systemActorId = await this.resolveAuditActorOpsUserId(undefined);
      await this.appendAuditLog({
        opsUserId: systemActorId,
        actionType: 'OTP_CHALLENGE_REQUESTED',
        actionStatus: 'FAILED',
        requestId: `ops-login-otp-notfound:${hashOpaqueToken(email)}:${Date.now()}`,
        requestIp: input.requestIp,
        requestPath: '/api/v1/ops/auth/login/request-otp',
        method: 'POST',
        summary: { reason: 'account_not_found_or_inactive' }
      });
      return {
        message: 'If a registered ops account exists for this email, an OTP has been sent.',
        expiresAt: new Date(Date.now() + ttl * 1000).toISOString()
      };
    }
    const otpKey = `ops:login-otp:${hashOpaqueToken(email)}`;
    const attemptKey = `ops:login-otp-attempts:${hashOpaqueToken(email)}`;

    if (isAuthDevBypassEnabled()) {
      const devOtp = getAuthDevOtp();
      const devOtpHash = hashOpaqueToken(devOtp);
      await this.fastify.redis.set(otpKey, `${opsUser.id}||${devOtpHash}`, 'EX', ttl);
      await this.fastify.redis.del(attemptKey);
      await this.appendAuditLog({
        opsUserId: opsUser.id,
        actionType: 'OTP_CHALLENGE_REQUESTED',
        actionStatus: 'EXECUTED',
        requestId: `ops-login-otp-dev:${opsUser.id}:${Date.now()}`,
        requestIp: input.requestIp,
        requestPath: '/api/v1/ops/auth/login/request-otp',
        method: 'POST',
        summary: { channel: 'dev-bypass', action: 'ops-login' }
      });
      return {
        message: `Development mode: use OTP ${devOtp} (no email sent).`,
        expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
        devOtp
      };
    }

    // Wrong codes are also counted per account across codes: 15 in an hour stop new ones.
    const failKey = `ops:login-otp-fails:${hashOpaqueToken(email)}`;
    if (Number((await this.fastify.redis.get(failKey)) ?? '0') >= OPS_LOGIN_OTP_MAX_FAILURES) {
      await endFullCounter(this.fastify.redis, failKey, OPS_LOGIN_OTP_FAILURE_WINDOW_SECONDS);
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many wrong codes. Try again later.', 429, {
        retryAfterSeconds: Math.max(1, await this.fastify.redis.ttl(failKey))
      });
    }

    const answer = {
      message: 'If a registered ops account exists for this email, an OTP has been sent.',
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString()
    };
    // Of several requests at the same moment, one sends. The lock ends by itself if this process dies.
    const sendingKey = `ops:login-otp-sending:${hashOpaqueToken(email)}`;
    if ((await this.fastify.redis.set(sendingKey, '1', 'EX', 10, 'NX')) !== 'OK') {
      return answer;
    }
    try {
      await this.sendLoginOtp(opsUser, email, otpKey, attemptKey, ttl, input.requestIp);
    } finally {
      await this.fastify.redis.del(sendingKey).catch(() => undefined);
    }
    return answer;
  }

  private async sendLoginOtp(
    opsUser: { id: string; email: string; name: string },
    email: string,
    otpKey: string,
    attemptKey: string,
    ttl: number,
    requestIp: string
  ): Promise<void> {
    // A code sent in the last minute stays valid instead of being replaced.
    const recentKey = `ops:login-otp-recent:${hashOpaqueToken(email)}`;
    if ((await this.fastify.redis.get(recentKey)) && (await this.fastify.redis.get(otpKey))) {
      return;
    }

    const otp = crypto.randomInt(100000, 999999).toString();
    const otpHash = hashOpaqueToken(otp);

    const jobId = `ops-login-otp-${opsUser.id}-${Date.now()}`;
    // Recorded first: if this fails, no code has been sent and the operator simply tries again.
    await this.appendAuditLog({
      opsUserId: opsUser.id,
      actionType: 'OTP_CHALLENGE_REQUESTED',
      actionStatus: 'EXECUTED',
      requestId: jobId,
      requestIp,
      requestPath: '/api/v1/ops/auth/login/request-otp',
      method: 'POST',
      summary: { channel: 'email', action: 'ops-login' }
    });

    await this.fastify.redis.set(otpKey, `${opsUser.id}||${otpHash}`, 'EX', ttl);
    await this.fastify.redis.del(attemptKey);

    try {
      await this.fastify.queues.notifications.add('send-email', {
        to: opsUser.email,
        template: 'OpsActionOtp',
        data: {
          name: opsUser.name,
          action: 'ops-login',
          code: otp,
          expiresAt: new Date(Date.now() + ttl * 1000).toISOString()
        }
      }, { jobId });
    } catch (error) {
      // This code reaches nobody. Without it the operator may ask again at once.
      await this.fastify.redis.del(otpKey).catch(() => undefined);
      await sendNotificationFailureAlert({
        prisma: this.fastify.prisma,
        template: 'OpsActionOtp',
        channel: 'EMAIL',
        recipient: opsUser.email,
        errorMessage: error instanceof Error ? error.message : 'Unable to enqueue ops login OTP email',
        failureStage: 'QUEUE_ENQUEUE',
        queueName: 'notifications',
        jobName: 'send-email',
        jobId
      });
      throw error;
    }
    await this.fastify.redis.set(recentKey, '1', 'EX', 60);
  }

  /**
   * Step 2 of browser login: verify the OTP and issue a short-lived httpOnly session token.
   * The token is stored hashed in Redis with TTL. Never touches DB or localStorage.
   * Returns the plaintext token for the route handler to set as a cookie.
   */
  async verifyLoginOtp(input: {
    email: string;
    otp: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{
    sessionToken: string;
    opsUserId: string;
    name: string;
    email: string;
    permissions: string[];
    expiresAt: string;
  }> {
    const email = input.email.trim().toLowerCase();
    const otpKey = `ops:login-otp:${hashOpaqueToken(email)}`;
    const attemptKey = `ops:login-otp-attempts:${hashOpaqueToken(email)}`;
    const failKey = `ops:login-otp-fails:${hashOpaqueToken(email)}`;

    const stored = await this.fastify.redis.get(otpKey);
    if (!stored) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired login OTP', 401, {
        kind: 'auth',
        hintKey: 'ops_login_otp_invalid'
      });
    }

    const separatorIndex = stored.indexOf('||');
    const opsUserId = separatorIndex > 0 ? stored.slice(0, separatorIndex) : undefined;
    const storedOtpHash = separatorIndex > 0 ? stored.slice(separatorIndex + 2) : undefined;
    if (!opsUserId || !storedOtpHash) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired login OTP', 401, {
        kind: 'auth',
        hintKey: 'ops_login_otp_invalid'
      });
    }

    const normalizedOtp = normalizeOpsOtpCode(input.otp);
    if (normalizedOtp.length !== 6) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'OTP must be exactly 6 digits', 400, {
        kind: 'validation',
        hintKey: 'ops_otp_invalid_format'
      });
    }
    const incomingHash = hashOpaqueToken(normalizedOtp);
    if (incomingHash !== storedOtpHash) {
      const attempts = await countInWindow(this.fastify.redis, attemptKey, getLoginOtpTtlSeconds());
      const failures = await countInWindow(this.fastify.redis, failKey, OPS_LOGIN_OTP_FAILURE_WINDOW_SECONDS);
      if (attempts >= OPS_LOGIN_OTP_MAX_ATTEMPTS || failures >= OPS_LOGIN_OTP_MAX_FAILURES) {
        await this.fastify.redis.del(otpKey, attemptKey);
      }
      // Audit the failed OTP attempt against the ops user id extracted from the stored token
      const systemActorId = await this.resolveAuditActorOpsUserId(opsUserId);
      await this.appendAuditLog({
        opsUserId: systemActorId,
        actionType: 'OTP_CHALLENGE_FAILED',
        actionStatus: 'FAILED',
        requestId: `ops-login-otp-fail:${opsUserId}:${crypto.randomUUID()}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: { reason: 'invalid_otp', remainingAttempts: Math.max(0, OPS_LOGIN_OTP_MAX_ATTEMPTS - attempts) }
      });
      const attemptsRemaining = Math.max(0, OPS_LOGIN_OTP_MAX_ATTEMPTS - attempts);
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired login OTP', 401, {
        kind: 'auth',
        hintKey: 'ops_login_otp_invalid',
        attemptsRemaining,
        retryable: attemptsRemaining > 0
      });
    }

    // Taken in one step, so two requests cannot both use the code. Also refuses a code that wrong
    // attempts, or a newer code, replaced since it was read above.
    const remainingMs = Number(
      await this.fastify.redis.eval(
        TAKE_LOGIN_OTP_SCRIPT,
        3,
        otpKey,
        attemptKey,
        failKey,
        stored,
        OPS_LOGIN_OTP_MAX_ATTEMPTS,
        OPS_LOGIN_OTP_MAX_FAILURES
      )
    );
    if (!(remainingMs > 0)) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired login OTP', 401, {
        kind: 'auth',
        hintKey: 'ops_login_otp_invalid'
      });
    }

    try {
      const session = await this.createBrowserSession(opsUserId, input);
      await this.fastify.redis.del(attemptKey, failKey).catch((error: unknown) => {
        // Expires by itself.
        this.fastify.log.warn({ err: error }, 'Could not clear the ops login attempt counter');
      });
      return session;
    } catch (error) {
      const refused = error instanceof AppError && error.statusCode < 500;
      if (!refused) {
        // Nobody was signed in (audit lock timeout, database or Redis error): the operator can send
        // the same code again until it would have expired. NX keeps a code requested meanwhile.
        try {
          await this.fastify.redis.set(otpKey, stored, 'PX', remainingMs, 'NX');
        } catch (restoreError) {
          this.fastify.log.warn({ err: restoreError, opsUserId }, 'Could not restore ops login OTP after a failed sign-in');
        }
      }
      throw error;
    }
  }

  /** Signs in an operator whose code has been accepted. */
  private async createBrowserSession(
    opsUserId: string,
    input: { requestIp: string; requestPath: string; method: string }
  ): Promise<{
    sessionToken: string;
    opsUserId: string;
    name: string;
    email: string;
    permissions: string[];
    expiresAt: string;
  }> {
    const prisma = this.prisma();
    const opsUser = await prisma.opsUser.findUnique({ where: { id: opsUserId } });
    if (!opsUser || !opsUser.isActive) {
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Ops account is inactive or not found', 401);
    }
    if (
      await this.isBlockedByIpAllowlist({
        opsUserId: opsUser.id,
        ipAllowlist: opsUser.ipAllowlist,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method
      })
    ) {
      throw opsIpNotAllowedError();
    }
    // Login must not mutate the operator's permission grant. Previously this
    // path wrote a widened set back to the row, silently upgrading a read-only
    // ops user to write on first login.
    const permissions = normalizeStoredOpsPermissions(opsUser.permissions);

    const sessionToken = `opssess_${crypto.randomBytes(32).toString('base64url')}`;
    const sessionTokenHash = hashOpaqueToken(sessionToken);
    const sessionTtl = getBrowserSessionTtlSeconds();
    const sessionKey = `${OPS_BROWSER_SESSION_REDIS_PREFIX}${sessionTokenHash}`;

    // Recorded before the session exists, so there is never a session without an entry.
    await this.runAuditedMutation(async ({ tx, audit }) => {
      await (tx as unknown as OpsPrismaLike).opsUser.updateMany({
        where: { id: opsUser.id, isActive: true },
        data: { lastLoginAt: new Date() }
      });
      await audit({
        opsUserId: opsUser.id,
        actionType: 'OPS_USER_LOGGED_IN',
        actionStatus: 'EXECUTED',
        requestId: `ops-login:${opsUser.id}:${Date.now()}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: { loginMethod: 'browser-otp', email: opsUser.email }
      });
    });

    await this.fastify.redis.set(sessionKey, JSON.stringify({
      opsUserId: opsUser.id,
      email: opsUser.email,
      name: opsUser.name,
      permissions
    }), 'EX', sessionTtl);

    return {
      sessionToken,
      opsUserId: opsUser.id,
      name: opsUser.name,
      email: opsUser.email,
      permissions,
      expiresAt: new Date(Date.now() + sessionTtl * 1000).toISOString()
    };
  }

  /** Signs an operator out everywhere. */
  private async deleteBrowserSessions(opsUserId: string): Promise<void> {
    const redis = this.fastify.redis;
    let cursor = '0';
    do {
      const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', `${OPS_BROWSER_SESSION_REDIS_PREFIX}*`, 'COUNT', 500);
      for (const key of keys) {
        if ((await redis.get(key))?.includes(opsUserId)) {
          await redis.del(key);
        }
      }
      cursor = nextCursor;
    } while (cursor !== '0');
  }

  /**
   * Resolves an ops browser session token from Redis. Returns null if not found/expired.
   * Used by opsAuthGuard to validate cookie-based sessions.
   */
  async resolveBrowserSession(sessionToken: string): Promise<{
    opsUserId: string;
    email: string;
    name: string;
    permissions: string[];
  } | null> {
    const sessionTokenHash = hashOpaqueToken(sessionToken);
    const sessionKey = `${OPS_BROWSER_SESSION_REDIS_PREFIX}${sessionTokenHash}`;
    const raw = await this.fastify.redis.get(sessionKey);
    if (!raw) return null;

    try {
      return JSON.parse(raw) as {
        opsUserId: string;
        email: string;
        name: string;
        permissions: string[];
      };
    } catch {
      return null;
    }
  }

  /**
   * Queues a process restart via BullMQ cartCleanup queue.
   * delayMinutes=0 means "restart now" (fires as soon as the job is picked up).
   * Any positive value delays the job by that many minutes.
   * The job persists in Redis — it survives the ops user logging out.
   * Nothing is shed while the restart is only scheduled (up to 24 hours): the worker
   * pauses checkout when the job fires and lifts it before the restart signal.
   * PM2 / Docker restarts the process after process.exit(0).
   */
  async scheduleRestart(input: {
    opsUserId: string;
    delayMinutes: number;
    challengeId: string;
    otpCode: string;
    requestIp: string;
    requestPath: string;
    method: string;
  }): Promise<{ jobId: string; scheduledFor: string }> {
    await this.verifyEmailOtp({
      opsUserId: input.opsUserId,
      challengeId: input.challengeId,
      code: input.otpCode,
      expectedAction: 'system-restart',
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method
    });

    const delayMs = Math.max(0, Math.floor(input.delayMinutes)) * 60_000;
    let scheduledFor = new Date(Date.now() + delayMs).toISOString();
    // One code, one restart: when Redis stored the job but its answer was lost, the operator's
    // retry carries the same code, and BullMQ ignores a job id it already has.
    // BullMQ custom job ids must not contain ":".
    const jobId = `ops-restart-${input.challengeId}`;

    // Guard against a missing cart-cleanup queue (BullMQ plugin failed to
    // register at boot but the process kept running).
    const cartCleanupQueue = this.fastify.queues?.cartCleanup;
    if (!cartCleanupQueue) {
      this.fastify.log.error(
        { opsUserId: input.opsUserId, jobId },
        '[scheduleRestart] cart-cleanup queue is not available on fastify.queues'
      );
      throw new AppError(
        ERROR_CODES.INTERNAL_ERROR,
        'Restart queue is not available. The backend is missing the cart-cleanup BullMQ queue.',
        503,
        {
          kind: 'transient',
          hintKey: 'ops_restart_queue_unavailable',
          retryable: true,
          retryAfterSeconds: 5,
          remediation: 'Restart backend container, verify BullMQ + Redis are healthy, then retry.'
        }
      );
    }

    // Audit intent BEFORE enqueue — if the queue call fails, the audit record still proves
    // the restart was requested. The cart-cleanup worker handles 'scheduled-process-restart'.
    try {
      await this.appendAuditLog({
        opsUserId: input.opsUserId,
        actionType: 'CONTAINER_RESTART',
        actionStatus: 'EXECUTED',
        // A retry records its own entry; `requestId` is unique.
        requestId: `${jobId}:requested:${crypto.randomUUID()}`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: { delayMinutes: input.delayMinutes, scheduledFor, jobId, stage: 'REQUESTED' }
      });
    } catch (auditErr) {
      this.fastify.log.error(
        { err: auditErr, opsUserId: input.opsUserId, jobId },
        '[scheduleRestart] appendAuditLog (REQUESTED) failed'
      );
      if (auditErr instanceof AppError) {
        throw auditErr;
      }
      throw new AppError(
        ERROR_CODES.INTERNAL_ERROR,
        `Unable to write restart audit record: ${auditErr instanceof Error ? auditErr.message : 'unknown error'}`,
        503,
        {
          kind: 'transient',
          hintKey: 'ops_restart_audit_failed',
          retryable: true,
          retryAfterSeconds: 2,
          remediation:
            'Check Postgres connectivity (docker compose ps postgres) and retry. Inspect backend logs for the underlying Prisma error.'
        }
      );
    }

    try {
      await cartCleanupQueue.add(
        'scheduled-process-restart',
        { requestedBy: input.opsUserId, scheduledFor },
        // One attempt: a retry would restart the platform a second time.
        { jobId, delay: delayMs, attempts: 1 }
      );
      // The time of the job that will really run, which on a retry is the first one's.
      const stored = await cartCleanupQueue.getJob(jobId);
      if (typeof stored?.data?.scheduledFor === 'string') scheduledFor = stored.data.scheduledFor;
    } catch (enqueueErr) {
      this.fastify.log.error(
        { err: enqueueErr, opsUserId: input.opsUserId, jobId },
        '[scheduleRestart] cart-cleanup queue.add(scheduled-process-restart) failed'
      );
      void sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: 'ScheduledRestartEnqueue',
        channel: 'UNKNOWN',
        recipient: input.opsUserId,
        errorMessage: enqueueErr instanceof Error ? enqueueErr.message : 'Unable to enqueue scheduled-process-restart job',
        failureStage: 'QUEUE_ENQUEUE',
        domain: 'ops',
        component: 'scheduleRestart',
        queueName: 'cart-cleanup',
        jobName: 'scheduled-process-restart',
        jobId
      });
      throw new AppError(
        ERROR_CODES.INTERNAL_ERROR,
        `Unable to schedule restart job: ${enqueueErr instanceof Error ? enqueueErr.message : 'queue service unavailable'}.`,
        503,
        {
          kind: 'transient',
          hintKey: 'ops_restart_enqueue_failed',
          retryable: true,
          retryAfterSeconds: 2,
          remediation: 'Ensure Redis and workers are healthy (docker compose ps), then retry scheduling restart from Ops → System.'
        }
      );
    }

    try {
      await this.appendAuditLog({
        opsUserId: input.opsUserId,
        actionType: 'CONTAINER_RESTART',
        actionStatus: 'EXECUTED',
        requestId: `${jobId}:enqueued`,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        summary: { delayMinutes: input.delayMinutes, scheduledFor, jobId, stage: 'ENQUEUED' }
      });
    } catch (auditErr) {
      // Job is already enqueued — do NOT roll back. The worker will still
      // execute the restart and the earlier REQUESTED audit row proves intent.
      this.fastify.log.error(
        { err: auditErr, opsUserId: input.opsUserId, jobId },
        '[scheduleRestart] appendAuditLog (ENQUEUED) failed after successful enqueue — proceeding'
      );
      void sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: 'ScheduledRestartEnqueue',
        channel: 'UNKNOWN',
        recipient: input.opsUserId,
        errorMessage: auditErr instanceof Error ? auditErr.message : 'Unable to record ENQUEUED audit row',
        failureStage: 'CORE_LOGIC',
        domain: 'ops',
        component: 'scheduleRestart',
        jobId
      });
    }

    return { jobId, scheduledFor };
  }

  /**
   * Destroys the browser session token in Redis — called by POST /ops/auth/logout.
   */
  async logoutBrowserSession(sessionToken: string, requestIp: string, requestPath: string, method: string, opsUserId: string): Promise<void> {
    const sessionTokenHash = hashOpaqueToken(sessionToken);
    const sessionKey = `${OPS_BROWSER_SESSION_REDIS_PREFIX}${sessionTokenHash}`;
    await this.fastify.redis.del(sessionKey);
    try {
      await this.appendAuditLog({
        opsUserId,
        actionType: 'OPS_USER_LOGGED_OUT',
        actionStatus: 'EXECUTED',
        requestId: `ops-logout:${opsUserId}:${Date.now()}`,
        requestIp,
        requestPath,
        method,
        summary: { loginMethod: 'browser-otp', action: 'logout' }
      });
    } catch (error) {
      // The operator IS signed out; do not tell them otherwise. The missing entry is alerted instead.
      this.fastify.log.error({ err: error, opsUserId }, 'Ops sign-out succeeded but could not be recorded in the audit log');
      void sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: 'OpsLogoutAudit',
        channel: 'UNKNOWN',
        recipient: opsUserId,
        errorMessage: error instanceof Error ? error.message : 'Unable to record ops sign-out',
        failureStage: 'CORE_LOGIC',
        domain: 'ops',
        component: 'logoutBrowserSession'
      });
    }
  }

  /**
   * Records an ops-attributable Bull Board queue mutation (pause/resume/retry/
   * promote/clean/job-delete) in the tamper-evident ops audit chain.
   *
   * Bull Board registers its own routes inside its Fastify plugin, so the
   * mutation itself cannot be wrapped per-route; the queues scope calls this
   * from an `onRequest` hook once the request has been authorised.
   *
   * @param input - Actor, request metadata and the queue-mutation summary.
   * @returns Nothing; failures are surfaced to the caller.
   */
  async recordQueueMutationAudit(input: {
    opsUserId: string;
    actionStatus: OpsActionStatusValue;
    requestId: string;
    requestIp: string;
    requestPath: string;
    method: string;
    summary?: unknown;
  }): Promise<void> {
    await this.appendAuditLog({
      opsUserId: input.opsUserId,
      actionType: 'QUEUE_MUTATION',
      actionStatus: input.actionStatus,
      requestId: input.requestId,
      requestIp: input.requestIp,
      requestPath: input.requestPath,
      method: input.method,
      summary: input.summary
    });
  }

  /**
   * Recomputes the audit hash chain over the newest entries. Read-only.
   *
   * @param query.limit - Newest entries to check (default 2000, max 10000).
   */
  async verifyAuditChain(query: { limit?: number }): Promise<
    OpsAuditChainReport & {
      totalEntries: number;
      /** True when every entry since the first one was checked. */
      complete: boolean;
      latestHash: string | null;
      checkedAt: string;
    }
  > {
    const limit = Math.min(OPS_AUDIT_VERIFY_MAX_ENTRIES, Math.max(1, Math.floor(query.limit ?? OPS_AUDIT_VERIFY_DEFAULT_ENTRIES)));
    const checkedAt = new Date();
    // Entries added while this runs are left out, so paging stays stable.
    const where = { createdAt: { lte: checkedAt } };
    const totalEntries = await this.fastify.prisma.opsAuditLog.count({ where });
    const newestFirst: OpsAuditChainRow[] = [];
    while (newestFirst.length < limit) {
      const page = await this.fastify.prisma.opsAuditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: newestFirst.length,
        take: Math.min(OPS_AUDIT_VERIFY_PAGE_SIZE, limit - newestFirst.length)
      });
      newestFirst.push(...page);
      if (page.length === 0) break;
    }
    const rows = newestFirst.reverse();
    const complete = rows.length >= totalEntries;
    const report = await verifyOpsAuditChain(rows, { startsAtGenesis: complete });
    if (!report.valid) {
      this.fastify.log.error(
        { issueCount: report.issueCount, issues: report.issues.slice(0, 10) },
        'Ops audit chain verification found problems'
      );
    }
    return {
      ...report,
      totalEntries,
      complete,
      latestHash: rows.at(-1)?.chainHash ?? null,
      checkedAt: checkedAt.toISOString()
    };
  }

  private async appendAuditLog(input: OpsAuditEntryInput): Promise<void> {
    await this.withOpsAuditChainLock(() => this.insertAuditEntry(this.prisma(), input));
  }

  /** Appends to the chain. The caller must hold the audit chain lock. */
  private async insertAuditEntry(prisma: OpsPrismaLike, input: OpsAuditEntryInput): Promise<void> {
    const previous = await prisma.opsAuditLog.findFirst({
      orderBy: { createdAt: 'desc' },
      select: { chainHash: true, createdAt: true }
    });
    const previousChainHash = previous?.chainHash ?? OPS_AUDIT_GENESIS;
    // Strictly later than the previous entry, so "the last entry" is never ambiguous.
    const createdAt = new Date(Math.max(Date.now(), (previous?.createdAt?.getTime() ?? 0) + 1));
    const chainHash = hashOpsAuditEntryV2(previousChainHash, { ...input, createdAt });

    await prisma.opsAuditLog.create({
      data: {
        opsUserId: input.opsUserId,
        actionType: input.actionType,
        actionStatus: input.actionStatus,
        requestId: input.requestId,
        requestIp: input.requestIp,
        requestPath: input.requestPath,
        method: input.method,
        ...(input.previousState !== undefined ? { previousState: input.previousState } : {}),
        ...(input.newState !== undefined ? { newState: input.newState } : {}),
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        chainHash,
        previousChainHash,
        hashVersion: OPS_AUDIT_HASH_VERSION,
        createdAt
      }
    });
  }
}
