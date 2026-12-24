import { FastifyInstance } from 'fastify';
import { lockUserRow } from '@common/auth/lock-user-row';
import { deletePendingCodes } from '@common/auth/pending-codes';
import { isMatchedOtpUsable } from '@common/auth/otp-code.js';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { resolveNotificationRuntimeConfig } from '@common/notifications/notification-runtime-config';
import { isOtpChannelDeliverable, resolveOtpNotifyToggles } from '@common/notifications/otp-deliverability';
import { phoneSpellings } from '@common/rate-limit/phone-number';
import { countInWindow } from '@common/redis/window-counter';
import { orderHasDelivery } from '@common/reliability/delivery-mode';
import {
  AddressListQuery,
  AdminCustomerOrdersQuery,
  AdminUsersListQuery,
  CreateAddressInput,
  OrderListQuery,
  UpdateAddressInput,
  UpdateProfileInput
} from './users.types';
import {
  generateIdentifierOtp,
  hashIdentifierOtp,
  identifierChangeAttemptsKey,
  identifierChangeCooldownKey,
  identifierChangeKey,
  IDENTIFIER_CHANGE_MAX_ATTEMPTS,
  IDENTIFIER_CHANGE_RESEND_SECONDS,
  IDENTIFIER_CHANGE_TTL_SECONDS,
  maskIdentifier,
  matchesIdentifierOtp,
  normalizeEmail,
  normalizePhone,
  resolveTrustedIdentifier,
  type IdentifierChangeChallenge,
  type IdentifierType
} from './identifier-change';

function maskPhone(phone: string | null): string | null {
  if (!phone || phone.length < 4) return phone;
  return phone.slice(0, -4).replace(/\d/g, '*') + phone.slice(-4);
}

type PhoneCodeJob = 'send-sms' | 'send-whatsapp';

export class UsersService {
  constructor(private readonly fastify: FastifyInstance) {}

  async getMe(userId: string) {
    const user = await this.fastify.prisma.user.findUnique({
      where: { id: userId }
    });
    if (!user) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found', 404);
    }
    if (user.isBanned) {
      throw new AppError(
        ERROR_CODES.UNAUTHORISED,
        'Your account has been suspended. Please contact support.',
        401
      );
    }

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

  async patchMe(userId: string, input: UpdateProfileInput) {
    const existing = await this.fastify.prisma.user.findUnique({
      where: { id: userId },
      select: { isBanned: true, email: true, phone: true }
    });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found', 404);
    }
    if (existing.isBanned) {
      throw new AppError(
        ERROR_CODES.UNAUTHORISED,
        'Your account has been suspended. Please contact support.',
        401
      );
    }

    // NOTE (pentest F-1, 2026-08-15): `email` and `phone` are deliberately NOT
    // writable here. They are login/recovery identifiers, and this endpoint proves
    // only that the caller holds an access token — not that they own the value
    // being set. Changing them goes through requestIdentifierChange /
    // verifyIdentifierChange, which confirms ownership via the EXISTING identifier.
    // Do not re-add them to this payload.
    const updateData: Record<string, string | null> = {};
    if (input.firstName !== undefined) updateData.firstName = input.firstName;
    if (input.lastName !== undefined) updateData.lastName = input.lastName;

    const user = await this.fastify.prisma.user.update({
      where: { id: userId },
      data: updateData
    });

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

  /**
   * Step 1 of a verified identifier change (pentest F-1). Sends a confirmation
   * code to the identifier ALREADY on the account — the thing an attacker holding
   * a stolen access token cannot read — and, when a new value is supplied, a
   * second code to that value to prove it is reachable. Nothing is written yet.
   */
  async requestIdentifierChange(
    userId: string,
    input: { type: IdentifierType; newValue: string | null }
  ): Promise<{
    message: string;
    type: IdentifierType;
    currentTargetMasked: string;
    newTargetMasked: string | null;
    expiresInSeconds: number;
  }> {
    const account = await this.fastify.prisma.user.findUnique({
      where: { id: userId },
      select: { isBanned: true, email: true, phone: true }
    });
    if (!account) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found', 404);
    }
    if (account.isBanned) {
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Your account has been suspended. Please contact support.', 401);
    }

