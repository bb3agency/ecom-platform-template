import { standardAdminErrorResponses, standardErrorResponses } from '@common/errors/error-response.schema';
import { SELF_DELIVERY_CHARGE_MAX_PAISE } from '@common/shipping/self-delivery';

// A request field that may be cleared must be declared as `type: ['integer', 'null']`, not
// `anyOf: [integer, null]`: request bodies are type-coerced, and with `anyOf` a null
// becomes 0 (or '') before the null branch is looked at.

const emptyParamsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {}
} as const;

const emptyQuerystringSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {}
} as const;

const shippingSettingsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['pickupPincode', 'minOrderValuePaise', 'selfDeliveryChargePaise', 'source', 'providerAvailability'],
  properties: {
    pickupPincode: { type: 'string', minLength: 6, maxLength: 6, pattern: '^[0-9]{6}$' },
    minOrderValuePaise: { type: 'integer', minimum: 0, maximum: 1000000000 },
    selfDeliveryChargePaise: { type: 'integer', minimum: 0 },
    source: { type: 'string', enum: ['database', 'environment', 'default'], maxLength: 20 },
    providerAvailability: {
      type: 'object',
      additionalProperties: false,
      required: ['delhiveryConfigured', 'shiprocketConfigured', 'hasAnyProvider'],
      properties: {
        delhiveryConfigured: { type: 'boolean' },
        shiprocketConfigured: { type: 'boolean' },
        hasAnyProvider: { type: 'boolean' }
      }
    }
  }
} as const;

const storeProfileSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['storeName', 'websiteUrl', 'logoUrl', 'hasUploadedLogo', 'contactEmail', 'contactPhone', 'gstin', 'fssaiNumber', 'sellerLegalName', 'sellerAddress', 'sellerState'],
  properties: {
    storeName: { anyOf: [{ type: 'string', maxLength: 150 }, { type: 'null' }] },
    websiteUrl: { anyOf: [{ type: 'string', maxLength: 1000 }, { type: 'null' }] },
    logoUrl: { anyOf: [{ type: 'string', maxLength: 1000 }, { type: 'null' }] },
    hasUploadedLogo: { type: 'boolean' },
    contactEmail: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] },
    contactPhone: { anyOf: [{ type: 'string', maxLength: 30 }, { type: 'null' }] },
    gstin: { anyOf: [{ type: 'string', maxLength: 30 }, { type: 'null' }] },
    fssaiNumber: { anyOf: [{ type: 'string', maxLength: 30 }, { type: 'null' }] },
    sellerLegalName: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] },
    sellerAddress: { anyOf: [{ type: 'string', maxLength: 500 }, { type: 'null' }] },
    sellerState: { anyOf: [{ type: 'string', maxLength: 100 }, { type: 'null' }] },
    facebookUrl: { anyOf: [{ type: 'string', maxLength: 1000 }, { type: 'null' }] },
    instagramUrl: { anyOf: [{ type: 'string', maxLength: 1000 }, { type: 'null' }] }
  }
} as const;

const notificationSettingsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['emailEnabled', 'smsEnabled', 'whatsappEnabled', 'primaryChannels', 'smsTemplates', 'providerAvailability'],
  properties: {
    emailEnabled: { type: 'boolean' },
    smsEnabled: { type: 'boolean' },
    whatsappEnabled: { type: 'boolean' },
    primaryChannels: {
      type: 'object',
      additionalProperties: {
        anyOf: [
          { type: 'string', enum: ['EMAIL', 'SMS', 'WHATSAPP'] },
          {
            type: 'array',
            items: { type: 'string', enum: ['EMAIL', 'SMS', 'WHATSAPP'] },
            maxItems: 3
          }
        ]
      },
      maxProperties: 100
    },
    smsTemplates: {
      type: 'object',
      additionalProperties: { type: 'string', maxLength: 320 },
      maxProperties: 50
    },
    /**
     * Ops-layer provider availability. Read-only for admin layer.
     * Computed from resolveNotificationRuntimeConfig() — boolean flags only,
     * no API key values are exposed.
     */
    providerAvailability: {
      type: 'object',
      additionalProperties: false,
      required: ['emailProvisioned', 'smsProvisioned', 'whatsappProvisioned', 'otpWhatsappEnabled', 'smsProvider'],
      properties: {
        emailProvisioned: { type: 'boolean' },
        smsProvisioned: { type: 'boolean' },
        whatsappProvisioned: { type: 'boolean' },
        otpWhatsappEnabled: { type: 'boolean' },
        smsProvider: {
          anyOf: [
            { type: 'string', enum: ['msg91', 'fast2sms', 'noop'] },
            { type: 'null' }
          ]
        }
      }
    }
  }
} as const;

const inventorySettingsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['defaultLowStockThreshold'],
  properties: {
    defaultLowStockThreshold: { type: 'integer', minimum: 0, maximum: 1000000 }
  }
} as const;

export const getShippingSettingsSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  response: {
    200: shippingSettingsSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const updateShippingSettingsSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  body: {
    type: 'object',
    additionalProperties: false,
    minProperties: 1,
    // Leave a key out to keep its saved value.
    properties: {
      pickupPincode: { type: 'string', minLength: 6, maxLength: 6, pattern: '^[0-9]{6}$' },
      minOrderValuePaise: { type: 'integer', minimum: 0, maximum: 1000000000 },
      selfDeliveryChargePaise: {
        type: 'integer',
        minimum: 0,
        maximum: SELF_DELIVERY_CHARGE_MAX_PAISE,
        description: 'Flat delivery charge per order while the ops delivery switch is off.'
      }
    }
  },
  response: {
    200: shippingSettingsSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const serveStoreLogoSchema = {
  params: emptyParamsSchema,
  querystring: {
    type: 'object',
    additionalProperties: false,
    properties: {
      // Cache-buster set by the admin panel after an upload; ignored server-side.
      v: { type: 'string', maxLength: 40 }
    }
  },
  response: {
    200: { type: 'string', contentEncoding: 'binary', contentMediaType: 'image/*' },
    ...standardErrorResponses
  }
} as const;

const storeLogoStateSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['hasUploadedLogo'],
  properties: {
    hasUploadedLogo: { type: 'boolean' }
  }
} as const;

// Multipart upload — no JSON body schema (fastify-multipart streams the parts).
export const uploadStoreLogoSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  response: {
    200: storeLogoStateSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const deleteStoreLogoSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  response: {
    200: storeLogoStateSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const getStoreProfileSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  response: {
    200: storeProfileSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const updateStoreProfileSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  body: {
    type: 'object',
    additionalProperties: false,
    minProperties: 1,
    properties: {
      // Null (or an empty string) clears a field; leave a field out to keep it.
      // The service checks the form of the GSTIN, FSSAI number, phone and links.
      storeName: { type: ['string', 'null'], maxLength: 150 },
      websiteUrl: { type: ['string', 'null'], maxLength: 1000 },
      logoUrl: { type: ['string', 'null'], maxLength: 1000 },
      contactEmail: { type: ['string', 'null'], format: 'email', maxLength: 200 },
      contactPhone: { type: ['string', 'null'], maxLength: 30 },
      gstin: { type: ['string', 'null'], maxLength: 30 },
      fssaiNumber: { type: ['string', 'null'], maxLength: 30 },
      sellerLegalName: { type: ['string', 'null'], maxLength: 200 },
      sellerAddress: { type: ['string', 'null'], maxLength: 500 },
      sellerState: { type: ['string', 'null'], maxLength: 100 },
      facebookUrl: { type: ['string', 'null'], maxLength: 1000 },
      instagramUrl: { type: ['string', 'null'], maxLength: 1000 }
    }
  },
  response: {
    200: storeProfileSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const getNotificationSettingsSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  response: {
    200: notificationSettingsSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const updateNotificationSettingsSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  body: {
    type: 'object',
    additionalProperties: false,
    minProperties: 1,
    properties: {
      emailEnabled: { type: 'boolean' },
      smsEnabled: { type: 'boolean' },
      whatsappEnabled: { type: 'boolean' },
      primaryChannels: {
        type: 'object',
        additionalProperties: {
          anyOf: [
            { type: 'string', enum: ['EMAIL', 'SMS', 'WHATSAPP'] },
            {
              type: 'array',
              items: { type: 'string', enum: ['EMAIL', 'SMS', 'WHATSAPP'] },
              maxItems: 3
            }
          ]
        },
        maxProperties: 100
      },
      smsTemplates: {
        type: 'object',
        additionalProperties: { type: 'string', maxLength: 320 },
        maxProperties: 50
      }
    }
  },
  response: {
    200: notificationSettingsSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const getInventorySettingsSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  response: {
    200: inventorySettingsSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const updateInventorySettingsSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['defaultLowStockThreshold'],
    properties: {
      defaultLowStockThreshold: { type: 'integer', minimum: 0, maximum: 1000000 }
    }
  },
  response: {
    200: inventorySettingsSchema,
    ...standardAdminErrorResponses
  }
} as const;

const codSettingsShape = {
  type: 'object',
  additionalProperties: false,
  required: ['isCodEnabled', 'cancellationWindowHours', 'mobileOtpSignupEnabled', 'reviewsEnabled', 'galleryEnabled', 'returnsEnabled', 'gstInvoicingEnabled', 'gstBillingEnabled'],
  properties: {
    isCodEnabled: { type: 'boolean' },
    mobileOtpSignupEnabled: { type: 'boolean' },
    reviewsEnabled: { type: 'boolean' },
    galleryEnabled: { type: 'boolean' },
    returnsEnabled: { type: 'boolean' },
    gstInvoicingEnabled: { type: 'boolean' },
    gstBillingEnabled: { type: 'boolean' },
    cancellationWindowHours: { type: 'integer', minimum: 1 },
    sellerState: { anyOf: [{ type: 'string', maxLength: 100 }, { type: 'null' }] }
  }
} as const;

export const getCodSettingsSchema = {
  tags: ['admin', 'settings'],
  summary: 'Get COD and cancellation settings',
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  response: {
    200: codSettingsShape,
    ...standardAdminErrorResponses
  }
} as const;

export const updateCodSettingsSchema = {
  tags: ['admin', 'settings'],
  summary: 'Update COD and cancellation settings',
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      isCodEnabled: { type: 'boolean' },
      mobileOtpSignupEnabled: { type: 'boolean' },
      reviewsEnabled: { type: 'boolean' },
      galleryEnabled: { type: 'boolean' },
      returnsEnabled: { type: 'boolean' },
      gstInvoicingEnabled: { type: 'boolean' },
      gstBillingEnabled: { type: 'boolean' },
      cancellationWindowHours: { type: 'integer', minimum: 1, maximum: 720 },
      sellerState: { type: ['string', 'null'], maxLength: 100 }
    }
  },
  response: {
    200: codSettingsShape,
    ...standardAdminErrorResponses
  }
} as const;

const boxPresetItemSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'lengthCm', 'widthCm', 'heightCm'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 80 },
    lengthCm: { type: 'integer', minimum: 1, maximum: 10000 },
    widthCm: { type: 'integer', minimum: 1, maximum: 10000 },
    heightCm: { type: 'integer', minimum: 1, maximum: 10000 },
    // Weight of the EMPTY carton + packing material (grams). Optional — when absent,
    // packaging weight falls back to the store override or the surface-area estimate.
    boxWeightGrams: { type: 'integer', minimum: 1, maximum: 100000 }
  }
} as const;

const boxPresetsResponseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['presets', 'packagingWeightGrams'],
  properties: {
    presets: {
      type: 'array',
      items: boxPresetItemSchema,
      maxItems: 20
    },
    // Flat packaging-weight override (grams). Null = automatic surface-area estimate.
    packagingWeightGrams: { anyOf: [{ type: 'integer', minimum: 1, maximum: 100000 }, { type: 'null' }] }
  }
} as const;

const localDeliveryPincodeEntrySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['pincode'],
  properties: {
    pincode: { type: 'string', minLength: 6, maxLength: 6, pattern: '^[1-9][0-9]{5}$' },
    // Per-pincode fee in paise; null/absent → store default fee applies.
    feePaise: { type: ['integer', 'null'], minimum: 0, maximum: 10000000 }
  }
} as const;

const localDeliverySettingsResponseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['enabled', 'pincodes', 'defaultFeePaise', 'freeAbovePaise', 'estimatedDays'],
  properties: {
    enabled: { type: 'boolean' },
    pincodes: { type: 'array', items: localDeliveryPincodeEntrySchema, maxItems: 500 },
    defaultFeePaise: { type: 'integer', minimum: 0 },
    freeAbovePaise: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
    estimatedDays: { type: 'integer', minimum: 1, maximum: 7 }
  }
} as const;

export const getLocalDeliverySettingsSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  response: {
    200: localDeliverySettingsResponseSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const updateLocalDeliverySettingsSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      enabled: { type: 'boolean' },
      pincodes: { type: 'array', items: localDeliveryPincodeEntrySchema, maxItems: 500 },
      defaultFeePaise: { type: 'integer', minimum: 0, maximum: 10000000 },
      // Omit to leave unchanged; null to disable the free-above threshold.
      freeAbovePaise: { type: ['integer', 'null'], minimum: 1, maximum: 100000000 },
      estimatedDays: { type: 'integer', minimum: 1, maximum: 7 }
    }
  },
  response: {
    200: localDeliverySettingsResponseSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const getBoxPresetsSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  response: {
    200: boxPresetsResponseSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const updateBoxPresetsSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['presets'],
    properties: {
      presets: {
        type: 'array',
        items: boxPresetItemSchema,
        maxItems: 20
      },
      // Omit to leave unchanged; send null to clear back to automatic estimation.
      packagingWeightGrams: { type: ['integer', 'null'], minimum: 1, maximum: 100000 }
    }
  },
  response: {
    200: boxPresetsResponseSchema,
    ...standardAdminErrorResponses
  }
} as const;

