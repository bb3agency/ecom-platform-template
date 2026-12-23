import type { Prisma } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { isStorefrontCouponsEnabled } from '@common/coupons/coupons-feature';
import { isDeliveryEnabled } from '@common/reliability/delivery-mode';
import { featureFlags } from '@config/feature-flags';
import { resolveNotificationRuntimeConfig } from '@common/notifications/notification-runtime-config';
import { resolveOtpDeliveryChannels, resolveOtpNotifyToggles } from '@common/notifications/otp-deliverability';
import { resolvePickupPincode } from '@common/shipping/resolve-pickup-pincode';
import { newStoreSettingsDefaults } from '@common/store/new-store-settings';
import { resolveDualShippingRuntime } from '@modules/shipping/shipping-provider';
import { SmsTemplateRegistry } from '@modules/notifications/sms-template-registry';
import { supportedEmailTemplates } from '@modules/notifications/templates/email-templates';
import {
  BoxPreset,
  BoxPresetsResponse,
  InventorySettingsResponse,
  LocalDeliverySettingsResponse,
  NotificationFlags,
  NotificationSettingsResponse,
  PrimaryNotificationChannel,
  ProviderAvailability,
  ShippingSettingsResponse,
  StoreProfileResponse,
  UpdateInventorySettingsInput,
  UpdateLocalDeliverySettingsInput,
  UpdateNotificationSettingsInput,
  UpdateShippingSettingsInput,
  UpdateStoreProfileInput
} from './settings.types';
import { parseBoxPresets } from '@common/shipping/select-box-preset';
import {
  LOCAL_DELIVERY_DEFAULT_ESTIMATED_DAYS,
  LOCAL_DELIVERY_DEFAULT_FEE_PAISE,
  isValidLocalPincode,
  parseLocalDeliveryPincodes,
  resolveLocalDeliverySettings
} from '@common/shipping/local-delivery';
import { getTurnstileSiteKey, isTurnstileVerificationEnabled } from '@common/auth/auth-turnstile';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { STORE_LOGO_MAX_BYTES, sniffLogoImageFormat } from '@modules/invoices/generate-invoice';

const HTTP_LINK = /^https?:\/\/[^\s/]\S*$/i;
const HTTP_LINK_MESSAGE = 'must be a full link that starts with https:// or http://.';

/** The form a store profile value must have to be saved. */
const STORE_PROFILE_CHECKS = {
  gstin: {
    ok: (value: string) => /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(value),
    message: 'GSTIN must be 15 characters, for example 36ABCDE1234F1Z5.'
  },
  fssaiNumber: {
    ok: (value: string) => /^[0-9]{14}$/.test(value),
    message: 'FSSAI number must be 14 digits.'
  },
  contactPhone: {
    ok: (value: string) =>
      /^[ ()-]*\+?[0-9 ()-]+$/.test(value) && /^[0-9]{7,15}$/.test(value.replace(/[^0-9]/g, '')),
    message: 'Contact phone must have 7 to 15 digits; only +, spaces, dashes and brackets may be added.'
  },
  websiteUrl: { ok: (value: string) => HTTP_LINK.test(value), message: `Website ${HTTP_LINK_MESSAGE}` },
  logoUrl: {
    // The invoice also reads a path of the shop's own site, such as /logo.png.
    ok: (value: string) => HTTP_LINK.test(value) || /^\/(?!\/)\S*$/.test(value),
    message: `Logo ${HTTP_LINK_MESSAGE}`
  },
  facebookUrl: { ok: (value: string) => HTTP_LINK.test(value), message: `Facebook ${HTTP_LINK_MESSAGE}` },
  instagramUrl: { ok: (value: string) => HTTP_LINK.test(value), message: `Instagram ${HTTP_LINK_MESSAGE}` }
} as const;

type CheckedStoreProfileField = keyof typeof STORE_PROFILE_CHECKS;

const notificationSettingsSelect = {
  notifyEmailEnabled: true,
  notifySmsEnabled: true,
  notifyWhatsappEnabled: true,
  primaryNotificationChannels: true,
  smsTemplates: true
} as const satisfies Prisma.StoreSettingsSelect;

type NotificationSettingsRow = Prisma.StoreSettingsGetPayload<{ select: typeof notificationSettingsSelect }>;

export class SettingsService {
  private static readonly singletonKey = 'default';
  private static readonly defaultPrimaryChannel: PrimaryNotificationChannel = 'EMAIL';
  /** Matches upsert create fallback in updateStoreProfile / updateShippingSettings. */
  private static readonly defaultPickupPincode = '500001';

  constructor(private readonly fastify: FastifyInstance) {}

  /** The notification settings of env and ops, or null when they cannot be read. */
  private async readNotificationRuntime(): Promise<NodeJS.ProcessEnv | null> {
    try {
      return await resolveNotificationRuntimeConfig(this.fastify.prisma);
    } catch (err) {
      // Shown as "not set up", which is wrong when the read itself failed, so leave a trace.
      this.fastify.log.error({ err }, 'Could not read the notification settings; reporting every channel as not set up');
      return null;
    }
  }

