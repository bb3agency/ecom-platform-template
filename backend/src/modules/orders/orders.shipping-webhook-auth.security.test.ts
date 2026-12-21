import { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrdersService } from './orders.service';

/**
 * Regression suite for the shipping-webhook authentication hole (core 0.6.2).
 *
 * Before this fix:
 *  (a) with no provider webhook token configured — the template default — a POST with NO auth
 *      header at all was accepted, and a DELIVERED callback carrying a guessable AWB could drive
 *      a COD order to DELIVERED and write Payment.status = CAPTURED;
 *  (b) in dual-provider mode the provider was chosen from the shape of the caller's auth header,
 *      so sending the *other* provider's header shape landed on that provider's accept-all path
 *      and defeated a secret that WAS configured.
 *
 * The verifier must now fail closed: no configured secret match, no state change.
 */

type RedisSetResult = 'OK' | null;

class RedisIdempotencyMock {
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string, _mode: 'EX', _ttl: number, condition?: 'NX'): Promise<RedisSetResult> {
    if (condition === 'NX' && this.values.has(key)) {
      return null;
    }
    this.values.set(key, value);
    return 'OK';
  }

  async del(key: string): Promise<number> {
    return this.values.delete(key) ? 1 : 0;
  }
}

function createHarness() {
  const shippingAdd = vi.fn(async () => undefined);
  const orderProcessingAdd = vi.fn(async () => undefined);
  const orderUpdate = vi.fn(async () => undefined);
  const paymentUpdate = vi.fn(async () => undefined);
  const shipmentUpdate = vi.fn(async () => undefined);
  const logError = vi.fn();
  const logWarn = vi.fn();

  const fastify = {
    redis: new RedisIdempotencyMock(),
    log: { error: logError, warn: logWarn, info: vi.fn(), debug: vi.fn() },
    queues: {
      orderProcessing: { add: orderProcessingAdd },
      shipping: { add: shippingAdd }
    },
    prisma: {
      order: { update: orderUpdate, updateMany: orderUpdate },
      payment: { update: paymentUpdate, updateMany: paymentUpdate },
      shipment: { update: shipmentUpdate, updateMany: shipmentUpdate }
    }
  } as unknown as FastifyInstance;

  return {
    service: new OrdersService(fastify),
    shippingAdd,
    orderProcessingAdd,
    orderUpdate,
    paymentUpdate,
    shipmentUpdate,
    logError,
    logWarn
  };
}

function deliveredPayload(awb: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      awb,
      status: 'DELIVERED',
      description: 'Delivered to customer',
      location: 'Delhi Hub',
      occurredAt: new Date().toISOString()
    })
  );
}

const SHIPPING_ENV_KEYS = [
  'NODE_ENV',
  'DELHIVERY_API_KEY',
  'DELHIVERY_WEBHOOK_TOKEN',
  'SHIPROCKET_EMAIL',
  'SHIPROCKET_PASSWORD',
  'SHIPROCKET_WEBHOOK_TOKEN'
] as const;

