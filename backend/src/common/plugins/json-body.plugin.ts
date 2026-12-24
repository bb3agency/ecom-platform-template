import type { FastifyInstance } from 'fastify';

/** Signatures are checked over the exact bytes, so these routes read the body themselves. */
const RAW_BODY_ROUTES = [
  '/api/v1/payments/webhook',
  '/api/v1/shipping/webhook',
  '/api/v1/notifications/webhook/meta-whatsapp'
];

function normalizeRoutePath(url: string): string {
  const rawPath = url.split('?')[0] ?? '';
  if (rawPath.length > 1 && rawPath.endsWith('/')) {
    return rawPath.slice(0, -1);
  }
  return rawPath;
}

/**
 * Reads `application/json` bodies: raw bytes for the provider webhooks, the parsed value for every
 * other route. An empty body counts as `{}`; one that is not JSON is answered with a 400.
 */
export function registerJsonBodyParser(fastify: FastifyInstance): void {
  fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, payload, done) => {
    if (RAW_BODY_ROUTES.includes(normalizeRoutePath(request.url))) {
      // Preserve the exact raw bytes for HMAC signature verification.
      // Converting to string and back risks subtle byte-level mismatches
      // that would cause Razorpay webhook signature validation to fail.
      done(null, payload);
      return;
    }

    const text = payload.toString('utf8').trim();
    let parsed: unknown = {};
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        done(Object.assign(error as SyntaxError, { statusCode: 400, code: 'FST_ERR_CTP_INVALID_JSON_BODY' }));
        return;
      }
    }
    done(null, parsed);
  });
}
