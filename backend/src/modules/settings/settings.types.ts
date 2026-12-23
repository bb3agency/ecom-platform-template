/** An omitted key keeps its saved value. */
export type UpdateShippingSettingsInput = {
  pickupPincode?: string;
  minOrderValuePaise?: number;
  selfDeliveryChargePaise?: number;
};

export type ShippingProviderAvailability = {
  delhiveryConfigured: boolean;
  shiprocketConfigured: boolean;
  hasAnyProvider: boolean;
};

export type ShippingSettingsResponse = {
  pickupPincode: string;
  minOrderValuePaise: number;
  /** Flat charge per order while the ops delivery switch is off; 0 = none. */
  selfDeliveryChargePaise: number;
  source: 'database' | 'environment' | 'default';
  providerAvailability: ShippingProviderAvailability;
};

export type StoreProfileResponse = {
  storeName: string | null;
  websiteUrl: string | null;
  logoUrl: string | null;
  /** True when a logo file has been uploaded (stored in-row; wins over logoUrl). */
  hasUploadedLogo: boolean;
  contactEmail: string | null;
  contactPhone: string | null;
  gstin: string | null;
  fssaiNumber: string | null;
  sellerLegalName: string | null;
  sellerAddress: string | null;
  sellerState: string | null;
  facebookUrl: string | null;
  instagramUrl: string | null;
};

/** Undefined keeps a field; null or an empty string clears it. */
export type UpdateStoreProfileInput = {
  storeName?: string | null;
  websiteUrl?: string | null;
  logoUrl?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  gstin?: string | null;
  fssaiNumber?: string | null;
  sellerLegalName?: string | null;
  sellerAddress?: string | null;
  sellerState?: string | null;
  facebookUrl?: string | null;
  instagramUrl?: string | null;
};

/**
 * Ops-layer provider provisioning status.
 * Computed from NOTIFY_*_ENABLED flags + presence of provider API keys
 * resolved through resolveNotificationRuntimeConfig() (env + OpsConfigSecret overlay).
 * Booleans only — no key values exposed to admin layer.
 */
export type ProviderAvailability = {
  /** true = NOTIFY_EMAIL_ENABLED is true AND RESEND_API_KEY is set */
  emailProvisioned: boolean;
  /** true = NOTIFY_SMS_ENABLED is true AND the active SMS provider's key is set */
  smsProvisioned: boolean;
  /** true = NOTIFY_WHATSAPP_ENABLED is true AND META_WHATSAPP_* keys are set */
  whatsappProvisioned: boolean;
  /** true = OTP_WHATSAPP_ENABLED is on: signup/login OTP is ALSO sent over WhatsApp (in addition to the primary channel) */
  otpWhatsappEnabled: boolean;
  /** Which SMS provider is active when smsProvisioned=true; null if not provisioned */
  smsProvider: 'msg91' | 'fast2sms' | 'noop' | null;
};

export type NotificationSettingsResponse = {
  emailEnabled: boolean;
  smsEnabled: boolean;
  whatsappEnabled: boolean;
  /** Per-template SET of delivery channels (multi-channel). A notification fans out to all of them. */
  primaryChannels: Record<string, PrimaryNotificationChannel[]>;
  smsTemplates: Record<string, string>;
  /** Ops-layer provider availability. Read-only for admin; mutated only via /ops/config. */
  providerAvailability: ProviderAvailability;
};

export type NotificationFlags = Pick<NotificationSettingsResponse, 'emailEnabled' | 'smsEnabled' | 'whatsappEnabled'>;

export type UpdateNotificationSettingsInput = {
  emailEnabled?: boolean;
  smsEnabled?: boolean;
  whatsappEnabled?: boolean;
  /** Accepts a single channel (legacy) or an array (multi-channel) per template. */
  primaryChannels?: Record<string, PrimaryNotificationChannel | PrimaryNotificationChannel[]>;
  smsTemplates?: Record<string, string>;
};

export type PrimaryNotificationChannel = 'EMAIL' | 'SMS' | 'WHATSAPP';

export type InventorySettingsResponse = {
  defaultLowStockThreshold: number;
};

export type UpdateInventorySettingsInput = {
  defaultLowStockThreshold: number;
};

export type LocalDeliveryPincodeEntry = {
  pincode: string;
  /** Per-pincode fee in paise; null = store default fee applies. */
  feePaise: number | null;
};

export type LocalDeliverySettingsResponse = {
  enabled: boolean;
  pincodes: LocalDeliveryPincodeEntry[];
  defaultFeePaise: number;
  freeAbovePaise: number | null;
  estimatedDays: number;
};

export type UpdateLocalDeliverySettingsInput = {
  enabled?: boolean;
  pincodes?: Array<{ pincode: string; feePaise?: number | null }>;
  defaultFeePaise?: number;
  freeAbovePaise?: number | null;
  estimatedDays?: number;
};

export type BoxPreset = {
  name: string;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  /** Weight of the empty carton + packing material (grams), weighed by the merchant. */
  boxWeightGrams?: number;
};

export type BoxPresetsResponse = {
  presets: BoxPreset[];
  /**
   * Flat packaging-weight override in grams applied when the selected box has no
   * `boxWeightGrams`. Null = automatic surface-area estimate.
   */
  packagingWeightGrams: number | null;
};