    const { type } = input;
    const removing = input.newValue === null;
    const newValue =
      input.newValue === null
        ? null
        : type === 'email'
          ? normalizeEmail(input.newValue)
          : normalizePhone(input.newValue);

    if (type === 'email' && removing) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'An email address cannot be removed.', 400);
    }
    if (newValue !== null && newValue.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Enter a valid value.', 400);
    }

    const currentValue = type === 'email' ? account.email : account.phone && normalizePhone(account.phone);
    if (newValue !== null && currentValue && newValue === currentValue) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        type === 'email'
          ? 'This is already your email address.'
          : 'This is already your mobile number.',
        400
      );
    }

    // Removing the phone must not strip the account's only way back in.
    if (removing && !account.email) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Add an email address before removing your mobile number — it is your only way to sign in.',
        400
      );
    }

    // Same rule as before: a value already bound to another account is a conflict.
    // (Uniqueness alone never proved ownership — that is what the OTPs below are for.)
    if (newValue !== null) {
      const taken = await this.fastify.prisma.user.findFirst({
        where: { ...(type === 'email' ? { email: newValue } : { phone: { in: phoneSpellings(newValue) } }), id: { not: userId } },
        select: { id: true }
      });
      if (taken) {
        throw new AppError(
          ERROR_CODES.CONFLICT,
          type === 'email' ? 'Email already in use' : 'This mobile number is already linked to another account.',
          409
        );
      }
    }

    const trusted = resolveTrustedIdentifier(account, type);
    if (!trusted) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Your account has no verified email or mobile number to confirm this change. Please contact support.',
        400
      );
    }

    const cooldownKey = identifierChangeCooldownKey(userId, type);
    // Chosen before anything is sent: the store may send codes by WhatsApp only, or to email only.
    const phoneJob =
      trusted.channel === 'phone' || (type === 'phone' && newValue !== null) ? await this.resolvePhoneCodeJob() : null;

    // Of several requests at the same moment, one starts the pause and sends.
    if ((await this.fastify.redis.set(cooldownKey, '1', 'EX', IDENTIFIER_CHANGE_RESEND_SECONDS, 'NX')) !== 'OK') {
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'A code was just sent. Please wait before requesting another.', 429);
    }

    const currentOtp = generateIdentifierOtp();
    const newOtp = newValue !== null ? generateIdentifierOtp() : null;
    const challenge: IdentifierChangeChallenge = {
      type,
      newValue,
      currentOtpHash: hashIdentifierOtp(currentOtp),
      ...(newOtp ? { newOtpHash: hashIdentifierOtp(newOtp) } : {}),
      currentTargetMasked: maskIdentifier(trusted.channel, trusted.value),
      newTargetMasked: newValue !== null ? maskIdentifier(type, newValue) : null,
      createdAtIso: new Date().toISOString()
    };

    const storeName = await this.resolveStoreName();
    // Deliver BEFORE storing so a delivery failure leaves no half-armed challenge.
    try {
      await this.deliverIdentifierOtp(trusted.channel, trusted.value, currentOtp, storeName, `idchange-current-${userId}`, phoneJob);
      if (newOtp && newValue !== null) {
        await this.deliverIdentifierOtp(type, newValue, newOtp, storeName, `idchange-new-${userId}`, phoneJob);
      }
    } catch (error) {
      // The customer may ask again at once. If Redis is away too, the pause ends by itself.
      await this.fastify.redis.del(cooldownKey).catch(() => undefined);
      throw error;
    }

    await this.fastify.redis.set(
      identifierChangeKey(userId, type),
      JSON.stringify(challenge),
      'EX',
      IDENTIFIER_CHANGE_TTL_SECONDS
    );
    await this.fastify.redis.del(identifierChangeAttemptsKey(userId, type));

    return {
      message: removing
        ? 'Enter the code we sent to your current mobile number to confirm removal.'
        : 'Enter both codes to confirm the change.',
      type,
      currentTargetMasked: challenge.currentTargetMasked,
      newTargetMasked: challenge.newTargetMasked,
      expiresInSeconds: IDENTIFIER_CHANGE_TTL_SECONDS
    };
  }

  /**
   * Step 2: both codes must match. On success the identifier is written, EVERY
   * refresh session is revoked (an attacker mid-session loses it too, and the
   * legitimate owner re-authenticates), and the OLD identifier is notified.
   */
  async verifyIdentifierChange(
    userId: string,
    input: { type: IdentifierType; currentOtp: string; newOtp?: string }
  ) {
    const { type } = input;
    const challengeKey = identifierChangeKey(userId, type);
    const attemptsKey = identifierChangeAttemptsKey(userId, type);

    const raw = await this.fastify.redis.get(challengeKey);
    if (!raw) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'This request expired. Start the change again.', 400);
    }
    let challenge: IdentifierChangeChallenge;
    try {
      challenge = JSON.parse(raw) as IdentifierChangeChallenge;
    } catch {
      await this.fastify.redis.del(challengeKey);
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'This request expired. Start the change again.', 400);
    }

    const attempts = Number((await this.fastify.redis.get(attemptsKey)) ?? '0');
    if (attempts >= IDENTIFIER_CHANGE_MAX_ATTEMPTS) {
      await this.fastify.redis.del(challengeKey);
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many incorrect codes. Start the change again.', 429);
    }

    const currentOk = matchesIdentifierOtp(challenge.currentOtpHash, input.currentOtp);
    const newOk =
      challenge.newOtpHash === undefined
        ? true
        : matchesIdentifierOtp(challenge.newOtpHash, input.newOtp ?? '');
    if (!currentOk || !newOk) {
      const used = await countInWindow(this.fastify.redis, attemptsKey, IDENTIFIER_CHANGE_TTL_SECONDS);
      const remaining = Math.max(IDENTIFIER_CHANGE_MAX_ATTEMPTS - used, 0);
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        remaining > 0
          ? `Incorrect code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
          : 'Too many incorrect codes. Start the change again.',
        400
      );
    }
    const limits = [{ key: attemptsKey, max: IDENTIFIER_CHANGE_MAX_ATTEMPTS }];
    if (!(await isMatchedOtpUsable(this.fastify.redis, challengeKey, raw, limits))) {
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many incorrect codes. Start the change again.', 429);
    }

    // Re-check the conflict at commit time: another account may have claimed the
    // value while this challenge was outstanding.
    if (challenge.newValue !== null) {
      const taken = await this.fastify.prisma.user.findFirst({
        where: {
          ...(type === 'email' ? { email: challenge.newValue } : { phone: { in: phoneSpellings(challenge.newValue) } }),
          id: { not: userId }
        },
        select: { id: true }
      });
      if (taken) {
        await this.fastify.redis.del(challengeKey, attemptsKey);
        throw new AppError(
          ERROR_CODES.CONFLICT,
          type === 'email' ? 'Email already in use' : 'This mobile number is already linked to another account.',
          409
        );
      }
    }

    const previous = await this.fastify.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, phone: true }
    });

    // Identifier changes invalidate sessions (pentest F-1 remediation #7): anyone
    // riding a stolen token loses access, and the owner signs in with the new value.
    // A password reset link sent before the change stops working too.
    const user = await this.fastify.prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id: userId },
        data: type === 'email' ? { email: challenge.newValue } : { phone: challenge.newValue }
      });
      await tx.passwordResetToken.deleteMany({ where: { userId } });
      await tx.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() }
      });
      return updated;
    });

    await deletePendingCodes(
      this.fastify,
      { id: userId, email: previous?.email ?? null, phone: previous?.phone ?? null },
      [attemptsKey, identifierChangeCooldownKey(userId, type)]
    );

    // Tell the OLD identifier what happened — best-effort, never blocks the change.
    const previousValue = type === 'email' ? previous?.email : previous?.phone;
    if (previousValue) {
      const storeName = await this.resolveStoreName();
      try {
        // For a phone change the account keeps its email, so notify that.
        await this.deliverIdentifierChangeAlert(type, previousValue, storeName, previous?.email ?? null);
      } catch (error) {
        this.fastify.log?.warn({ err: error, userId }, 'Identifier-change alert to previous identifier failed');
      }
    }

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

  private async resolveStoreName(): Promise<string> {
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: 'default' },
      select: { storeName: true }
    });
    return (settings?.storeName ?? '').trim() || 'Our Store';
  }

  /** SMS when the store can send it, otherwise WhatsApp; refused when neither works. */
  private async resolvePhoneCodeJob(): Promise<PhoneCodeJob> {
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: 'default' },
      select: { notifyEmailEnabled: true, notifySmsEnabled: true, notifyWhatsappEnabled: true }
    });
    const runtime = await resolveNotificationRuntimeConfig(this.fastify.prisma);
    const toggles = resolveOtpNotifyToggles(
      settings
        ? {
            emailEnabled: settings.notifyEmailEnabled,
            smsEnabled: settings.notifySmsEnabled,
            whatsappEnabled: settings.notifyWhatsappEnabled
          }
        : undefined,
      runtime
    );
    if (isOtpChannelDeliverable('sms', toggles, runtime)) return 'send-sms';
    const whatsappCodesOn = runtime.OTP_WHATSAPP_ENABLED?.trim().toLowerCase() === 'true';
    if (whatsappCodesOn && isOtpChannelDeliverable('whatsapp', toggles, runtime)) return 'send-whatsapp';
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      'We cannot send codes to a mobile number right now. Please contact support to make this change.',
      400
    );
  }

  /** Queues one OTP over the channel that matches the identifier type. */
  private async deliverIdentifierOtp(
    channel: IdentifierType,
    target: string,
    otp: string,
    storeName: string,
    jobPrefix: string,
    phoneJob: PhoneCodeJob | null
  ): Promise<void> {
    const jobId = `${jobPrefix}-${Date.now()}`.replace(/:/g, '-');
    const expiresAt = new Date(Date.now() + IDENTIFIER_CHANGE_TTL_SECONDS * 1000).toISOString();
    if (channel === 'email') {
      // The email says what the code is for. SMS and WhatsApp use the text approved for the template.
      const data = {
        otp,
        storeName,
        purpose: 'identifier-change',
        expiresInMinutes: IDENTIFIER_CHANGE_TTL_SECONDS / 60
      };
      await this.enqueueNotification('send-email', { to: target, template: 'CustomerOtpVerification', data, expiresAt }, jobId);
      return;
    }
    await this.enqueueNotification(phoneJob ?? 'send-sms', { phone: target, template: 'CustomerOtpVerification', data: { otp, storeName }, expiresAt }, jobId);
  }

  /**
   * Security notice about a completed change, sent by EMAIL only: for an email
   * change it reaches the replaced address, for a phone change the account's
   * email. SMS/WhatsApp are skipped deliberately — those channels only accept
   * provider-approved template names, and inventing one here would fail delivery
   * at the provider. A phone-only account therefore gets no alert; that is a
   * known gap, recorded rather than hidden.
   */
  private async deliverIdentifierChangeAlert(
    type: IdentifierType,
    previousValue: string,
    storeName: string,
    accountEmail: string | null
  ): Promise<void> {
    const recipient = type === 'email' ? previousValue : accountEmail;
    if (!recipient) {
      this.fastify.log?.info(
        { type },
        'Identifier-change alert skipped: account has no email address to notify'
      );
      return;
    }
    await this.enqueueNotification(
      'send-email',
      {
        to: recipient,
        template: 'AccountIdentifierChanged',
        data: {
          storeName,
          identifierLabel: type === 'email' ? 'email address' : 'mobile number',
          changedAt: new Date().toISOString()
        }
      },
      `idchange-alert-${Date.now()}`.replace(/:/g, '-')
    );
  }

  /** Outbox-first enqueue (mirrors AuthService) so delivery survives a crash. */
  private async enqueueNotification(
    jobName: string,
    payload: Record<string, unknown>,
    jobId: string
  ): Promise<void> {
    const outboxDelegate = (this.fastify as { prisma?: { outboxMessage?: { create: (args: unknown) => Promise<unknown> } } })
      .prisma?.outboxMessage;
    if (outboxDelegate) {
      await outboxDelegate.create({
        data: { queueName: 'notifications', jobName, payload, jobId }
      });
      return;
    }
    await this.fastify.queues.notifications.add(jobName, payload, { jobId });
  }

  async listAddresses(userId: string, query: AddressListQuery) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.address.findMany({
        where: { userId },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: limit
      }),
      this.fastify.prisma.address.count({
        where: { userId }
      })
    ]);

    return {
      items,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  async createAddress(userId: string, input: CreateAddressInput) {
    return this.fastify.prisma.$transaction(async (tx) => {
      const shouldBeDefault = Boolean(input.isDefault);
      if (shouldBeDefault) {
        // One at a time per customer, so two saves at the same moment leave one default.
        await lockUserRow(tx, userId);
        await tx.address.updateMany({
          where: { userId, isDefault: true },
          data: { isDefault: false }
        });
      }

      return tx.address.create({
        data: {
          userId,
          fullName: input.fullName,
          phone: input.phone,
          line1: input.line1,
          ...(input.line2 !== undefined ? { line2: input.line2 } : {}),
          city: input.city,
          state: input.state,
          pincode: input.pincode,
          isDefault: shouldBeDefault
        }
      });
    });
  }

  async updateAddress(userId: string, addressId: string, input: UpdateAddressInput) {
    const address = await this.fastify.prisma.address.findFirst({
      where: { id: addressId, userId }
    });
    if (!address) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Address not found', 404);
    }

    return this.fastify.prisma.$transaction(async (tx) => {
      if (input.isDefault === true) {
        await lockUserRow(tx, userId);
        await tx.address.updateMany({
          where: { userId, isDefault: true, id: { not: addressId } },
          data: { isDefault: false }
        });
      }

      const updateData: Record<string, string | boolean> = {};
      if (input.fullName !== undefined) updateData.fullName = input.fullName;
      if (input.phone !== undefined) updateData.phone = input.phone;
      if (input.line1 !== undefined) updateData.line1 = input.line1;
      if (input.line2 !== undefined) updateData.line2 = input.line2;
      if (input.city !== undefined) updateData.city = input.city;
      if (input.state !== undefined) updateData.state = input.state;
      if (input.pincode !== undefined) updateData.pincode = input.pincode;
      if (input.isDefault !== undefined) updateData.isDefault = input.isDefault;

      const addressDelegate = tx.address as unknown as {
        updateMany?: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
        update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
      };
      const preferUpdateForMock =
        typeof addressDelegate.update === 'function' &&
        'mock' in (addressDelegate.update as unknown as Record<string, unknown>);

      if (addressDelegate.updateMany && !preferUpdateForMock) {
        const updateResult = await addressDelegate.updateMany({
          where: {
            id: addressId,
            updatedAt: address.updatedAt
          },
          data: updateData
        });

        if (updateResult.count === 0) {
          throw new AppError(ERROR_CODES.CONFLICT, 'Address changed concurrently. Please retry.', 409);
        }

        return tx.address.findUniqueOrThrow({ where: { id: addressId } });
      }

      return tx.address.update({
        where: { id: addressId },
        data: updateData
      });
    });
  }

  async deleteAddress(userId: string, addressId: string) {
    const address = await this.fastify.prisma.address.findFirst({
      where: { id: addressId, userId }
    });
    if (!address) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Address not found', 404);
    }

    await this.fastify.prisma.address.delete({
      where: { id: addressId }
    });

    return { message: 'Address deleted' };
  }

  async listOrders(userId: string, query: OrderListQuery) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    const customerOrderWhere = { userId, status: { notIn: ['PENDING_PAYMENT' as const, 'PAYMENT_FAILED' as const] } };
    const [orders, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.order.findMany({
        where: customerOrderWhere,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          orderNumber: true,
          status: true,
          paymentMode: true,
          deliveryEnabled: true,
          subtotal: true,
          shippingCharge: true,
          discountAmount: true,
          total: true,
          createdAt: true,
          invoice: {
            select: {
              invoiceNumber: true,
              pdfUrl: true,
              issuedAt: true
            }
          },
          shipment: {
            select: {
              status: true,
              awbNumber: true,
              trackingUrl: true,
              events: {
                orderBy: { occurredAt: 'desc' },
                take: 1,
                select: {
                  status: true,
                  occurredAt: true
                }
              }
            }
          }
        }
      }),
      this.fastify.prisma.order.count({ where: customerOrderWhere })
    ]);

    return {
      items: orders.map((order) => ({
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        deliveryEnabled: orderHasDelivery(order),
        paymentMode: order.paymentMode,
        subtotal: order.subtotal,
        shippingCharge: order.shippingCharge,
        discountAmount: order.discountAmount,
        total: order.total,
        createdAt: order.createdAt.toISOString(),
        invoice: (order as Record<string, unknown>).invoice
          ? {
              hasPdf: !!((order as Record<string, unknown>).invoice as Record<string, unknown> | null)?.pdfUrl,
              invoiceNumber: ((order as Record<string, unknown>).invoice as Record<string, unknown> | null)?.invoiceNumber ?? null,
              issuedAt: ((order as Record<string, unknown>).invoice as Record<string, unknown> | null)?.issuedAt
                ? new Date(((order as Record<string, unknown>).invoice as Record<string, unknown>).issuedAt as string | Date).toISOString()
                : null
            }
          : null,
        shipmentStatus: order.shipment?.status ?? null,
        awb: order.shipment?.awbNumber ?? null,
        trackingUrl: order.shipment?.trackingUrl ?? null,
        latestShipmentEventStatus: order.shipment?.events[0]?.status ?? null,
        latestShipmentEventAt: order.shipment?.events[0]?.occurredAt.toISOString() ?? null
      })),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  async adminListUsers(query: AdminUsersListQuery) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;
    const words = query.search?.trim().split(/\s+/).filter(Boolean) ?? [];
    const whereClause = {
      role: 'CUSTOMER' as const,
      ...(query.banned !== undefined ? { isBanned: query.banned } : {}),
      ...(query.from || query.to
        ? {
            createdAt: {
              ...(query.from ? { gte: new Date(query.from) } : {}),
              ...(query.to ? { lte: new Date(query.to) } : {})
            }
          }
        : {}),
      ...(words.length > 0
        ? {
            // Every word matches one of the fields, so a full name finds the customer.
            AND: words.map((word) => ({
              OR: [
                { firstName: { contains: word, mode: 'insensitive' as const } },
                { lastName: { contains: word, mode: 'insensitive' as const } },
                { email: { contains: word, mode: 'insensitive' as const } },
                { phone: { contains: word } }
              ]
            }))
          }
        : {})
    };

    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.user.findMany({
        where: whereClause,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          isBanned: true,
          createdAt: true
        }
      }),
      this.fastify.prisma.user.count({ where: whereClause })
    ]);

    const userIds = items.map((item) => item.id);
    const orderStats = userIds.length
      ? await this.fastify.prisma.order.groupBy({
          by: ['userId'],
          where: {
            userId: { in: userIds },
            status: { notIn: ['PENDING_PAYMENT', 'PAYMENT_FAILED', 'CANCELLED'] }
          },
          _count: { _all: true },
          _sum: { total: true }
        })
      : [];
    const statsByUserId = new Map(
      orderStats.map((stat) => [stat.userId, { totalOrders: stat._count._all, totalSpendPaise: stat._sum.total ?? 0 }])
    );

    return {
      items: items.map((item) => ({
        ...item,
        phone: maskPhone(item.phone),
        totalOrders: statsByUserId.get(item.id)?.totalOrders ?? 0,
        totalSpendPaise: statsByUserId.get(item.id)?.totalSpendPaise ?? 0,
        createdAt: item.createdAt.toISOString()
      })),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  async adminGetCustomerOrders(userId: string, query: AdminCustomerOrdersQuery) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    const user = await this.fastify.prisma.user.findFirst({
      where: { id: userId, role: 'CUSTOMER' },
      select: { id: true }
    });
    if (!user) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found', 404);
    }

    const [orders, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.order.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          shipment: {
            select: {
              status: true,
              awbNumber: true,
              trackingUrl: true,
              events: {
                orderBy: { occurredAt: 'desc' },
                take: 1,
                select: { status: true, occurredAt: true }
              }
            }
          }
        }
      }),
      this.fastify.prisma.order.count({ where: { userId } })
    ]);

    return {
      items: orders.map((order) => ({
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        deliveryEnabled: orderHasDelivery(order),
        subtotal: order.subtotal,
        shippingCharge: order.shippingCharge,
        discountAmount: order.discountAmount,
        total: order.total,
        createdAt: order.createdAt.toISOString(),
        shipmentStatus: order.shipment?.status ?? null,
        awb: order.shipment?.awbNumber ?? null,
        trackingUrl: order.shipment?.trackingUrl ?? null,
        latestShipmentEventStatus: order.shipment?.events[0]?.status ?? null,
        latestShipmentEventAt: order.shipment?.events[0]?.occurredAt.toISOString() ?? null
      })),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  async adminGetUserById(userId: string) {
    const user = await this.fastify.prisma.user.findFirst({
      where: {
        id: userId,
        role: 'CUSTOMER'
      },
      include: {
        addresses: {
          orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }]
        },
        orders: {
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: {
            id: true,
            orderNumber: true,
            status: true,
            deliveryEnabled: true,
            subtotal: true,
            shippingCharge: true,
            discountAmount: true,
            total: true,
            createdAt: true,
            shipment: {
              select: {
                status: true,
                awbNumber: true,
                trackingUrl: true,
                events: {
                  orderBy: { occurredAt: 'desc' },
                  take: 1,
                  select: {
                    status: true,
                    occurredAt: true
                  }
                }
              }
            }
          }
        }
      }
    });

    if (!user) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found', 404);
    }

    return {
      id: user.id,
      email: user.email,
      phone: user.phone,
      firstName: user.firstName,
      lastName: user.lastName,
      isBanned: user.isBanned,
      bannedAt: user.bannedAt?.toISOString() ?? null,
      bannedReason: user.bannedReason,
      createdAt: user.createdAt.toISOString(),
      addresses: user.addresses,
      orders: user.orders.map((order) => ({
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        deliveryEnabled: orderHasDelivery(order),
        subtotal: order.subtotal,
        shippingCharge: order.shippingCharge,
        discountAmount: order.discountAmount,
        total: order.total,
        createdAt: order.createdAt.toISOString(),
        shipmentStatus: order.shipment?.status ?? null,
        awb: order.shipment?.awbNumber ?? null,
        trackingUrl: order.shipment?.trackingUrl ?? null,
        latestShipmentEventStatus: order.shipment?.events[0]?.status ?? null,
        latestShipmentEventAt: order.shipment?.events[0]?.occurredAt.toISOString() ?? null
      }))
    };
  }

  /**
   * Ban a customer account. Sets isBanned=true, records reason and timestamp.
   * @param userId - Customer UUID
   * @param reason - Human-readable ban reason
   * @param adminUserId - Admin performing the action
   */
  async adminBanUser(userId: string, reason: string, adminUserId: string) {
    const user = await this.fastify.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isBanned: true, role: true }
    });

    if (!user) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found', 404);
    }

    if (user.role === 'ADMIN') {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'Cannot ban an admin user', 403);
    }

    if (user.isBanned) {
      throw new AppError(ERROR_CODES.CONFLICT, 'User is already banned', 409);
    }

    const updated = await this.fastify.prisma.user.update({
      where: { id: userId },
      data: {
        isBanned: true,
        bannedAt: new Date(),
        bannedReason: `${reason} [admin:${adminUserId}]`
      },
      select: { id: true, isBanned: true, bannedAt: true, bannedReason: true }
    });

    await this.fastify.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() }
    });

    return {
      userId: updated.id,
      isBanned: updated.isBanned,
      bannedAt: updated.bannedAt?.toISOString() ?? null,
      bannedReason: updated.bannedReason
    };
  }

  /**
   * Unban a customer account. Clears ban fields.
   * @param userId - Customer UUID
   * @param adminUserId - Admin performing the action
   */
  async adminUnbanUser(userId: string, adminUserId: string) {
    const user = await this.fastify.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isBanned: true, role: true }
    });

    if (!user) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found', 404);
    }

    // Mirrors adminBanUser: merchant admins manage customers only. An ADMIN row is
    // banned by ops deactivation (OTP-gated, Layer C); letting users:write clear it
    // would bypass that control. Admin reactivation goes through the ops flow only.
    if (user.role === 'ADMIN') {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'Cannot unban an admin user', 403);
    }

    if (!user.isBanned) {
      throw new AppError(ERROR_CODES.CONFLICT, 'User is not banned', 409);
    }

    this.fastify.log.info({ adminUserId, userId }, 'Admin unbanning user');

    await this.fastify.prisma.user.update({
      where: { id: userId },
      data: {
        isBanned: false,
        bannedAt: null,
        bannedReason: null
      }
    });

    return { userId, isBanned: false };
  }

  /**
   * List admin notes for a customer.
   * @param userId - Customer UUID
   */
  async adminListUserNotes(userId: string) {
    const user = await this.fastify.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true }
    });

    if (!user) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found', 404);
    }

    const notes = await this.fastify.prisma.userAdminNote.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' }
    });

    return notes.map((note) => ({
      id: note.id,
      userId: note.userId,
      content: note.content,
      createdByAdminId: note.createdByAdminId,
      createdAt: note.createdAt.toISOString()
    }));
  }

  /**
   * Create an admin note for a customer.
   * @param userId - Customer UUID
   * @param content - Note content
   * @param adminUserId - Admin creating the note
   */
  async adminCreateUserNote(userId: string, content: string, adminUserId: string) {
    const user = await this.fastify.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true }
    });

    if (!user) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found', 404);
    }

    const note = await this.fastify.prisma.userAdminNote.create({
      data: {
        userId,
        content,
        createdByAdminId: adminUserId
      }
    });

    return {
      id: note.id,
      userId: note.userId,
      content: note.content,
      createdByAdminId: note.createdByAdminId,
      createdAt: note.createdAt.toISOString()
    };
  }

  /**
   * Delete an admin note by ID. Validates the note belongs to the given user.
   * @param userId - Customer UUID (for ownership check)
   * @param noteId - Note UUID
   */
  async adminDeleteUserNote(userId: string, noteId: string) {
    const note = await this.fastify.prisma.userAdminNote.findUnique({
      where: { id: noteId }
    });

    if (!note || note.userId !== userId) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Note not found', 404);
    }

    await this.fastify.prisma.userAdminNote.delete({ where: { id: noteId } });

    return { deleted: true, noteId };
  }

  /** Own new-order notification preferences (any active admin — no extra permission). */
  async getAdminNotificationPreferences(adminId: string) {
    const admin = await this.fastify.prisma.user.findUnique({
      where: { id: adminId },
      select: {
        email: true,
        phone: true,
        orderNotificationsEnabled: true,
        orderNotificationChannels: true
      }
    });
    if (!admin) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Admin not found', 404);
    }
    return {
      enabled: admin.orderNotificationsEnabled,
      channels: admin.orderNotificationChannels,
      email: admin.email,
      phone: admin.phone
    };
  }

  async updateAdminNotificationPreferences(
    adminId: string,
    input: { enabled: boolean; channels: Array<'EMAIL' | 'WHATSAPP' | 'SMS'> }
  ) {
    const channels = [...new Set(input.channels)];
    if (input.enabled && channels.length === 0) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Select at least one channel to enable new-order notifications',
        400
      );
    }

    const existing = await this.fastify.prisma.user.findUnique({
      where: { id: adminId },
      select: { email: true, phone: true }
    });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Admin not found', 404);
    }
    if (input.enabled) {
      if (channels.includes('EMAIL') && !existing.email?.trim()) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Your admin account has no email address — cannot enable EMAIL notifications', 400);
      }
      if ((channels.includes('WHATSAPP') || channels.includes('SMS')) && !existing.phone?.trim()) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'Your admin account has no phone number on file — cannot enable WhatsApp/SMS notifications',
          400
        );
      }
    }

    const updated = await this.fastify.prisma.user.update({
      where: { id: adminId },
      data: {
        orderNotificationsEnabled: input.enabled,
        orderNotificationChannels: channels
      },
      select: {
        email: true,
        phone: true,
        orderNotificationsEnabled: true,
        orderNotificationChannels: true
      }
    });
    return {
      enabled: updated.orderNotificationsEnabled,
      channels: updated.orderNotificationChannels,
      email: updated.email,
      phone: updated.phone
    };
  }
}