  /**
   * Resolves ops-layer provider availability without exposing any key values.
   * Returns boolean flags only — safe to include in admin API responses.
   */
  private resolveProviderAvailability(runtimeConfig: NodeJS.ProcessEnv | null): ProviderAvailability {
    if (!runtimeConfig) {
      return {
        emailProvisioned: false,
        smsProvisioned: false,
        whatsappProvisioned: false,
        otpWhatsappEnabled: false,
        smsProvider: null
      };
    }
    const flagEnabled = (key: string, fallback: boolean): boolean => {
      const v = (runtimeConfig[key] ?? '').trim().toLowerCase();
      return v === '' ? fallback : v === 'true';
    };

    const emailEnabled = flagEnabled('NOTIFY_EMAIL_ENABLED', true);
    const smsEnabled = flagEnabled('NOTIFY_SMS_ENABLED', false);
    const whatsappEnabled = flagEnabled('NOTIFY_WHATSAPP_ENABLED', false);
    const smsProvider = ((runtimeConfig.SMS_PROVIDER ?? 'msg91').trim().toLowerCase()) as 'msg91' | 'fast2sms' | 'noop';

    const emailProvisioned =
      emailEnabled && !!(runtimeConfig.RESEND_API_KEY ?? '').trim();

    const smsKeyPresent =
      smsProvider === 'noop' ? true :
      smsProvider === 'msg91' ? !!(runtimeConfig.MSG91_AUTH_KEY ?? '').trim() :
      smsProvider === 'fast2sms' ? !!(runtimeConfig.FAST2SMS_API_KEY ?? '').trim() :
      false;
    const smsProvisioned = smsEnabled && smsKeyPresent;

    const whatsappProvisioned =
      whatsappEnabled &&
      !!(runtimeConfig.META_WHATSAPP_ACCESS_TOKEN ?? '').trim() &&
      !!(runtimeConfig.META_WHATSAPP_PHONE_NUMBER_ID ?? '').trim();

    const otpWhatsappEnabled = whatsappProvisioned && flagEnabled('OTP_WHATSAPP_ENABLED', false);

    return {
      emailProvisioned,
      smsProvisioned,
      whatsappProvisioned,
      otpWhatsappEnabled,
      smsProvider: smsProvisioned ? smsProvider : null
    };
  }

  /** Coerce a stored/input value (single `'EMAIL'` OR array `['EMAIL','WHATSAPP']`) to a deduped channel array. */
  private static normalizeChannelArray(raw: unknown): PrimaryNotificationChannel[] {
    const arr = Array.isArray(raw) ? raw : [raw];
    const out: PrimaryNotificationChannel[] = [];
    for (const v of arr) {
      if ((v === 'EMAIL' || v === 'SMS' || v === 'WHATSAPP') && !out.includes(v)) {
        out.push(v);
      }
    }
    return out;
  }

  /** What a save stores: exactly what was stored before, plus the choices sent now. */
  private static mergePrimaryChannels(
    stored: unknown,
    sent: NonNullable<UpdateNotificationSettingsInput['primaryChannels']>
  ): Prisma.InputJsonObject {
    const merged: Record<string, Prisma.InputJsonValue> =
      stored && typeof stored === 'object' && !Array.isArray(stored)
        ? { ...(stored as Record<string, Prisma.InputJsonValue>) }
        : {};
    for (const [template, channelRaw] of Object.entries(sent)) {
      if (supportedEmailTemplates.includes(template as (typeof supportedEmailTemplates)[number])) {
        const list = SettingsService.normalizeChannelArray(channelRaw);
        merged[template] = list.length > 0 ? list : [SettingsService.defaultPrimaryChannel];
      }
    }
    return merged;
  }

  /**
   * The channels of every notification for the settings screen. A sign-in code for which nothing
   * was chosen goes by the first channel that can carry it, so that channel is shown.
   */
  private shownPrimaryChannels(
    row: NotificationSettingsRow | null,
    runtime: NodeJS.ProcessEnv | null
  ): Record<string, PrimaryNotificationChannel[]> {
    const stored = row?.primaryNotificationChannels;
    const shown = this.normalizePrimaryChannels(stored);
    if (!runtime) return shown;
    for (const templateKey of ['CustomerOtpVerification', 'OtpVerification'] as const) {
      const chosen = SettingsService.normalizeChannelArray((stored as Record<string, unknown> | null | undefined)?.[templateKey]);
      if (chosen.length > 0) continue;
      try {
        const { channels } = resolveOtpDeliveryChannels({
          templateKey,
          storeFlags: row
            ? { emailEnabled: row.notifyEmailEnabled, smsEnabled: row.notifySmsEnabled, whatsappEnabled: row.notifyWhatsappEnabled }
            : undefined,
          primaryChannels: stored,
          runtime,
          ...(templateKey === 'OtpVerification' ? { preferEmail: true } : {})
        });
        shown[templateKey] = channels.map((channel) => channel.toUpperCase() as PrimaryNotificationChannel);
      } catch {
        // No channel is set up yet, so no code can be sent: the default stays shown.
      }
    }
    return shown;
  }

  private normalizePrimaryChannels(value: unknown): Record<string, PrimaryNotificationChannel[]> {
    const defaults = Object.fromEntries(
      supportedEmailTemplates.map((template) => [template, [SettingsService.defaultPrimaryChannel]])
    ) as Record<string, PrimaryNotificationChannel[]>;

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return defaults;
    }

    const normalized: Record<string, PrimaryNotificationChannel[]> = { ...defaults };
    for (const [template, channelRaw] of Object.entries(value as Record<string, unknown>)) {
      if (!supportedEmailTemplates.includes(template as (typeof supportedEmailTemplates)[number])) {
        continue;
      }
      const list = SettingsService.normalizeChannelArray(channelRaw);
      // Never store an empty set — fall back to the default channel so a notification always has a
      // route (merchants fully disable a channel type via the master NOTIFY_*_ENABLED toggles).
      normalized[template] = list.length > 0 ? list : [SettingsService.defaultPrimaryChannel];
    }

