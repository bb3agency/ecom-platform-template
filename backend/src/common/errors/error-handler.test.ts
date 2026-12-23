import { Prisma } from '@prisma/client';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as metricsModule from '@common/observability/metrics';

import { ResendAdapter } from '@modules/notifications/adapters/resend.adapter';
import * as alerts from '@modules/notifications/notification-failure-alert';
import { AppError } from './app-error';
import { ERROR_CODES } from './error-codes';
import { registerGlobalErrorHandler } from './error-handler';
import { invalidateLoadShedProcessCache, loadShedGuard } from '@common/reliability/load-shed.guard';
import { standardErrorResponses } from './error-response.schema';

describe('global error handler', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('sends the remaining tries of a wrong ops code to the client', async () => {
    const app = Fastify();
    await registerGlobalErrorHandler(app);
    app.get('/ops', { schema: { response: standardErrorResponses } }, async () => {
      throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid OTP code', 401, {
        kind: 'auth',
        hintKey: 'ops_otp_invalid',
        attemptsRemaining: 2,
        retryable: true
      });
    });
    const response = await app.inject({ url: '/ops' });
    expect(response.json().error.details).toMatchObject({ hintKey: 'ops_otp_invalid', attemptsRemaining: 2 });
    await app.close();
  });

  it('keeps LOCAL_DELIVERY_ONLY_UNAVAILABLE details through response-schema serialization', async () => {
    // Regression guard: errorDetailsSchema is additionalProperties:false, so any detail field
    // that is not declared there is SILENTLY stripped when a route attaches the standard error
    // responses. The storefront renders `products` as the "remove these items" list, so losing
    // it would leave the customer with an empty, useless modal.
    const app = Fastify();
    await registerGlobalErrorHandler(app);

    app.get(
      '/api/v1/cart/delivery-rates',
      { schema: { response: { ...standardErrorResponses } } },
      async () => {
        throw new AppError(
          ERROR_CODES.LOCAL_DELIVERY_ONLY_UNAVAILABLE,
          'Some items are local delivery only',
          422,
          {
            pincode: '999999',
            products: [
              {
                variantId: 'v1',
                productName: 'Fresh Greens',
                variantName: 'Default',
                sku: 'SKU-1'
              }
            ]
          }
        );
      }
    );

    const response = await app.inject({ method: 'GET', url: '/api/v1/cart/delivery-rates' });

    expect(response.statusCode).toBe(422);
    const body = response.json() as {
      error: {
        code: string;
        details: { pincode: string; products: Array<{ productName: string; sku: string }> };
      };
    };
    expect(body.error.code).toBe(ERROR_CODES.LOCAL_DELIVERY_ONLY_UNAVAILABLE);
    expect(body.error.details.pincode).toBe('999999');
    expect(body.error.details.products).toHaveLength(1);
    expect(body.error.details.products[0]?.productName).toBe('Fresh Greens');

    await app.close();
  });

  it('maps AppError responses and sets Retry-After for 429', async () => {
    const recordCheckoutPathSpy = vi.spyOn(metricsModule, 'recordCheckoutPath').mockReturnValue(undefined);

    const app = Fastify();
    await registerGlobalErrorHandler(app);

    app.get('/api/v1/orders', async () => {
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Too many attempts', 429, {
        retryAfterSeconds: 12
      });
    });

    const response = await app.inject({ method: 'GET', url: '/api/v1/orders' });

    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('12');
    const body = response.json() as { error: { code: string; details: { retryAfterSeconds: number } } };
    expect(body.error.code).toBe(ERROR_CODES.RATE_LIMIT_EXCEEDED);
    expect(body.error.details.retryAfterSeconds).toBe(12);
    expect(recordCheckoutPathSpy).toHaveBeenCalledWith('/api/v1/orders', 'failure');

    await app.close();
  });

  it('maps schema validation failures to VALIDATION_ERROR', async () => {
    const app = Fastify();
    await registerGlobalErrorHandler(app);

    app.post(
      '/api/v1/test-validation',
      {
        schema: {
          body: {
            type: 'object',
            required: ['name'],
            additionalProperties: false,
            properties: {
              name: { type: 'string' }
            }
          }
        }
      },
      async () => ({ ok: true })
    );

    const response = await app.inject({ method: 'POST', url: '/api/v1/test-validation', payload: {} });

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
    expect(body.error.message).toBe('Request validation failed');

    await app.close();
  });

  it('maps unexpected errors to a GENERIC 500 with no internal classification fields', async () => {
    const app = Fastify();
    await registerGlobalErrorHandler(app);

    app.get('/api/v1/unexpected', async () => {
      throw new Error('boom: db password xyz leaked in message');
    });

    const response = await app.inject({ method: 'GET', url: '/api/v1/unexpected' });

    expect(response.statusCode).toBe(500);
    const body = response.json() as {
      error: { code: string; message: string; details: Record<string, unknown> };
    };
    expect(body.error.code).toBe(ERROR_CODES.INTERNAL_ERROR);
    // Generic body only — never the throw-site message.
    expect(body.error.message).toBe('Something went wrong. Please try again later.');
    expect(body.error.message).not.toContain('boom');
    // Internal classification fields are logged server-side, never sent to callers.
    expect(body.error.details).not.toHaveProperty('kind');
    expect(body.error.details).not.toHaveProperty('hintKey');
    expect(body.error.details).toMatchObject({ retryable: true });

    await app.close();
  });

  it('sanitizes 500-class AppErrors: generic body to callers, full detail logged server-side', async () => {
    const app = Fastify();
    const logged: unknown[] = [];
    await registerGlobalErrorHandler(app);
    app.log.error = ((obj: unknown, msg?: string) => {
      logged.push({ obj, msg });
    }) as typeof app.log.error;

    app.get('/api/v1/internal-app-error', async () => {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Razorpay secret rejected: key rzp_live_abc', 500, {
        kind: 'dependency',
        hintKey: 'razorpay_auth_failed',
        provider: 'razorpay'
      });
    });

    const response = await app.inject({ method: 'GET', url: '/api/v1/internal-app-error' });

    expect(response.statusCode).toBe(500);
    const body = response.json() as {
      error: { code: string; message: string; details: Record<string, unknown> };
    };
    expect(body.error.code).toBe(ERROR_CODES.INTERNAL_ERROR);
    expect(body.error.message).toBe('Something went wrong. Please try again later.');
    // Neither the throw-site message nor ANY of its details may reach the caller.
    expect(JSON.stringify(body)).not.toContain('Razorpay');
    expect(body.error.details).not.toHaveProperty('kind');
    expect(body.error.details).not.toHaveProperty('hintKey');
    expect(body.error.details).not.toHaveProperty('provider');
    // The full detail IS logged server-side.
    expect(JSON.stringify(logged)).toContain('razorpay_auth_failed');

    await app.close();
  });

  it('sanitizes 502s: keeps the crafted message but drops kind/hintKey and details spread', async () => {
    const app = Fastify();
    await registerGlobalErrorHandler(app);

    app.get('/api/v1/upstream-502', async () => {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Unable to initiate payment order', 502, {
        kind: 'dependency',
        hintKey: 'razorpay_down',
        providerResponse: { secret: 'raw-provider-dump' }
      });
    });

    const response = await app.inject({ method: 'GET', url: '/api/v1/upstream-502' });

    expect(response.statusCode).toBe(502);
    const body = response.json() as {
      error: { message: string; details: Record<string, unknown> };
    };
    // In-house crafted message is kept (useful to callers, contains nothing internal)…
    expect(body.error.message).toBe('Unable to initiate payment order');
    // …but classification fields and the throw-site details object never leave the server.
    expect(body.error.details).not.toHaveProperty('kind');
    expect(body.error.details).not.toHaveProperty('hintKey');
    expect(JSON.stringify(body)).not.toContain('raw-provider-dump');
  });

  it('preserves the 503 contract (message + hintKey retry guidance for ops/admin UIs)', async () => {
    const app = Fastify();
    await registerGlobalErrorHandler(app);

    app.get('/api/v1/lock-timeout', async () => {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Timed out acquiring ops audit chain lock', 503, {
        kind: 'transient',
        hintKey: 'ops_audit_chain_lock_timeout',
        retryable: true,
        retryAfterSeconds: 1,
        remediation: 'Retry the operation.'
      });
    });

    const response = await app.inject({ method: 'GET', url: '/api/v1/lock-timeout' });

    expect(response.statusCode).toBe(503);
    const body = response.json() as { error: { details: Record<string, unknown> } };
    expect(body.error.details.hintKey).toBe('ops_audit_chain_lock_timeout');
    expect(body.error.details.retryAfterSeconds).toBe(1);
  });

  it('surfaces framework/plugin CLIENT faults with their real 4xx status instead of a masked 500', async () => {
    // Regression guard: Fastify- and plugin-raised errors (multipart file-too-large,
    // content-type parser faults) are not AppErrors. They used to fall through to the
    // generic 500 branch, so an oversized upload reported "Something went wrong" AND
    // raised a false internal-outage alert — untraceable from the client side.
    const app = Fastify();
    await registerGlobalErrorHandler(app);

    app.get('/api/v1/too-large', async () => {
      const error = new Error('request file too large, please check multipart config') as Error & {
        statusCode: number;
        code: string;
      };
      error.statusCode = 413;
      error.code = 'FST_REQ_FILE_TOO_LARGE';
      throw error;
    });

    const response = await app.inject({ method: 'GET', url: '/api/v1/too-large' });

    expect(response.statusCode).toBe(413);
    const body = response.json() as {
      error: { code: string; message: string; details: Record<string, unknown> };
    };
    expect(body.error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
    expect(body.error.message).toContain('too large');
    expect(body.error.details.hintKey).toBe('payload_too_large');
    // The framework's raw message (which names internal limits) is never forwarded.
    expect(body.error.message).not.toContain('multipart config');

    await app.close();
  });

  it('still masks framework 5xx faults as a generic 500', async () => {
    const app = Fastify();
    await registerGlobalErrorHandler(app);

    app.get('/api/v1/upstream-broke', async () => {
      const error = new Error('socket hang up') as Error & { statusCode: number };
      error.statusCode = 502;
      throw error;
    });

    const response = await app.inject({ method: 'GET', url: '/api/v1/upstream-broke' });

    expect(response.statusCode).toBe(500);
    const body = response.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe(ERROR_CODES.INTERNAL_ERROR);
    expect(body.error.message).not.toContain('socket hang up');

    await app.close();
  });

  it('alerts about a real 503, not about a request turned away by the traffic mode', async () => {
    const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    vi.stubEnv('LOAD_SHED_MODE', 'reduced');
    invalidateLoadShedProcessCache();
    const app = Fastify();
    await registerGlobalErrorHandler(app);
    app.addHook('onRequest', loadShedGuard);
    app.get('/api/v1/admin/dashboard/kpis', async () => ({}));
    app.get('/api/v1/products', async () => {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Provider down', 503);
    });

    expect((await app.inject({ url: '/api/v1/admin/dashboard/kpis' })).statusCode).toBe(503);
    expect(alert).not.toHaveBeenCalled();
    expect((await app.inject({ url: '/api/v1/products' })).statusCode).toBe(503);
    expect(alert).toHaveBeenCalledTimes(1);
    await app.close();
    vi.unstubAllEnvs();
    invalidateLoadShedProcessCache();
  });

  it.each([
    ['P2002', 'Unique constraint failed on the fields: (`slug`)'],
    ['P2025', 'Record to delete does not exist.']
  ])('answers 409 without a mail when another request has already saved or removed the row (%s, T6-3)', async (code, text) => {
    const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    const app = Fastify();
    const warn = vi.spyOn(app.log, 'warn');
    await registerGlobalErrorHandler(app);
    app.delete('/row', { schema: { response: standardErrorResponses } }, async () => {
      throw new Prisma.PrismaClientKnownRequestError(text, { code, clientVersion: 'test' });
    });
    const response = await app.inject({ method: 'DELETE', url: '/row' });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatchObject({
      code: 'CONFLICT',
      message: 'This was changed or already saved at the same moment. Reload the page.',
      details: { hintKey: 'state_conflict', retryable: false }
    });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ error: expect.objectContaining({ code, message: text }) }), expect.any(String));
    expect(alert).not.toHaveBeenCalled();
    await app.close();
  });

  it.each([
    ['P2028', new Prisma.PrismaClientKnownRequestError('Unable to start a transaction in the given time.', { code: 'P2028', clientVersion: 'test' })],
    ['P2034', new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict or a deadlock.', { code: 'P2034', clientVersion: 'test' })],
    ['a deadlock', new Prisma.PrismaClientUnknownRequestError('PostgresError { code: "40P01", message: "deadlock detected" }', { clientVersion: 'test' })]
  ])('answers a retryable 503 when the database was too busy (%s, T6-3)', async (_name, error) => {
    const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    const app = Fastify();
    await registerGlobalErrorHandler(app);
    app.post('/row', { schema: { response: standardErrorResponses } }, async () => {
      throw error;
    });
    const response = await app.inject({ method: 'POST', url: '/row' });
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatchObject({ code: 'INTERNAL_ERROR', details: { kind: 'transient', retryable: true } });
    expect(response.body).not.toContain(error.message);
    // Staff still hear about it: it can also mean that the database is away.
    expect(alert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ statusCode: 503, errorMessage: error.message }));
    await app.close();
  });

  it('mails an unexpected error once per route, and a database outage once for all routes (QX-2)', async () => {
    const send = vi.spyOn(ResendAdapter.prototype, 'sendEmail').mockResolvedValue({ providerPayload: {} });
    vi.stubEnv('RESEND_API_KEY', 're_test');
    vi.stubEnv('REDIS_URL', '');
    alerts.resetTechnicalFailureAlertState();
    let error = new Error('Cannot read properties of undefined');
    let down = false;
    const read = <T>(value: T) => async () => {
      if (down) throw error;
      return value;
    };
    const app = Fastify();
    app.decorate('prisma', {
      opsConfigSecret: { findMany: read([]) },
      opsUser: { findMany: read([{ email: 'ops@store.test' }]) },
      user: { findMany: read([{ email: 'admin@store.test' }]) },
      storeSettings: { findUnique: read(null) }
    } as never);
    await registerGlobalErrorHandler(app);
    const routes = ['/a', '/b', '/c', '/d', '/e'];
    for (const route of routes) {
      app.get(route, async () => {
        throw error;
      });
    }
    // The first alert of this process is the outage: the recipients were read when it started.
    await app.ready();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const failAll = async () => {
      for (let i = 0; i < 20; i += 1) await Promise.all(routes.map((url) => app.inject({ url })));
      await new Promise((resolve) => setTimeout(resolve, 50));
    };

    down = true;
    const unexpected = error;
    error = new Error("Invalid `prisma.product.findMany()` invocation: Can't reach database server at `postgres:5432`");
    await failAll();
    expect(send).toHaveBeenCalledTimes(2);

    send.mockClear();
    down = false;
    error = unexpected;
    await failAll();
    expect(send).toHaveBeenCalledTimes(routes.length * 2);
    await app.close();
    alerts.resetTechnicalFailureAlertState();
  });

  it('names a failure in an alert without any text of the request', async () => {
    const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    const app = Fastify();
    await registerGlobalErrorHandler(app);
    app.addHook('onRequest', async (request) => {
      if (request.is404) throw new Error('the counter is away');
    });
    app.get<{ Querystring: { status: string } }>('/list', async ({ query }) => {
      throw new Prisma.PrismaClientValidationError(
        `\nInvalid \`prisma.payment.findMany()\` invocation:\n\n{\n  where: {\n    status: "${query.status}"\n  }\n}\n\nInvalid value for argument \`status\`. Expected PaymentStatus.`,
        { clientVersion: 'test' }
      );
    });

    for (const url of ['/list?status=apple', '/list?status=berry', '/apple', '/berry?a=1']) {
      expect((await app.inject({ url })).statusCode).toBe(500);
    }
    const told = alert.mock.calls.map(([input]) => [input.route, input.errorMessage]);
    expect(told[0]).toEqual(['/list', 'Prisma refused the query: Invalid value for argument `status`. Expected PaymentStatus.']);
    expect(told[1]).toEqual(told[0]);
    expect(told[2]).toEqual(['unknown route', 'the counter is away']);
    expect(told[3]).toEqual(told[2]);
    await app.close();
  });

  it('keeps kind/hintKey on 4xx responses (client contract unchanged)', async () => {
    const app = Fastify();
    await registerGlobalErrorHandler(app);

    app.get('/api/v1/business-rule', async () => {
      throw new AppError(ERROR_CODES.CONFLICT, 'Already exists', 409, {
        kind: 'business_rule',
        hintKey: 'duplicate_thing'
      });
    });

    const response = await app.inject({ method: 'GET', url: '/api/v1/business-rule' });

    expect(response.statusCode).toBe(409);
    const body = response.json() as { error: { details: Record<string, unknown> } };
    expect(body.error.details.kind).toBe('business_rule');
    expect(body.error.details.hintKey).toBe('duplicate_thing');

    await app.close();
  });
});
