import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { FastifyInstance } from 'fastify';
import { Role } from '@prisma/client';
import { isMatchedOtpUsable, normalizeOtpCode } from '@common/auth/otp-code.js';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { normalizeMerchantGrantablePermissions } from '@common/auth/admin-permissions';
import { normalisePhone, phoneSpellings } from '@common/rate-limit/phone-number';
import { countInWindow } from '@common/redis/window-counter';
import { validateSetupBaseUrl } from '@common/security/setup-base-url';
import { sendNotificationFailureAlert } from '@modules/notifications/notification-failure-alert';
import { OpsService } from '@modules/ops/ops.service';

const ADMIN_INVITE_TTL_MS = 10 * 60 * 1000;
const ADMIN_SETUP_OTP_TTL_SECONDS = 5 * 60;
const ADMIN_SETUP_OTP_MAX_ATTEMPTS = 3;
/** Invites cleaned per call, so the audited transaction stays short. */
const ADMIN_INVITE_CLEANUP_BATCH = 100;

function hashOpaqueToken(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function splitInviteName(inviteName: string): { firstName: string; lastName: string } {
  const parts = inviteName.trim().split(/\s+/).filter(Boolean);
  const firstName = parts[0] ?? 'Merchant';
  const lastName = parts.length > 1 ? parts.slice(1).join(' ') : 'Admin';
  return { firstName, lastName };
}

type MerchantAdminEmailLookup = {
  id: string;
  role: Role;
  isBanned: boolean;
};

function isDeactivatedMerchantAdmin(user: MerchantAdminEmailLookup): boolean {
  return user.role === Role.ADMIN && user.isBanned;
}

/** The operator and request recorded in the ops audit log. */
export interface AdminInviteActor {
  opsUserId: string;
  requestIp: string;
  requestPath: string;
  method: string;
}

export class AdminInvitesService {
  private readonly opsService: OpsService;

  constructor(private readonly fastify: FastifyInstance) {
    this.opsService = new OpsService(fastify);
  }

  private setupPayloadKey(inviteTokenHash: string): string {
    return `admin-invite:setup:payload:${inviteTokenHash}`;
  }

  private setupOtpKey(inviteTokenHash: string): string {
    return `admin-invite:setup:otp:${inviteTokenHash}`;
  }

  private setupAttemptKey(inviteTokenHash: string): string {
    return `admin-invite:setup:attempts:${inviteTokenHash}`;
  }

  private async resolveActiveInviteOrThrow(inviteToken: string) {
    const inviteTokenHash = hashOpaqueToken(inviteToken.trim());
    const invite = await this.fastify.prisma.adminUserInvite.findUnique({ where: { inviteTokenHash } });
    if (!invite) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Admin invite is invalid or already consumed', 404);
    }
    if (!['CREATED', 'EMAIL_SENT'].includes(invite.status)) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Admin invite is no longer active', 409);
    }
    if (invite.expiresAt.getTime() < Date.now()) {
      // Atomic CAS: only mark expired if still active (prevents races).
      // updateMany preserves audit trail; hard-delete would erase history.
      await this.fastify.prisma.adminUserInvite.updateMany({
        where: { id: invite.id, status: { in: ['CREATED', 'EMAIL_SENT'] } },
        data: { status: 'EXPIRED_CLEANED' }
      });
      throw new AppError(ERROR_CODES.TOKEN_EXPIRED, 'Admin invite has expired', 401);
    }
    return { invite, inviteTokenHash };
  }

  private async assertMerchantAdminInviteEmailAllowed(inviteEmail: string): Promise<void> {
    const existingUser = await this.fastify.prisma.user.findUnique({
      where: { email: inviteEmail },
      select: { id: true, role: true, isBanned: true }
    });
    if (!existingUser) {
      return;
    }
    if (isDeactivatedMerchantAdmin(existingUser)) {
      return;
    }
    if (existingUser.role === Role.ADMIN) {
      throw new AppError(ERROR_CODES.CONFLICT, 'An active merchant admin already uses this email', 409);
    }
    throw new AppError(ERROR_CODES.CONFLICT, 'Email is already in use by a customer account', 409);
  }

  private async assertInvitePhoneAvailable(phone: string | null, reactivateUserId?: string): Promise<void> {
    if (!phone) {
      return;
    }
    const existingPhone = await this.fastify.prisma.user.findFirst({
      where: { phone: { in: phoneSpellings(phone) } },
      select: { id: true }
    });
    if (!existingPhone) {
      return;
    }
    if (existingPhone.id === reactivateUserId) {
      return;
    }
    throw new AppError(ERROR_CODES.CONFLICT, 'User already exists for invite phone number', 409);
  }

  async createAdminInvite(input: {
    actor: AdminInviteActor;
    inviteEmail: string;
    inviteName: string;
    permissions: string[];
    setupBaseUrl: string;
  }): Promise<{ inviteId: string; expiresAt: string; setupUrl: string; permissions: string[] }> {
    const inviteEmail = input.inviteEmail.trim().toLowerCase();
    const inviteName = input.inviteName.trim();
    if (!inviteEmail || !inviteEmail.includes('@')) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Valid invite email is required', 400);
    }
    if (!inviteName) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invite name is required', 400);
    }
    validateSetupBaseUrl(input.setupBaseUrl.trim());
    await this.assertMerchantAdminInviteEmailAllowed(inviteEmail);
    const existingOpsUser = await this.fastify.prisma.opsUser.findUnique({ where: { email: inviteEmail } });
    if (existingOpsUser) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Email is already in use by an ops account', 409);
    }
    const existingActiveInvite = await this.fastify.prisma.adminUserInvite.findFirst({
      where: { inviteEmail, status: { in: ['CREATED', 'EMAIL_SENT'] }, expiresAt: { gt: new Date() } }
    });
    if (existingActiveInvite) {
      throw new AppError(ERROR_CODES.CONFLICT, 'An active admin invite already exists for this email', 409);
    }

    const permissions = normalizeMerchantGrantablePermissions(input.permissions);
    const token = crypto.randomBytes(32).toString('base64url');
    const inviteTokenHash = hashOpaqueToken(token);
    const expiresAt = new Date(Date.now() + ADMIN_INVITE_TTL_MS);

    const invite = await this.opsService.runAuditedMutation(async ({ tx, audit }) => {
      const created = await tx.adminUserInvite.create({
        data: {
          inviteEmail,
          inviteName,
          inviteTokenHash,
          setupBaseUrl: input.setupBaseUrl,
          status: 'CREATED',
          permissions,
          expiresAt,
          createdByOpsUserId: input.actor.opsUserId
        }
      });
      await audit({
        ...input.actor,
        actionType: 'INVITE_CREATED',
        actionStatus: 'EXECUTED',
        requestId: `admin-invite-create:${created.id}`,
        summary: {
          targetType: 'merchant_admin',
          inviteId: created.id,
          inviteEmail,
          permissions,
          expiresAt: expiresAt.toISOString()
        }
      });
      return created;
    });

    const setupUrl = `${input.setupBaseUrl.replace(/\/$/, '')}/admin/setup?token=${encodeURIComponent(token)}`;

    const inviteJobId = `admin-invite-${invite.id}-${Date.now()}`;
    try {
      await this.fastify.queues.notifications.add('send-email', {
        to: inviteEmail,
        template: 'AdminInviteSetup',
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
        template: 'AdminInviteSetup',
        channel: 'EMAIL',
        recipient: inviteEmail,
        errorMessage: error instanceof Error ? error.message : 'Unable to enqueue admin invite email',
        failureStage: 'QUEUE_ENQUEUE',
        queueName: 'notifications',
        jobName: 'send-email',
        jobId: inviteJobId
      });
      // The caller is told this failed, so the unsent invite must not block the next attempt.
      try {
        await this.opsService.runAuditedMutation(async ({ tx, audit }) => {
          const cancelled = await tx.adminUserInvite.updateMany({
            where: { id: invite.id, status: 'CREATED' },
            data: { status: 'CANCELLED' }
          });
          if (cancelled.count === 0) return;
          await audit({
            ...input.actor,
            actionType: 'INVITE_REVOKED',
            actionStatus: 'EXECUTED',
            requestId: `admin-invite-unsent:${invite.id}`,
            summary: { targetType: 'merchant_admin', inviteId: invite.id, inviteEmail, reason: 'email_enqueue_failed' }
          });
        });
      } catch (cancelError) {
        this.fastify.log.error({ err: cancelError, inviteId: invite.id }, 'Could not cancel an admin invite whose email was not sent');
      }
      throw error;
    }

    const sentResult = await this.fastify.prisma.adminUserInvite.updateMany({
      where: { id: invite.id, status: 'CREATED' },
      data: { status: 'EMAIL_SENT' }
    });
    if (sentResult.count === 0) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Admin invite state changed concurrently before email sent marker', 409);
    }

    return {
      inviteId: invite.id,
      expiresAt: expiresAt.toISOString(),
      setupUrl,
      permissions
    };
  }

  async listAdminInvites(input?: {
    status?: 'CREATED' | 'EMAIL_SENT' | 'CONSUMED' | 'CANCELLED' | 'EXPIRED_CLEANED';
    page?: number;
    limit?: number;
  }): Promise<{
    items: Array<{
      id: string;
      inviteEmail: string;
      inviteName: string;
      status: string;
      permissions: string[];
      expiresAt: string;
      createdAt: string;
      createdByOpsUserId: string | null;
      consumedAt: string | null;
    }>;
    page: number;
    limit: number;
    total: number;
  }> {
    const page = Math.max(1, input?.page ?? 1);
    const limit = Math.min(100, Math.max(1, input?.limit ?? 20));
    const skip = (page - 1) * limit;
    const where = input?.status ? { status: input.status } : {};

    const [items, total] = await Promise.all([
      this.fastify.prisma.adminUserInvite.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          inviteEmail: true,
          inviteName: true,
          status: true,
          permissions: true,
          expiresAt: true,
          createdAt: true,
          createdByOpsUserId: true,
          consumedAt: true
        }
      }),
      this.fastify.prisma.adminUserInvite.count({ where })
    ]);

    return {
      items: items.map((item) => ({
        id: item.id,
        inviteEmail: item.inviteEmail,
        inviteName: item.inviteName,
        status: item.status,
        permissions: item.permissions,
        expiresAt: item.expiresAt.toISOString(),
        createdAt: item.createdAt.toISOString(),
        createdByOpsUserId: item.createdByOpsUserId,
        consumedAt: item.consumedAt ? item.consumedAt.toISOString() : null
      })),
      page,
      limit,
      total
    };
  }

  /** Uses up the operator's `invite-revoke` code. `revoked` is false when the invite was no longer active. */
  async revokeAdminInvite(input: {
    inviteId: string;
    actor: AdminInviteActor;
    challengeId: string;
    otpCode: string;
  }): Promise<{ inviteId: string; revoked: boolean }> {
    const { actor, inviteId } = input;
    return this.opsService.runOtpAuthorisedMutation(
      { ...actor, challengeId: input.challengeId, code: input.otpCode, expectedAction: 'invite-revoke', targetId: inviteId },
      async ({ tx, audit }) => {
        const invite = await tx.adminUserInvite.findUnique({
          where: { id: inviteId },
          select: { id: true, inviteEmail: true }
        });
        if (!invite) {
          throw new AppError(ERROR_CODES.NOT_FOUND, 'Admin invite not found', 404);
        }

        const result = await tx.adminUserInvite.updateMany({
          where: { id: inviteId, status: { in: ['CREATED', 'EMAIL_SENT'] } },
          data: { status: 'CANCELLED' }
        });
        if (result.count > 0) {
          await audit({
            ...actor,
            actionType: 'INVITE_REVOKED',
            actionStatus: 'EXECUTED',
            requestId: `admin-invite-revoke:${inviteId}`,
            summary: { targetType: 'merchant_admin', inviteId, inviteEmail: invite.inviteEmail }
          });
        }
        return { inviteId, revoked: result.count > 0 };
      }
    );
  }

  async consumeAdminInvite(input: {
    inviteToken: string;
    otp: string;
  }): Promise<{ adminUserId: string; email: string; name: string; permissions: string[] }> {
    const { invite, inviteTokenHash } = await this.resolveActiveInviteOrThrow(input.inviteToken);

    const payloadKey = this.setupPayloadKey(inviteTokenHash);
    const otpKey = this.setupOtpKey(inviteTokenHash);
    const attemptKey = this.setupAttemptKey(inviteTokenHash);

    const payloadRaw = await this.fastify.redis.get(payloadKey);
    if (!payloadRaw) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Setup OTP verification is required before account creation', 400);
    }
    const setupPayload = JSON.parse(payloadRaw) as { name: string; phone: string | null; passwordHash: string };

    const storedOtpHash = await this.fastify.redis.get(otpKey);
    if (!storedOtpHash) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401);
    }

    const normalizedOtp = normalizeOtpCode(input.otp);
    if (normalizedOtp.length !== 6) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'OTP must be exactly 6 digits', 400, {
        kind: 'validation',
        hintKey: 'otp_invalid_format'
      });
    }
    const incomingOtpHash = hashOpaqueToken(normalizedOtp);
    if (incomingOtpHash !== storedOtpHash) {
      const attempts = await countInWindow(this.fastify.redis, attemptKey, ADMIN_SETUP_OTP_TTL_SECONDS);
      if (attempts >= ADMIN_SETUP_OTP_MAX_ATTEMPTS) {
        await this.fastify.redis.del(otpKey, payloadKey, attemptKey);
      }
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401, {
        kind: 'auth',
        hintKey: 'otp_invalid'
      });
    }
    const limits = [{ key: attemptKey, max: ADMIN_SETUP_OTP_MAX_ATTEMPTS }];
    if (!(await isMatchedOtpUsable(this.fastify.redis, otpKey, storedOtpHash, limits))) {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid or expired OTP', 401, {
        kind: 'auth',
        hintKey: 'otp_invalid'
      });
    }

    const existingUser = await this.fastify.prisma.user.findUnique({
      where: { email: invite.inviteEmail },
      select: { id: true, role: true, isBanned: true }
    });
    let reactivateUserId: string | undefined;
    if (existingUser) {
      if (!isDeactivatedMerchantAdmin(existingUser)) {
        if (existingUser.role === Role.ADMIN) {
          throw new AppError(ERROR_CODES.CONFLICT, 'An active merchant admin already uses this email', 409);
        }
        throw new AppError(ERROR_CODES.CONFLICT, 'Email is already in use by a customer account', 409);
      }
      reactivateUserId = existingUser.id;
    }
    const existingOpsUser = await this.fastify.prisma.opsUser.findUnique({ where: { email: invite.inviteEmail } });
    if (existingOpsUser) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Email is already in use by an ops account', 409);
    }

    await this.assertInvitePhoneAvailable(setupPayload.phone, reactivateUserId);

    const displayName = setupPayload.name?.trim() || invite.inviteName;
    const { firstName, lastName } = splitInviteName(displayName);
    const permissions = normalizeMerchantGrantablePermissions(invite.permissions);

    const user = await this.fastify.prisma.$transaction(async (tx) => {
      // First, so a second accept at the same moment gets the 409; undone if the account cannot be created.
      const consumeResult = await tx.adminUserInvite.updateMany({
        where: { id: invite.id, status: { in: ['CREATED', 'EMAIL_SENT'] } },
        data: {
          status: 'CONSUMED',
          consumedAt: new Date()
        }
      });
      if (consumeResult.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Admin invite is no longer active or was already consumed', 409);
      }

      const admin = reactivateUserId
        ? await tx.user.update({
            where: { id: reactivateUserId },
            data: {
              phone: setupPayload.phone ?? null,
              passwordHash: setupPayload.passwordHash,
              firstName,
              lastName,
              role: Role.ADMIN,
              isVerified: true,
              isBanned: false,
              bannedAt: null,
              bannedReason: null
            }
          })
        : await tx.user.create({
            data: {
              email: invite.inviteEmail,
              phone: setupPayload.phone ?? null,
              passwordHash: setupPayload.passwordHash,
              firstName,
              lastName,
              role: Role.ADMIN,
              isVerified: true
            }
          });

      if (reactivateUserId) {
        await tx.adminPermissionGrant.deleteMany({ where: { userId: reactivateUserId } });
      }

      await tx.adminPermissionGrant.createMany({
        data: permissions.map((permission) => ({
          userId: admin.id,
          permission
        })),
        skipDuplicates: true
      });

      return admin;
    });

    await this.fastify.redis.del(otpKey, payloadKey, attemptKey);

    if (reactivateUserId) {
      this.fastify.log.info(
        {
          event: 'MERCHANT_ADMIN_REACTIVATED_VIA_INVITE',
          adminUserId: reactivateUserId,
          inviteId: invite.id,
          email: invite.inviteEmail
        },
        'Deactivated merchant admin reactivated via invite setup'
      );
    }

    return {
      adminUserId: user.id,
      email: user.email ?? invite.inviteEmail,
      name: `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || invite.inviteName,
      permissions
    };
  }

  async sendSetupOtp(input: {
    inviteToken: string;
    name: string;
    password: string;
    phone?: string;
  }): Promise<{ message: string; expiresAt: string }> {
    const { invite, inviteTokenHash } = await this.resolveActiveInviteOrThrow(input.inviteToken);
    if (input.password.length < 8) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Password must be at least 8 characters', 400);
    }
    const setupName = input.name.trim();
    if (!setupName) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Name is required', 400);
    }
    const setupPhone = input.phone?.trim() ? normalisePhone(input.phone) : null;

    await this.assertMerchantAdminInviteEmailAllowed(invite.inviteEmail);
    const reactivateUser = await this.fastify.prisma.user.findUnique({
      where: { email: invite.inviteEmail },
      select: { id: true, role: true, isBanned: true }
    });
    const reactivateUserId =
      reactivateUser && isDeactivatedMerchantAdmin(reactivateUser) ? reactivateUser.id : undefined;

    const existingOpsUser = await this.fastify.prisma.opsUser.findUnique({ where: { email: invite.inviteEmail } });
    if (existingOpsUser) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Email is already in use by an ops account', 409);
    }

    await this.assertInvitePhoneAvailable(setupPhone, reactivateUserId);

    const otp = crypto.randomInt(100000, 999999).toString();
    const otpHash = hashOpaqueToken(otp);
    const passwordHash = await bcrypt.hash(input.password, 10);

    const ttlSeconds = Math.max(1, Math.floor((invite.expiresAt.getTime() - Date.now()) / 1000));
    const payloadKey = this.setupPayloadKey(inviteTokenHash);
    const otpKey = this.setupOtpKey(inviteTokenHash);
    const attemptKey = this.setupAttemptKey(inviteTokenHash);

    await this.fastify.redis.set(payloadKey, JSON.stringify({ name: setupName, phone: setupPhone, passwordHash }), 'EX', ttlSeconds);
    const codeTtlSeconds = Math.min(ADMIN_SETUP_OTP_TTL_SECONDS, ttlSeconds);
    await this.fastify.redis.set(otpKey, otpHash, 'EX', codeTtlSeconds);
    await this.fastify.redis.del(attemptKey);

    // The setup OTP is the second factor that binds invite consumption to control of the
    // INVITED MAILBOX. It therefore goes to invite.inviteEmail only — never to the
    // body-supplied phone, which the holder of a leaked/forwarded invite link controls
    // (sending it there would let them consume the invite without the inbox). Mirrors the
    // ops invite setup flow (ops.service.ts sendInviteSetupOtp). The phone is stored as
    // profile data only; it is not proof of identity.
    const codeExpiresAt = new Date(Date.now() + codeTtlSeconds * 1000).toISOString();
    const otpJobId = `admin-setup-otp-${invite.id}-${Date.now()}-email`;
    try {
      await this.fastify.queues.notifications.add(
        'send-email',
        { to: invite.inviteEmail, template: 'OtpVerification', data: { otp }, expiresAt: codeExpiresAt },
        { jobId: otpJobId }
      );
    } catch (error) {
      await sendNotificationFailureAlert({
        prisma: this.fastify.prisma,
        template: 'OtpVerification',
        channel: 'EMAIL',
        recipient: invite.inviteEmail,
        errorMessage: error instanceof Error ? error.message : 'Unable to enqueue admin setup OTP',
        failureStage: 'QUEUE_ENQUEUE',
        queueName: 'notifications',
        jobName: 'send-email',
        jobId: otpJobId
      });
      throw error;
    }

    return {
      message: 'OTP sent successfully',
      expiresAt: codeExpiresAt
    };
  }

  /** Marks expired invites as cleaned, up to 100 per call. */
  async cleanupExpiredAdminInvites(input: { actor: AdminInviteActor }): Promise<{ cleaned: number }> {
    return this.opsService.runAuditedMutation(async ({ tx, audit }) => {
      const expired = await tx.adminUserInvite.findMany({
        where: { status: { in: ['CREATED', 'EMAIL_SENT'] }, expiresAt: { lt: new Date() } },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: ADMIN_INVITE_CLEANUP_BATCH
      });
      const inviteIds = expired.map((invite) => invite.id);
      if (inviteIds.length === 0) return { cleaned: 0 };

      const result = await tx.adminUserInvite.updateMany({
        where: { id: { in: inviteIds }, status: { in: ['CREATED', 'EMAIL_SENT'] } },
        data: { status: 'EXPIRED_CLEANED' }
      });
      await audit({
        ...input.actor,
        actionType: 'INVITE_EXPIRED_CLEANED',
        actionStatus: 'EXECUTED',
        requestId: `admin-invite-cleanup:${crypto.randomUUID()}`,
        summary: { targetType: 'merchant_admin', cleaned: result.count, inviteIds }
      });
      return { cleaned: result.count };
    });
  }
}
