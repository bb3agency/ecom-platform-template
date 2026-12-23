import { standardAdminErrorResponses } from '@common/errors/error-response.schema';

const inventoryItemSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'variantId', 'quantity', 'lowStockThreshold', 'lowStockAlerted', 'variant'],
  properties: {
    id: { type: 'string', maxLength: 64 },
    variantId: { type: 'string', maxLength: 64 },
    quantity: { type: 'integer', minimum: 0, maximum: 1000000000 },
    reservedQuantity: { type: 'integer', minimum: 0, maximum: 1000000000 },
    availableQuantity: { type: 'integer', minimum: 0, maximum: 1000000000 },
    lowStockThreshold: { type: 'integer', minimum: 0, maximum: 1000000 },
    lowStockAlerted: { type: 'boolean' },
    variant: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'name', 'sku', 'product'],
      properties: {
        id: { type: 'string', maxLength: 64 },
        name: { type: 'string', maxLength: 100 },
        sku: { type: 'string', maxLength: 100 },
        product: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'name', 'slug'],
          properties: {
            id: { type: 'string', maxLength: 64 },
            name: { type: 'string', maxLength: 200 },
            slug: { type: 'string', maxLength: 200 }
          }
        }
      }
    }
  }
} as const;

const paginationMetaSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['page', 'limit', 'total', 'totalPages'],
  properties: {
    page: { type: 'integer', minimum: 1, maximum: 100000 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
    total: { type: 'integer', minimum: 0, maximum: 1000000000 },
    totalPages: { type: 'integer', minimum: 0, maximum: 1000000000 }
  }
} as const;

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

export const listInventorySchema = {
  params: emptyParamsSchema,
  querystring: {
    type: 'object',
    additionalProperties: false,
    properties: {
      page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
      // Optional, additive. Reservation-aware: `out` = available <= 0,
      // `low` = 0 < available <= lowStockThreshold. Same rule as the low-stock list.
      stock: { type: 'string', enum: ['out', 'low'], maxLength: 8 }
    }
  },
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: ['items', 'meta'],
      properties: {
        items: { type: 'array', items: inventoryItemSchema },
        meta: paginationMetaSchema
      }
    },
    ...standardAdminErrorResponses
  }
} as const;

// Paginated since core 0.5.9: the previous bare-array response read the WHOLE inventory
// table (with nested variant + product) on every call.
export const lowStockSchema = {
  params: emptyParamsSchema,
  querystring: {
    type: 'object',
    additionalProperties: false,
    properties: {
      page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
    }
  },
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: ['items', 'meta'],
      properties: {
        items: { type: 'array', items: inventoryItemSchema },
        meta: paginationMetaSchema
      }
    },
    ...standardAdminErrorResponses
  }
} as const;

export const adminBulkUpdateInventorySchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['updates'],
    properties: {
      updates: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: {
          type: 'object',
          additionalProperties: false,
          // The variant is named by its ID or by its SKU: exactly one of the two.
          oneOf: [{ required: ['variantId'] }, { required: ['sku'] }],
          minProperties: 2,
          properties: {
            variantId: { type: 'string', maxLength: 64 },
            sku: { type: 'string', minLength: 1, maxLength: 100 },
            quantity: { type: 'integer', minimum: 0, maximum: 1000000000 },
            lowStockThreshold: { type: 'integer', minimum: 0, maximum: 1000000 }
          }
        }
      },
      reason: { type: 'string', maxLength: 500 }
    }
  },
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: ['updated', 'failed', 'batchId'],
      properties: {
        updated: { type: 'integer', minimum: 0 },
        // The unknown variants, each by the ID or SKU that was sent.
        failed: { type: 'array', items: { type: 'string', maxLength: 100 } },
        // Groups every movement of this run; find the batch via variant history.
        batchId: { type: 'string', maxLength: 64 }
      }
    },
    ...standardAdminErrorResponses
  }
} as const;

export const updateInventorySchema = {
  params: {
    type: 'object',
    additionalProperties: false,
    required: ['variantId'],
    properties: {
      variantId: { type: 'string', maxLength: 64 }
    }
  },
  querystring: emptyQuerystringSchema,
  body: {
    type: 'object',
    additionalProperties: false,
    minProperties: 1,
    properties: {
      quantity: { type: 'integer', minimum: 0, maximum: 1000000000 },
      // Optional: the quantity the operator was looking at. Answered with 409 when it changed.
      expectedQuantity: { type: 'integer', minimum: 0, maximum: 1000000000 },
      lowStockThreshold: { type: 'integer', minimum: 0, maximum: 1000000 },
      // Optional operator note recorded on the movement ledger row.
      reason: { type: 'string', maxLength: 500 }
    }
  },
  response: {
    200: inventoryItemSchema,
    ...standardAdminErrorResponses
  }
} as const;

export const adminInventoryHistorySchema = {
  tags: ['admin', 'inventory'],
  summary: 'Get stock adjustment history for a variant',
  params: {
    type: 'object',
    additionalProperties: false,
    required: ['variantId'],
    properties: {
      variantId: { type: 'string', maxLength: 64 }
    }
  },
  querystring: {
    type: 'object',
    additionalProperties: false,
    properties: {
      page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
    }
  },
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: ['variantId', 'total', 'page', 'limit', 'items'],
      properties: {
        variantId: { type: 'string' },
        total: { type: 'integer' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'type', 'delta', 'quantityBefore', 'quantityAfter', 'actorType', 'createdAt'],
            properties: {
              id: { type: 'string' },
              type: { type: 'string', maxLength: 32 },
              delta: { type: 'integer' },
              // Null only for rows written before the movement ledger existed.
              quantityBefore: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
              quantityAfter: { type: 'integer' },
              reason: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              actorType: { type: 'string', maxLength: 32 },
              adminUserId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              actorLabel: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              orderId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              returnRequestId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              batchId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              createdAt: { type: 'string' }
            }
          }
        }
      }
    },
    ...standardAdminErrorResponses
  }
} as const;