/**
 * Public storefront config — no auth required.
 * Exposes only the storefront-relevant subset of StoreSettings that customer
 * UI needs to render correctly (COD availability, minimum order enforcement).
 * Never exposes sensitive fields (GSTIN, contact details, notification keys).
 */
export const getPublicStoreConfigSchema = {
  tags: ['storefront', 'settings'],
  summary: 'Public storefront configuration (COD, minimum order value)',
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: [
        'deliveryEnabled',
        'isCodEnabled',
        'minOrderValuePaise',
        'selfDeliveryChargePaise',
        'mobileOtpSignupEnabled',
        'couponsEnabled',
        'reviewsEnabled',
        'galleryEnabled',
        'returnsEnabled',
        'wishlistEnabled',
        'gstInvoicingEnabled',
        'authChallenge'
      ],
      properties: {
        deliveryEnabled: {
          type: 'boolean',
          description:
            'Ops delivery switch, for NEW checkouts. While false, isCodEnabled and returnsEnabled are false too. Existing orders follow their own `deliveryEnabled` field.'
        },
        isCodEnabled: { type: 'boolean' },
        minOrderValuePaise: { type: 'integer', minimum: 0 },
        selfDeliveryChargePaise: {
          type: 'integer',
          minimum: 0,
          description:
            "The merchant's flat delivery charge per order. Only applies while deliveryEnabled is false; always 0 while it is true."
        },
        mobileOtpSignupEnabled: { type: 'boolean' },
        couponsEnabled: {
          type: 'boolean',
          description: 'Mirrors StoreSettings.couponsEnabled — toggled in Admin → Coupons.'
        },
        reviewsEnabled: { type: 'boolean' },
        galleryEnabled: {
          type: 'boolean',
          description: 'Merchant gallery toggle — gates the storefront /gallery route + nav link.'
        },
        returnsEnabled: {
          type: 'boolean',
          description: 'Merchant returns toggle — gates the customer return-request flow.'
        },
        wishlistEnabled: { type: 'boolean' },
        gstInvoicingEnabled: { type: 'boolean' },
        storeName: { type: ['string', 'null'] },
        storeAddress: { type: ['string', 'null'] },
        storeState: { type: ['string', 'null'] },
        contactEmail: { type: ['string', 'null'] },
        contactPhone: { type: ['string', 'null'] },
        facebookUrl: { type: ['string', 'null'] },
        instagramUrl: { type: ['string', 'null'] },
        authChallenge: {
          type: 'object',
          additionalProperties: false,
          required: ['required', 'provider', 'siteKey'],
          description:
            'Bot-challenge contract for the auth forms. `required` mirrors backend enforcement, so the storefront never has to guess from its own build-time env — a mismatch there is a silent total auth outage. `siteKey` is the PUBLIC Turnstile key (null when the backend does not publish one; the storefront then falls back to NEXT_PUBLIC_TURNSTILE_SITE_KEY).',
          properties: {
            required: { type: 'boolean' },
            provider: { type: 'string', enum: ['turnstile'] },
            siteKey: { type: ['string', 'null'] }
          }
        }
      }
    }
  }
} as const;
