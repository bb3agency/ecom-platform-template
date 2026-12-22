import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import * as alerts from '@modules/notifications/notification-failure-alert';
import { registerRateLimitPlugin } from './rate-limit.plugin';

describe('registerRateLimitPlugin', () => {
  afterEach(() => vi.restoreAllMocks());

  it('answers 429 with the wait in seconds, and does not treat it as a server failure', async () => {
    const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue(undefined);
    const app = Fastify();
    await registerRateLimitPlugin(app);
    await registerGlobalErrorHandler(app);
    app.get('/api/v1/limited', { config: { rateLimit: { max: 1, timeWindow: '1 minute' } } }, async () => ({ ok: true }));

    expect((await app.inject('/api/v1/limited')).statusCode).toBe(200);
    const refused = await app.inject('/api/v1/limited');

    expect(refused.statusCode).toBe(429);
    const { error } = refused.json() as { error: { code: string; details: Record<string, unknown> } };
    expect(error).toMatchObject({
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Rate limit exceeded',
      statusCode: 429,
      details: { kind: 'transient', hintKey: 'rate_limit_exceeded', retryable: true, remediation: expect.any(String) }
    });
    expect(error.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(error.details.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(refused.headers['retry-after']).toBe(String(error.details.retryAfterSeconds));
    expect(alert).not.toHaveBeenCalled();
    await app.close();
  });
});
