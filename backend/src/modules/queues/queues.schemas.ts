import { standardAdminErrorResponses } from '@common/errors/error-response.schema';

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

export const opsQueuesUiSchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema
} as const;

export const opsQueuesDlqSummarySchema = {
  params: emptyParamsSchema,
  querystring: emptyQuerystringSchema,
  response: {
    200: {
      type: 'object',
      properties: {
        total: { type: 'number' },
        bySourceQueue: {
          type: 'object',
          additionalProperties: { type: 'number' }
        }
      },
      required: ['total', 'bySourceQueue'],
      additionalProperties: false
    },
    ...standardAdminErrorResponses
  }
} as const;

const jobText = (maxLength: number) => ({ type: 'string', maxLength }) as const;

export const opsQueuesDlqEntriesSchema = {
  params: emptyParamsSchema,
  querystring: {
    type: 'object',
    additionalProperties: false,
    properties: {
      page: { type: 'integer', minimum: 1, maximum: 1000, default: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 }
    }
  },
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: ['items', 'page', 'limit', 'total'],
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'sourceQueue', 'jobName', 'jobId', 'errorMessage', 'failedAt', 'status', 'note', 'orderNumber'],
            properties: {
              id: jobText(200),
              sourceQueue: jobText(120),
              jobName: jobText(200),
              jobId: jobText(300),
              errorMessage: jobText(500),
              failedAt: jobText(40),
              status: { type: 'string', enum: ['REPLAYABLE', 'IN_PROGRESS', 'DONE', 'GONE', 'NOT_ALLOWED'] },
              note: { type: ['string', 'null'], maxLength: 300 },
              orderNumber: { type: ['string', 'null'], maxLength: 100 }
            }
          }
        },
        page: { type: 'integer' },
        limit: { type: 'integer' },
        total: { type: 'integer' }
      }
    },
    ...standardAdminErrorResponses
  }
} as const;

export const opsQueuesDlqReplaySchema = {
  params: {
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: { id: { type: 'string', minLength: 1, maxLength: 200 } }
  },
  querystring: emptyQuerystringSchema,
  response: {
    200: {
      type: 'object',
      additionalProperties: false,
      required: ['replayed', 'sourceQueue', 'jobName', 'jobId'],
      properties: {
        replayed: { type: 'boolean' },
        sourceQueue: jobText(120),
        jobName: jobText(200),
        jobId: jobText(300)
      }
    },
    ...standardAdminErrorResponses
  }
} as const;
