export const errorDetailsSchema = {
  type: 'object',
  additionalProperties: false,
  // `kind`/`hintKey` are intentionally OPTIONAL: they are internal classification fields and are
  // stripped from 500 responses (generic body only — full detail is logged server-side). 4xx/503
  // responses keep sending them; the storefront branches on them only for 4xx flows (OTP hints).
  required: ['retryable', 'remediation'],
  properties: {
    kind: {
      type: 'string',
      enum: ['validation', 'auth', 'permission', 'business_rule', 'dependency', 'transient', 'internal'],
      maxLength: 40
    },
    hintKey: { type: 'string', maxLength: 120 },
    retryable: { type: 'boolean' },
    retryAfterSeconds: { anyOf: [{ type: 'number', minimum: 0, maximum: 86400 }, { type: 'null' }] },
    remediation: { type: 'string', maxLength: 300 },
    // Wrong ops code: how many tries are left. The code dialog shows it.
    attemptsRemaining: { type: 'integer', minimum: 0 },
    traceId: { type: 'string', maxLength: 64 },
    requestId: { type: 'string', maxLength: 64 },
    timestamp: { type: 'string', maxLength: 30 },
    fields: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['field', 'rule', 'message'],
        properties: {
          field: { type: 'string', maxLength: 200 },
          rule: { type: 'string', maxLength: 120 },
          message: { type: 'string', maxLength: 400 }
        }
      }
    },
    // LOCAL_DELIVERY_ONLY_UNAVAILABLE: the destination pincode, and the local-delivery-only
    // products that cannot reach it. The storefront renders `products` as the "remove these
    // items to continue" list, so both MUST be declared here — this schema is
    // additionalProperties:false, and anything unlisted is silently stripped on serialization.
    pincode: { type: 'string', maxLength: 6 },
    products: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['variantId', 'productName', 'variantName', 'sku'],
        properties: {
          variantId: { type: 'string', maxLength: 64 },
          productName: { type: 'string', maxLength: 300 },
          variantName: { type: 'string', maxLength: 300 },
          sku: { type: 'string', maxLength: 100 }
        }
      }
    },
    // INSUFFICIENT_STOCK at checkout: the cart line that is short, and how many can be ordered.
    productName: { type: 'string', maxLength: 300 },
    variantName: { type: 'string', maxLength: 300 },
    availableQuantity: { type: 'integer', minimum: 0 },
    // PRICE_CHANGED: the cart lines whose unit price moved. Empty when the total moved for
    // another reason (the coupon was removed, or the delivery charge changed).
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['variantId', 'previousPricePaise', 'currentPricePaise'],
        properties: {
          variantId: { type: 'string', maxLength: 64 },
          previousPricePaise: { type: 'integer', minimum: 0 },
          currentPricePaise: { type: 'integer', minimum: 0 }
        }
      }
    }
  }
} as const;

export const standardErrorResponseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['success', 'error'],
  properties: {
    success: { type: 'boolean' },
    error: {
      type: 'object',
      additionalProperties: false,
      required: ['code', 'message', 'statusCode', 'details'],
      properties: {
        code: { type: 'string', maxLength: 64 },
        message: { type: 'string', maxLength: 300 },
        statusCode: { type: 'integer', minimum: 400, maximum: 599 },
        details: errorDetailsSchema
      }
    }
  }
} as const;

export const standardAdminErrorResponses = {
  400: standardErrorResponseSchema,
  401: standardErrorResponseSchema,
  422: standardErrorResponseSchema,
  403: standardErrorResponseSchema,
  404: standardErrorResponseSchema,
  409: standardErrorResponseSchema,
  429: standardErrorResponseSchema,
  502: standardErrorResponseSchema,
  503: standardErrorResponseSchema,
  500: standardErrorResponseSchema
} as const;

export const standardErrorResponses = {
  400: standardErrorResponseSchema,
  401: standardErrorResponseSchema,
  422: standardErrorResponseSchema,
  403: standardErrorResponseSchema,
  404: standardErrorResponseSchema,
  409: standardErrorResponseSchema,
  429: standardErrorResponseSchema,
  502: standardErrorResponseSchema,
  503: standardErrorResponseSchema,
  500: standardErrorResponseSchema
} as const;
