import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateStorefrontCouponsCache } from '@common/coupons/coupons-feature';
import * as alerts from '@modules/notifications/notification-failure-alert';
import { CartService } from './cart.service';

const answer = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

describe('a courier that fails during a rate or pincode check (E6-8)', () => {
  const warn = vi.fn();
  const prisma = {
    deliveryModeState: { findUnique: async () => null },
    storeSettings: { findUnique: async () => ({ couponsEnabled: false, boxPresets: [], pickupPincode: '110001' }) }
  };
  const service = new CartService({ prisma, log: { warn } } as unknown as FastifyInstance);
  let delhivery = answer(401, { message: 'Invalid token' });
  const quote = (db?: unknown) =>
    service.getCheapestProviderQuoteForCart({
      cart: { coupon: null, items: [{ quantity: 1, variant: { id: 'v1', weight: 500 } }] },
      destinationPincode: '500001',
      pickupPincode: '110001',
      paymentMode: 'PREPAID',
      ...(db ? { db: db as never } : {})
    });
  let now = Date.UTC(2026, 11, 1);

  beforeEach(() => {
    invalidateStorefrontCouponsCache();
    vi.stubEnv('DELHIVERY_API_KEY', 'delhivery_key');
    vi.stubEnv('DELHIVERY_BASE_URL', 'https://delhivery.test');
    vi.stubEnv('SHIPROCKET_EMAIL', 'sr@example.com');
    vi.stubEnv('SHIPROCKET_PASSWORD', 'srpass');
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('delhivery')) return delhivery;
      if (url.includes('auth')) return answer(200, { token: 'sr-token' });
      return answer(200, {
        status: 200,
        data: { available_courier_companies: [{ courier_company_id: 12, courier_name: 'x', rate: 140, estimated_delivery_days: 4 }] }
      });
    });
    warn.mockReset();
    // Each test is a day later, when the hour between two mails is over.
    now += 24 * 60 * 60 * 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    invalidateStorefrontCouponsCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('logs what the courier said and mails once an hour that it refuses the login', async () => {
    delhivery = answer(401, { message: 'Invalid token' });
    const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');

    expect(await quote()).toMatchObject({ provider: 'SHIPROCKET' });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ courier: 'DELHIVERY', error: expect.stringContaining('401: Invalid token') }),
      expect.any(String)
    );
    await quote();
    expect(alert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        template: 'CourierLoginRefused',
        recipient: 'Delhivery',
        failureStage: 'PROVIDER_RUNTIME',
        errorMessage: expect.stringContaining('Invalid token')
      })
    );
    now += 60 * 60 * 1000;
    await quote();
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it('mails at the next question when the first mail could not be sent', async () => {
    delhivery = answer(401, { message: 'Invalid token' });
    const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValueOnce('failed').mockResolvedValue('sent');
    await quote();
    await quote();
    await quote();
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it('logs an outage without a mail about the login', async () => {
    delhivery = answer(503, { message: 'Down' });
    const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    await quote();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ courier: 'DELHIVERY', error: expect.stringContaining('503') }), expect.any(String));
    expect(alert).not.toHaveBeenCalled();
  });

  it('says it for the pincode check too', async () => {
    delhivery = answer(403, { message: 'Forbidden' });
    const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    expect(await service.checkPincodeServiceability('500001')).toMatchObject({ serviceable: true });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ courier: 'DELHIVERY', error: expect.stringContaining('403') }), expect.any(String));
    expect(alert).toHaveBeenCalledOnce();
  });

  it('only logs while an order transaction is open, as a mail reads the database', async () => {
    delhivery = answer(401, { message: 'Invalid token' });
    const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    await quote({ ...prisma });
    expect(warn).toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });
});