describe('shipping webhook authentication fails closed', () => {
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of SHIPPING_ENV_KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    // Production-like profile: the noop simulation path must be unreachable.
    process.env.NODE_ENV = 'production';
  });

  afterEach(() => {
    for (const key of SHIPPING_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('rejects a request with no auth header when no provider token is configured', async () => {
    process.env.DELHIVERY_API_KEY = 'delhivery-api-key';
    const harness = createHarness();

    await expect(harness.service.processShippingWebhook(undefined, deliveredPayload('awb_open'))).rejects.toMatchObject(
      {
        statusCode: 401,
        code: 'UNAUTHORISED'
      }
    );

    // No order, payment or shipment state may change, and no worker job may be enqueued.
    expect(harness.shippingAdd).not.toHaveBeenCalled();
    expect(harness.orderProcessingAdd).not.toHaveBeenCalled();
    expect(harness.orderUpdate).not.toHaveBeenCalled();
    expect(harness.paymentUpdate).not.toHaveBeenCalled();
    expect(harness.shipmentUpdate).not.toHaveBeenCalled();

    // The operator must be told, loudly, which config is missing.
    expect(harness.logError).toHaveBeenCalledTimes(1);
    expect(harness.logError.mock.calls[0]?.[0]).toMatchObject({
      missingConfigKeys: ['DELHIVERY_WEBHOOK_TOKEN']
    });
  });

  it('rejects an arbitrary bearer token when no provider token is configured', async () => {
    process.env.SHIPROCKET_EMAIL = 'ops@example.com';
    process.env.SHIPROCKET_PASSWORD = 'shiprocket-password';
    const harness = createHarness();

    await expect(
      harness.service.processShippingWebhook('Bearer whatever-i-like', deliveredPayload('awb_guess'))
    ).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORISED' });

    expect(harness.shippingAdd).not.toHaveBeenCalled();
    expect(harness.logError.mock.calls[0]?.[0]).toMatchObject({
      missingConfigKeys: ['SHIPROCKET_WEBHOOK_TOKEN']
    });
  });

  it('rejects a request with no credentials configured at all in a production-like profile', async () => {
    const harness = createHarness();

    await expect(
      harness.service.processShippingWebhook('anything', deliveredPayload('awb_noop'))
    ).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORISED' });

    expect(harness.shippingAdd).not.toHaveBeenCalled();
  });

  describe('dual-provider mode', () => {
    beforeEach(() => {
      process.env.DELHIVERY_API_KEY = 'delhivery-api-key';
      process.env.SHIPROCKET_EMAIL = 'ops@example.com';
      process.env.SHIPROCKET_PASSWORD = 'shiprocket-password';
    });

    it('does not let the other provider\u2019s header shape bypass a configured Delhivery secret', async () => {
      // Only Delhivery's token is configured (the common case — Shiprocket's is arranged later).
      process.env.DELHIVERY_WEBHOOK_TOKEN = 'delhivery-real-secret';
      const harness = createHarness();

      // Pre-fix: the Bearer shape selected "shiprocket", whose token was unset -> accept-all.
      await expect(
        harness.service.processShippingWebhook('Bearer forged', deliveredPayload('awb_bypass_sr'))
      ).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORISED' });
      await expect(
        harness.service.processShippingWebhook('forged-x-api-key', deliveredPayload('awb_bypass_sr2'))
      ).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORISED' });

      expect(harness.shippingAdd).not.toHaveBeenCalled();
      expect(harness.orderUpdate).not.toHaveBeenCalled();
      expect(harness.paymentUpdate).not.toHaveBeenCalled();
    });

    it('does not let the other provider\u2019s header shape bypass a configured Shiprocket secret', async () => {
      process.env.SHIPROCKET_WEBHOOK_TOKEN = 'shiprocket-real-secret';
      const harness = createHarness();

      // Pre-fix: the `Token ` prefix selected "delhivery", whose token was unset -> accept-all.
      await expect(
        harness.service.processShippingWebhook('Token forged', deliveredPayload('awb_bypass_dl'))
      ).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORISED' });

      expect(harness.shippingAdd).not.toHaveBeenCalled();
      expect(harness.paymentUpdate).not.toHaveBeenCalled();
    });

    it('still accepts a correctly-signed callback from each provider', async () => {
      process.env.DELHIVERY_WEBHOOK_TOKEN = 'delhivery-real-secret';
      process.env.SHIPROCKET_WEBHOOK_TOKEN = 'shiprocket-real-secret';
      const harness = createHarness();

      await expect(
        harness.service.processShippingWebhook('Token delhivery-real-secret', deliveredPayload('awb_dl_ok'))
      ).resolves.toMatchObject({ received: true });

      // Shiprocket: raw x-api-key value and the Bearer compatibility form.
      await expect(
        harness.service.processShippingWebhook('shiprocket-real-secret', deliveredPayload('awb_sr_ok'))
      ).resolves.toMatchObject({ received: true });
      await expect(
        harness.service.processShippingWebhook('Bearer shiprocket-real-secret', deliveredPayload('awb_sr_ok2'))
      ).resolves.toMatchObject({ received: true });

      expect(harness.shippingAdd).toHaveBeenCalledTimes(3);
      expect(harness.logError).not.toHaveBeenCalled();
    });
  });
});