    return normalized;
  }

  private resolveShippingProviderAvailability() {
    const runtime = resolveDualShippingRuntime();
    return {
      delhiveryConfigured: runtime.delhivery !== null,
      shiprocketConfigured: runtime.shiprocket !== null,
      hasAnyProvider: runtime.hasAny
    };
  }

  async getShippingSettings(): Promise<ShippingSettingsResponse> {
    const providerAvailability = this.resolveShippingProviderAvailability();
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: SettingsService.singletonKey },
      select: { pickupPincode: true, minOrderValuePaise: true, selfDeliveryChargePaise: true }
    });

    if (settings) {
      return {
        pickupPincode: settings.pickupPincode,
        minOrderValuePaise: settings.minOrderValuePaise,
        selfDeliveryChargePaise: settings.selfDeliveryChargePaise,
        source: 'database',
        providerAvailability
      };
    }

    const resolved = await resolvePickupPincode(this.fastify.prisma, { noopFallback: null });
    if (resolved && resolved.length === 6) {
      return { pickupPincode: resolved, minOrderValuePaise: 0, selfDeliveryChargePaise: 0, source: 'environment', providerAvailability };
    }

    return { pickupPincode: SettingsService.defaultPickupPincode, minOrderValuePaise: 0, selfDeliveryChargePaise: 0, source: 'default', providerAvailability };
  }

  async updateShippingSettings(input: UpdateShippingSettingsInput): Promise<ShippingSettingsResponse> {
    const changes = {
      ...(input.pickupPincode !== undefined ? { pickupPincode: input.pickupPincode.trim() } : {}),
      ...(input.minOrderValuePaise !== undefined ? { minOrderValuePaise: Math.floor(input.minOrderValuePaise) } : {}),
      ...(input.selfDeliveryChargePaise !== undefined
        ? { selfDeliveryChargePaise: input.selfDeliveryChargePaise }
        : {})
    };
    const newRow = await newStoreSettingsDefaults(this.fastify.prisma);
    const updated = await this.fastify.prisma.storeSettings.upsert({
      where: { singletonKey: SettingsService.singletonKey },
      update: changes,
      create: {
        singletonKey: SettingsService.singletonKey,
        ...newRow,
        ...changes,
        defaultLowStockThreshold: 5
      },
      select: { pickupPincode: true, minOrderValuePaise: true, selfDeliveryChargePaise: true }
    });

    return {
      pickupPincode: updated.pickupPincode,
      minOrderValuePaise: updated.minOrderValuePaise,
      selfDeliveryChargePaise: updated.selfDeliveryChargePaise,
      source: 'database',
      providerAvailability: this.resolveShippingProviderAvailability()
    };
  }

  async getStoreProfile(): Promise<StoreProfileResponse> {
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: SettingsService.singletonKey },
      select: {
        storeName: true,
        websiteUrl: true,
        logoUrl: true,
        logoMimeType: true,
        contactEmail: true,
        contactPhone: true,
        gstin: true,
        fssaiNumber: true,
        sellerLegalName: true,
        sellerAddress: true,
        sellerState: true,
        facebookUrl: true,
        instagramUrl: true
      }
    });

    return {
      storeName: settings?.storeName ?? null,
      websiteUrl: settings?.websiteUrl ?? null,
      logoUrl: settings?.logoUrl ?? null,
      hasUploadedLogo: Boolean(settings?.logoMimeType),
      contactEmail: settings?.contactEmail ?? null,
      contactPhone: settings?.contactPhone ?? null,
      gstin: settings?.gstin ?? null,
      fssaiNumber: settings?.fssaiNumber ?? null,
      sellerLegalName: settings?.sellerLegalName ?? null,
      sellerAddress: settings?.sellerAddress ?? null,
      sellerState: settings?.sellerState ?? null,
      facebookUrl: settings?.facebookUrl ?? null,
      instagramUrl: settings?.instagramUrl ?? null
    };
  }

  /**
   * Store an uploaded invoice/brand logo IN THE DATABASE ROW (small PNG/JPG only,
   * validated by magic bytes — never the declared mime type). Original bytes are
   * kept as-is: original ratio and quality, no server-side re-encode (the admin UI
   * downscales oversized images client-side before upload). The uploaded logo
   * takes precedence over any configured logoUrl on invoices and credit notes.
   */
  async uploadStoreLogo(buffer: Buffer): Promise<{ hasUploadedLogo: boolean }> {
    if (buffer.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Logo file is empty', 400);
    }
    if (buffer.length > STORE_LOGO_MAX_BYTES) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `Logo must be ${STORE_LOGO_MAX_BYTES / (1024 * 1024)} MB or smaller`,
        400
      );
    }
    const format = sniffLogoImageFormat(buffer);
    if (!format) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Logo must be a PNG or JPG image (SVG/WebP cannot be embedded in the invoice PDF)',
        400
      );
    }

    const newRow = await newStoreSettingsDefaults(this.fastify.prisma);
    // Fresh ArrayBuffer-backed copy — Prisma's Bytes input type rejects Buffer's
    // ArrayBufferLike backing under strict TS.
    const logoData = new Uint8Array(buffer);
    await this.fastify.prisma.storeSettings.upsert({
      where: { singletonKey: SettingsService.singletonKey },
      update: {
        logoData,
        logoMimeType: format === 'png' ? 'image/png' : 'image/jpeg'
      },
      create: {
        singletonKey: SettingsService.singletonKey,
        ...newRow,
        defaultLowStockThreshold: 5,
        logoData,
        logoMimeType: format === 'png' ? 'image/png' : 'image/jpeg'
      },
      select: { id: true }
    });
    return { hasUploadedLogo: true };
  }

  /** Remove the uploaded logo (invoices fall back to logoUrl, else text-only). */
  async deleteStoreLogo(): Promise<{ hasUploadedLogo: boolean }> {
    await this.fastify.prisma.storeSettings.updateMany({
      where: { singletonKey: SettingsService.singletonKey },
      data: { logoData: null, logoMimeType: null }
    });
    return { hasUploadedLogo: false };
  }

  /** Uploaded logo bytes for the public serve route (null when none uploaded). */
  async getStoreLogo(): Promise<{ data: Buffer; mimeType: string } | null> {
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: SettingsService.singletonKey },
      select: { logoData: true, logoMimeType: true }
    });
    if (!settings?.logoData || settings.logoData.length === 0 || !settings.logoMimeType) {
      return null;
    }
    const data = Buffer.isBuffer(settings.logoData)
      ? settings.logoData
      : Buffer.from(settings.logoData);
    return { data, mimeType: settings.logoMimeType };
  }

  /**
   * Trims the checked store profile values (GSTIN in capitals) and refuses a wrong one with a 400
   * that names every wrong field. A wrong value equal to the saved one is left out instead: it was
   * saved before these checks and must not block saving the other fields.
   */
  private async checkStoreProfile(fields: UpdateStoreProfileInput): Promise<UpdateStoreProfileInput> {
    const checked = { ...fields };
    const wrong: CheckedStoreProfileField[] = [];
    for (const field of Object.keys(STORE_PROFILE_CHECKS) as CheckedStoreProfileField[]) {
      const sent = fields[field];
      if (sent === undefined || sent === null) continue;
      const value = field === 'gstin' ? sent.trim().toUpperCase() : sent.trim();
      checked[field] = value;
      if (value !== '' && !STORE_PROFILE_CHECKS[field].ok(value)) wrong.push(field);
    }
    if (wrong.length === 0) return checked;

    const saved = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: SettingsService.singletonKey },
      select: {
        gstin: true,
        fssaiNumber: true,
        contactPhone: true,
        websiteUrl: true,
        logoUrl: true,
        facebookUrl: true,
        instagramUrl: true
      }
    });
    const refused = wrong.filter((field) => {
      if (saved?.[field] !== fields[field]) return true;
      delete checked[field];
      return false;
    });
    if (refused.length > 0) {
      const problems = refused.map((field) => ({
        field,
        rule: 'pattern',
        message: STORE_PROFILE_CHECKS[field].message
      }));
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, problems.map((problem) => problem.message).join(' '), 400, {
        fields: problems
      });
    }
    return checked;
  }

  async updateStoreProfile(fields: UpdateStoreProfileInput): Promise<StoreProfileResponse> {
    // A cleared field is stored as null, so readers with a fallback (invoices use the store
    // name when there is no legal name) see it as not set.
    const input = Object.fromEntries(
      Object.entries(await this.checkStoreProfile(fields)).map(([key, value]) => [key, value === '' ? null : value])
    ) as UpdateStoreProfileInput;
    const newRow = await newStoreSettingsDefaults(this.fastify.prisma);
    const updated = await this.fastify.prisma.storeSettings.upsert({
      where: { singletonKey: SettingsService.singletonKey },
      update: {
        ...(input.storeName !== undefined ? { storeName: input.storeName } : {}),
        ...(input.websiteUrl !== undefined ? { websiteUrl: input.websiteUrl } : {}),
        ...(input.logoUrl !== undefined ? { logoUrl: input.logoUrl } : {}),
        ...(input.contactEmail !== undefined ? { contactEmail: input.contactEmail } : {}),
        ...(input.contactPhone !== undefined ? { contactPhone: input.contactPhone } : {}),
        ...(input.gstin !== undefined ? { gstin: input.gstin } : {}),
        ...(input.fssaiNumber !== undefined ? { fssaiNumber: input.fssaiNumber } : {}),
        ...(input.sellerLegalName !== undefined ? { sellerLegalName: input.sellerLegalName } : {}),
        ...(input.sellerAddress !== undefined ? { sellerAddress: input.sellerAddress } : {}),
        ...(input.sellerState !== undefined ? { sellerState: input.sellerState } : {}),
        ...(input.facebookUrl !== undefined ? { facebookUrl: input.facebookUrl } : {}),
        ...(input.instagramUrl !== undefined ? { instagramUrl: input.instagramUrl } : {})
      },
      create: {
        singletonKey: SettingsService.singletonKey,
        ...newRow,
        defaultLowStockThreshold: 5,
        ...(input.storeName !== undefined ? { storeName: input.storeName } : {}),
        ...(input.websiteUrl !== undefined ? { websiteUrl: input.websiteUrl } : {}),
        ...(input.logoUrl !== undefined ? { logoUrl: input.logoUrl } : {}),
        ...(input.contactEmail !== undefined ? { contactEmail: input.contactEmail } : {}),
        ...(input.contactPhone !== undefined ? { contactPhone: input.contactPhone } : {}),
        ...(input.gstin !== undefined ? { gstin: input.gstin } : {}),
        ...(input.fssaiNumber !== undefined ? { fssaiNumber: input.fssaiNumber } : {}),
        ...(input.sellerLegalName !== undefined ? { sellerLegalName: input.sellerLegalName } : {}),
        ...(input.sellerAddress !== undefined ? { sellerAddress: input.sellerAddress } : {}),
        ...(input.sellerState !== undefined ? { sellerState: input.sellerState } : {}),
        ...(input.facebookUrl !== undefined ? { facebookUrl: input.facebookUrl } : {}),
        ...(input.instagramUrl !== undefined ? { instagramUrl: input.instagramUrl } : {})
      },
      select: {
        storeName: true,
        websiteUrl: true,
        logoUrl: true,
        logoMimeType: true,
        contactEmail: true,
        contactPhone: true,
        gstin: true,
        fssaiNumber: true,
        sellerLegalName: true,
        sellerAddress: true,
        sellerState: true,
        facebookUrl: true,
        instagramUrl: true
      }
    });

    return {
      storeName: updated.storeName,
      websiteUrl: updated.websiteUrl,
      logoUrl: updated.logoUrl,
      hasUploadedLogo: Boolean(updated.logoMimeType),
      contactEmail: updated.contactEmail,
      contactPhone: updated.contactPhone,
      gstin: updated.gstin,
      fssaiNumber: updated.fssaiNumber,
      sellerLegalName: updated.sellerLegalName,
      sellerAddress: updated.sellerAddress,
      sellerState: updated.sellerState,
      facebookUrl: updated.facebookUrl,
      instagramUrl: updated.instagramUrl
    };
  }

  async getNotificationSettings(): Promise<NotificationSettingsResponse> {
    const [settings, runtime] = await Promise.all([
      this.fastify.prisma.storeSettings.findUnique({
        where: { singletonKey: SettingsService.singletonKey },
        select: notificationSettingsSelect
      }),
      this.readNotificationRuntime()
    ]);
    return this.toNotificationSettings(settings, runtime);
  }

  private toNotificationSettings(
    row: NotificationSettingsRow | null,
    runtime: NodeJS.ProcessEnv | null
  ): NotificationSettingsResponse {
    // Without a saved row, messages follow the server's own switches.
    const serverSwitches = resolveOtpNotifyToggles(undefined, runtime ?? undefined);
    return {
      emailEnabled: row?.notifyEmailEnabled ?? serverSwitches.emailEnabled,
      smsEnabled: row?.notifySmsEnabled ?? serverSwitches.smsEnabled,
      whatsappEnabled: row?.notifyWhatsappEnabled ?? serverSwitches.whatsappEnabled,
      primaryChannels: this.shownPrimaryChannels(row, runtime),
      smsTemplates: SmsTemplateRegistry.normalizeTemplateOverrides(row?.smsTemplates),
      providerAvailability: this.resolveProviderAvailability(runtime)
    };
  }

  async updateNotificationSettings(input: UpdateNotificationSettingsInput): Promise<NotificationSettingsResponse> {
    const { singletonKey } = SettingsService;
    const newRow = await newStoreSettingsDefaults(this.fastify.prisma);
    const runtime = await this.readNotificationRuntime();

    // The channels and the SMS texts are each stored as one object, so a save adds to the saved
    // one. It reads and writes under the row's lock, so a second save at the same moment waits.
    const updated = await this.fastify.prisma.$transaction(async (tx) => {
      const lockRow = () =>
        tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "StoreSettings" WHERE "singletonKey" = ${singletonKey} FOR UPDATE`;
      if ((await lockRow()).length === 0) {
        await tx.storeSettings.createMany({
          data: {
            singletonKey,
            ...newRow,
            defaultLowStockThreshold: 5
          },
          skipDuplicates: true
        });
        await lockRow();
      }
      const saved = await tx.storeSettings.findUnique({
        where: { singletonKey },
        select: { primaryNotificationChannels: true, smsTemplates: true }
      });
      return tx.storeSettings.update({
        where: { singletonKey },
        data: {
          ...(input.emailEnabled !== undefined ? { notifyEmailEnabled: input.emailEnabled } : {}),
          ...(input.smsEnabled !== undefined ? { notifySmsEnabled: input.smsEnabled } : {}),
          ...(input.whatsappEnabled !== undefined ? { notifyWhatsappEnabled: input.whatsappEnabled } : {}),
          ...(input.primaryChannels !== undefined
            ? {
                primaryNotificationChannels: SettingsService.mergePrimaryChannels(
                  saved?.primaryNotificationChannels,
                  input.primaryChannels
                )
              }
            : {}),
          // A blank text is dropped by the normalizer: that notification goes back to its standard text.
          ...(input.smsTemplates !== undefined
            ? {
                smsTemplates: SmsTemplateRegistry.normalizeTemplateOverrides({
                  ...SmsTemplateRegistry.normalizeTemplateOverrides(saved?.smsTemplates),
                  ...input.smsTemplates
                })
              }
            : {})
        },
        select: notificationSettingsSelect
      });
    });

    return this.toNotificationSettings(updated, runtime);
  }

  async resolveNotificationFlags(): Promise<NotificationFlags> {
    try {
      const settings = await this.fastify.prisma.storeSettings.findUnique({
        where: { singletonKey: SettingsService.singletonKey },
        select: {
          notifyEmailEnabled: true,
          notifySmsEnabled: true,
          notifyWhatsappEnabled: true
        }
      });

      return {
        emailEnabled: settings?.notifyEmailEnabled ?? (process.env.NOTIFY_EMAIL_ENABLED ?? 'true').toLowerCase() === 'true',
        smsEnabled: settings?.notifySmsEnabled ?? (process.env.NOTIFY_SMS_ENABLED ?? 'false').toLowerCase() === 'true',
        whatsappEnabled:
          settings?.notifyWhatsappEnabled ?? (process.env.NOTIFY_WHATSAPP_ENABLED ?? 'false').toLowerCase() === 'true'
      };
    } catch {
      return {
        emailEnabled: (process.env.NOTIFY_EMAIL_ENABLED ?? 'true').toLowerCase() === 'true',
        smsEnabled: (process.env.NOTIFY_SMS_ENABLED ?? 'false').toLowerCase() === 'true',
        whatsappEnabled: (process.env.NOTIFY_WHATSAPP_ENABLED ?? 'false').toLowerCase() === 'true'
      };
    }
  }

  async getInventorySettings(): Promise<InventorySettingsResponse> {
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: SettingsService.singletonKey },
      select: {
        defaultLowStockThreshold: true
      }
    });

    return {
      defaultLowStockThreshold: settings?.defaultLowStockThreshold ?? 5
    };
  }

  async updateInventorySettings(input: UpdateInventorySettingsInput): Promise<InventorySettingsResponse> {
    const threshold = Math.floor(input.defaultLowStockThreshold);
    const newRow = await newStoreSettingsDefaults(this.fastify.prisma);
    const updated = await this.fastify.prisma.storeSettings.upsert({
      where: { singletonKey: SettingsService.singletonKey },
      update: {
        defaultLowStockThreshold: threshold
      },
      create: {
        singletonKey: SettingsService.singletonKey,
        ...newRow,
        defaultLowStockThreshold: threshold
      },
      select: {
        defaultLowStockThreshold: true
      }
    });

    return {
      defaultLowStockThreshold: updated.defaultLowStockThreshold
    };
  }

  async getCodSettings(): Promise<{ isCodEnabled: boolean; mobileOtpSignupEnabled: boolean; reviewsEnabled: boolean; galleryEnabled: boolean; returnsEnabled: boolean; gstInvoicingEnabled: boolean; gstBillingEnabled: boolean; cancellationWindowHours: number; sellerState: string | null }> {
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: SettingsService.singletonKey },
      select: { isCodEnabled: true, mobileOtpSignupEnabled: true, reviewsEnabled: true, galleryEnabled: true, returnsEnabled: true, gstInvoicingEnabled: true, gstBillingEnabled: true, gstin: true, cancellationWindowHours: true, sellerState: true }
    }) as { isCodEnabled: boolean; mobileOtpSignupEnabled: boolean; reviewsEnabled: boolean; galleryEnabled: boolean; returnsEnabled: boolean; gstInvoicingEnabled: boolean | null; gstBillingEnabled: boolean | null; gstin: string | null; cancellationWindowHours: number; sellerState: string | null } | null;
    return {
      isCodEnabled: settings?.isCodEnabled ?? false,
      mobileOtpSignupEnabled: settings?.mobileOtpSignupEnabled ?? false,
      reviewsEnabled: settings?.reviewsEnabled ?? false,
      galleryEnabled: settings?.galleryEnabled ?? false,
      returnsEnabled: settings?.returnsEnabled ?? true,
      // Effective value: merchant toggle wins once set, else the env default.
      gstInvoicingEnabled: settings?.gstInvoicingEnabled ?? featureFlags.gstInvoicing,
      // Effective value: merchant toggle wins once set; auto default = on when a GSTIN is configured.
      gstBillingEnabled: settings?.gstBillingEnabled ?? Boolean((settings?.gstin ?? '').trim()),
      cancellationWindowHours: settings?.cancellationWindowHours ?? 24,
      sellerState: settings?.sellerState ?? null
    };
  }

  async updateCodSettings(input: { isCodEnabled?: boolean; mobileOtpSignupEnabled?: boolean; reviewsEnabled?: boolean; galleryEnabled?: boolean; returnsEnabled?: boolean; gstInvoicingEnabled?: boolean; gstBillingEnabled?: boolean; cancellationWindowHours?: number; sellerState?: string | null }): Promise<{ isCodEnabled: boolean; mobileOtpSignupEnabled: boolean; reviewsEnabled: boolean; galleryEnabled: boolean; returnsEnabled: boolean; gstInvoicingEnabled: boolean; gstBillingEnabled: boolean; cancellationWindowHours: number; sellerState: string | null }> {
    const updateData: Record<string, unknown> = {};
    if (input.isCodEnabled !== undefined) updateData['isCodEnabled'] = input.isCodEnabled;
    if (input.mobileOtpSignupEnabled !== undefined) updateData['mobileOtpSignupEnabled'] = input.mobileOtpSignupEnabled;
    if (input.reviewsEnabled !== undefined) updateData['reviewsEnabled'] = input.reviewsEnabled;
    if (input.galleryEnabled !== undefined) updateData['galleryEnabled'] = input.galleryEnabled;
    if (input.returnsEnabled !== undefined) updateData['returnsEnabled'] = input.returnsEnabled;
    if (input.gstInvoicingEnabled !== undefined) updateData['gstInvoicingEnabled'] = input.gstInvoicingEnabled;
    if (input.gstBillingEnabled !== undefined) updateData['gstBillingEnabled'] = input.gstBillingEnabled;
    if (input.cancellationWindowHours !== undefined) updateData['cancellationWindowHours'] = Math.max(1, Math.floor(input.cancellationWindowHours));
    if (input.sellerState !== undefined) updateData['sellerState'] = input.sellerState;
    const newRow = await newStoreSettingsDefaults(this.fastify.prisma);

    const updated = await this.fastify.prisma.storeSettings.upsert({
      where: { singletonKey: SettingsService.singletonKey },
      update: updateData,
      create: {
        singletonKey: SettingsService.singletonKey,
        ...newRow,
        defaultLowStockThreshold: 5,
        ...updateData
      },
      select: { isCodEnabled: true, mobileOtpSignupEnabled: true, reviewsEnabled: true, galleryEnabled: true, returnsEnabled: true, gstInvoicingEnabled: true, gstBillingEnabled: true, gstin: true, cancellationWindowHours: true, sellerState: true }
    }) as { isCodEnabled: boolean; mobileOtpSignupEnabled: boolean; reviewsEnabled: boolean; galleryEnabled: boolean; returnsEnabled: boolean; gstInvoicingEnabled: boolean | null; gstBillingEnabled: boolean | null; gstin: string | null; cancellationWindowHours: number; sellerState: string | null };
    return {
      isCodEnabled: updated.isCodEnabled ?? false,
      mobileOtpSignupEnabled: updated.mobileOtpSignupEnabled ?? false,
      reviewsEnabled: updated.reviewsEnabled ?? false,
      galleryEnabled: updated.galleryEnabled ?? false,
      returnsEnabled: updated.returnsEnabled ?? true,
      gstInvoicingEnabled: updated.gstInvoicingEnabled ?? featureFlags.gstInvoicing,
      gstBillingEnabled: updated.gstBillingEnabled ?? Boolean((updated.gstin ?? '').trim()),
      cancellationWindowHours: updated.cancellationWindowHours ?? 24,
      sellerState: updated.sellerState ?? null
    };
  }

  async getLocalDeliverySettings(): Promise<LocalDeliverySettingsResponse> {
    const settings = await resolveLocalDeliverySettings(this.fastify.prisma);
    return {
      enabled: settings.enabled,
      pincodes: settings.pincodes.map((entry) => ({ pincode: entry.pincode, feePaise: entry.feePaise ?? null })),
      defaultFeePaise: settings.defaultFeePaise,
      freeAbovePaise: settings.freeAbovePaise,
      estimatedDays: settings.estimatedDays
    };
  }

  async updateLocalDeliverySettings(
    input: UpdateLocalDeliverySettingsInput
  ): Promise<LocalDeliverySettingsResponse> {
    const updateData: Record<string, unknown> = {};
    if (input.enabled !== undefined) updateData['localDeliveryEnabled'] = input.enabled;
    if (input.pincodes !== undefined) {
      const seen = new Set<string>();
      const normalized: Array<{ pincode: string; feePaise: number | null }> = [];
      for (const entry of input.pincodes) {
        const pincode = entry.pincode.trim();
        if (!isValidLocalPincode(pincode)) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid pincode: ${pincode || '(empty)'}`, 400);
        }
        if (seen.has(pincode)) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Duplicate pincode: ${pincode}`, 400);
        }
        seen.add(pincode);
        const feePaise =
          entry.feePaise != null && Number.isFinite(entry.feePaise) && entry.feePaise >= 0
            ? Math.floor(entry.feePaise)
            : null;
        normalized.push({ pincode, feePaise });
      }
      updateData['localDeliveryPincodes'] = normalized;
    }
    if (input.defaultFeePaise !== undefined) {
      updateData['localDeliveryDefaultFeePaise'] = Math.max(0, Math.floor(input.defaultFeePaise));
    }
    if (input.freeAbovePaise !== undefined) {
      updateData['localDeliveryFreeAbovePaise'] =
        input.freeAbovePaise != null && input.freeAbovePaise > 0 ? Math.floor(input.freeAbovePaise) : null;
    }
    if (input.estimatedDays !== undefined) {
      updateData['localDeliveryEstimatedDays'] = Math.min(7, Math.max(1, Math.floor(input.estimatedDays)));
    }

    const newRow = await newStoreSettingsDefaults(this.fastify.prisma);
    const updated = (await this.fastify.prisma.storeSettings.upsert({
      where: { singletonKey: SettingsService.singletonKey },
      update: updateData,
      create: {
        singletonKey: SettingsService.singletonKey,
        ...newRow,
        defaultLowStockThreshold: 5,
        ...updateData
      },
      select: {
        localDeliveryEnabled: true,
        localDeliveryPincodes: true,
        localDeliveryDefaultFeePaise: true,
        localDeliveryFreeAbovePaise: true,
        localDeliveryEstimatedDays: true
      }
    })) as {
      localDeliveryEnabled?: boolean;
      localDeliveryPincodes?: unknown;
      localDeliveryDefaultFeePaise?: number;
      localDeliveryFreeAbovePaise?: number | null;
      localDeliveryEstimatedDays?: number;
    };
    return {
      enabled: updated.localDeliveryEnabled ?? false,
      pincodes: parseLocalDeliveryPincodes(updated.localDeliveryPincodes).map((entry) => ({
        pincode: entry.pincode,
        feePaise: entry.feePaise ?? null
      })),
      defaultFeePaise: updated.localDeliveryDefaultFeePaise ?? LOCAL_DELIVERY_DEFAULT_FEE_PAISE,
      freeAbovePaise: updated.localDeliveryFreeAbovePaise ?? null,
      estimatedDays: updated.localDeliveryEstimatedDays ?? LOCAL_DELIVERY_DEFAULT_ESTIMATED_DAYS
    };
  }

  async getBoxPresets(): Promise<BoxPresetsResponse> {
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: SettingsService.singletonKey },
      select: { boxPresets: true, packagingWeightGrams: true }
    });
    return {
      presets: parseBoxPresets(settings?.boxPresets),
      packagingWeightGrams: settings?.packagingWeightGrams ?? null
    };
  }

  async updateBoxPresets(input: {
    presets: BoxPreset[];
    packagingWeightGrams?: number | null;
  }): Promise<BoxPresetsResponse> {
    const newRow = await newStoreSettingsDefaults(this.fastify.prisma);
    // Only touch packagingWeightGrams when the client sent the field (undefined = leave as-is;
    // explicit null = clear back to automatic surface-area estimation).
    const packagingUpdate =
      input.packagingWeightGrams !== undefined
        ? { packagingWeightGrams: input.packagingWeightGrams }
        : {};
    const updated = await this.fastify.prisma.storeSettings.upsert({
      where: { singletonKey: SettingsService.singletonKey },
      update: { boxPresets: input.presets, ...packagingUpdate },
      create: {
        singletonKey: SettingsService.singletonKey,
        ...newRow,
        defaultLowStockThreshold: 5,
        boxPresets: input.presets,
        ...packagingUpdate
      },
      select: { boxPresets: true, packagingWeightGrams: true }
    });
    return {
      presets: parseBoxPresets(updated.boxPresets),
      packagingWeightGrams: updated.packagingWeightGrams ?? null
    };
  }

  async resolveDefaultLowStockThreshold(): Promise<number> {
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: SettingsService.singletonKey },
      select: { defaultLowStockThreshold: true }
    });
    return settings?.defaultLowStockThreshold ?? 5;
  }

  /**
   * Public storefront configuration — no auth required.
   * Returns only the fields the customer-facing UI needs to render correctly.
   * Never exposes sensitive fields (GSTIN, contact details, notification keys).
   */
  async getPublicStoreConfig(): Promise<{
    deliveryEnabled: boolean;
    isCodEnabled: boolean;
    minOrderValuePaise: number;
    selfDeliveryChargePaise: number;
    mobileOtpSignupEnabled: boolean;
    couponsEnabled: boolean;
    reviewsEnabled: boolean;
    galleryEnabled: boolean;
    returnsEnabled: boolean;
    wishlistEnabled: boolean;
    gstInvoicingEnabled: boolean;
    storeName: string | null;
    storeAddress: string | null;
    storeState: string | null;
    contactEmail: string | null;
    contactPhone: string | null;
    facebookUrl: string | null;
    instagramUrl: string | null;
    authChallenge: { required: boolean; provider: 'turnstile'; siteKey: string | null };
  }> {
    const [settings, couponsEnabled, deliveryEnabled] = await Promise.all([
      this.fastify.prisma.storeSettings.findUnique({
        where: { singletonKey: SettingsService.singletonKey },
        select: {
          isCodEnabled: true,
          minOrderValuePaise: true,
          selfDeliveryChargePaise: true,
          mobileOtpSignupEnabled: true,
          // Merchant reviews toggle (Admin → Settings) — drives storefront review UI.
          reviewsEnabled: true,
          // Merchant gallery toggle (Admin → Gallery) — gates the storefront /gallery route + nav.
          galleryEnabled: true,
          // Merchant returns toggle (Admin → Settings) — gates the whole return-request flow.
          returnsEnabled: true,
          // Merchant GST invoicing toggle (Admin → Settings) — null inherits the env default.
          gstInvoicingEnabled: true,
          // Public store identity/contact — merchant-editable in Admin → Settings → Store,
          // rendered in the storefront footer + contact surfaces.
          storeName: true,
          sellerAddress: true,
          sellerState: true,
          contactEmail: true,
          contactPhone: true,
          facebookUrl: true,
          instagramUrl: true
        }
      }),
      isStorefrontCouponsEnabled(this.fastify.prisma),
      isDeliveryEnabled(this.fastify.prisma, this.fastify.log)
    ]);
    return {
      // Ops delivery switch. While it is off, COD and customer returns are off too, whatever
      // the merchant toggles say: neither can ever complete for an order without delivery.
      deliveryEnabled,
      isCodEnabled: deliveryEnabled && (settings?.isCodEnabled ?? false),
      minOrderValuePaise: settings?.minOrderValuePaise ?? 0,
      // Reported only when it applies, so a storefront cannot add it on top of a courier rate.
      selfDeliveryChargePaise: deliveryEnabled ? 0 : (settings?.selfDeliveryChargePaise ?? 0),
      mobileOtpSignupEnabled: settings?.mobileOtpSignupEnabled ?? false,
      couponsEnabled,
      reviewsEnabled: settings?.reviewsEnabled ?? false,
      galleryEnabled: settings?.galleryEnabled ?? false,
      returnsEnabled: deliveryEnabled && (settings?.returnsEnabled ?? true),
      wishlistEnabled: featureFlags.wishlist,
      // Merchant toggle (Admin → Settings) wins once set; else inherit the env default.
      gstInvoicingEnabled:
        ((settings as { gstInvoicingEnabled?: boolean | null } | null)?.gstInvoicingEnabled) ??
        featureFlags.gstInvoicing,
      storeName: settings?.storeName ?? null,
      storeAddress: settings?.sellerAddress ?? null,
      storeState: settings?.sellerState ?? null,
      contactEmail: settings?.contactEmail ?? null,
      contactPhone: settings?.contactPhone ?? null,
      facebookUrl: settings?.facebookUrl ?? null,
      instagramUrl: settings?.instagramUrl ?? null,
      // Bot-challenge contract for the auth forms. The SERVER decides whether a
      // challenge is required, so the storefront cannot disagree with it — see
      // getTurnstileSiteKey() for why that mattered.
      authChallenge: {
        required: isTurnstileVerificationEnabled(),
        provider: 'turnstile' as const,
        siteKey: getTurnstileSiteKey()
      }
    };
  }
}
