import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { featureFlags } from '@config/feature-flags';
import { invalidateStorefrontCouponsCache } from '@common/coupons/coupons-feature';
import { getPublicStoreConfigSchema } from './settings.schemas';
import { SettingsService } from './settings.service';

describe('SettingsService getPublicStoreConfig', () => {
  const originalFlags = {
    reviews: featureFlags.reviews,
    wishlist: featureFlags.wishlist,
    gstInvoicing: featureFlags.gstInvoicing
  };

  beforeEach(() => {
    invalidateStorefrontCouponsCache();
  });

  afterEach(() => {
    featureFlags.reviews = originalFlags.reviews;
    featureFlags.wishlist = originalFlags.wishlist;
    featureFlags.gstInvoicing = originalFlags.gstInvoicing;
    invalidateStorefrontCouponsCache();
  });

  it('returns store settings and runtime feature flags for the storefront', async () => {
    // reviewsEnabled is now DB-driven (StoreSettings.reviewsEnabled); the env flag
    // is intentionally OFF here to prove the DB merchant toggle is what drives it.
    featureFlags.reviews = false;
    featureFlags.wishlist = true;
    featureFlags.gstInvoicing = false;

    const findUnique = vi.fn().mockImplementation(({ select }: { select?: Record<string, boolean> }) => {
      if (select?.couponsEnabled) {
        return Promise.resolve({ couponsEnabled: true });
      }
      return Promise.resolve({
        isCodEnabled: true,
        minOrderValuePaise: 25000,
        selfDeliveryChargePaise: 5000,
        mobileOtpSignupEnabled: true,
        reviewsEnabled: true,
        returnsEnabled: true,
        storeName: 'Acme Store',
        sellerAddress: '12 Market Rd, Hyderabad',
        sellerState: 'Telangana',
        contactEmail: 'hello@acme.test',
        contactPhone: '+91 90000 00000',
        facebookUrl: 'https://facebook.com/acme',
        instagramUrl: 'https://instagram.com/acme'
      });
    });

    const fastify = {
      prisma: {
        deliveryModeState: { findUnique: vi.fn().mockResolvedValue(null) },
        storeSettings: { findUnique },
        coupon: { count: vi.fn() }
      }
    } as unknown as FastifyInstance;
    const service = new SettingsService(fastify);

    await expect(service.getPublicStoreConfig()).resolves.toEqual({
      deliveryEnabled: true,
      isCodEnabled: true,
      minOrderValuePaise: 25000,
      // Always 0 while delivery is on, whatever is saved.
      selfDeliveryChargePaise: 0,
      mobileOtpSignupEnabled: true,
      couponsEnabled: true,
      reviewsEnabled: true,
      galleryEnabled: false,
      returnsEnabled: true,
      wishlistEnabled: true,
      gstInvoicingEnabled: false,
      // store identity/contact exposed for the storefront footer (sellerAddress → storeAddress)
      storeName: 'Acme Store',
      storeAddress: '12 Market Rd, Hyderabad',
      storeState: 'Telangana',
      contactEmail: 'hello@acme.test',
      contactPhone: '+91 90000 00000',
      // merchant social links exposed for the storefront footer icons
      facebookUrl: 'https://facebook.com/acme',
      instagramUrl: 'https://instagram.com/acme',
      // Challenge contract published to the storefront so it never has to infer
      // enforcement from its own build-time env (that mismatch = total auth outage).
      authChallenge: { required: false, provider: 'turnstile', siteKey: null }
    });
  });

  it('reflects merchant couponsEnabled=false from the database', async () => {
    const findUnique = vi.fn().mockImplementation(({ select }: { select?: Record<string, boolean> }) => {
      if (select?.couponsEnabled) {
        return Promise.resolve({ couponsEnabled: false });
      }
      return Promise.resolve({
        isCodEnabled: false,
        minOrderValuePaise: 0,
        mobileOtpSignupEnabled: false
      });
    });

    const fastify = {
      prisma: {
        deliveryModeState: { findUnique: vi.fn().mockResolvedValue(null) },
        storeSettings: { findUnique },
        coupon: { count: vi.fn() }
      }
    } as unknown as FastifyInstance;
    const service = new SettingsService(fastify);

    await expect(service.getPublicStoreConfig()).resolves.toEqual(
      expect.objectContaining({
        couponsEnabled: false
      })
    );
  });

  it.each([
    ['off', { deliveryEnabled: false }, false, 5000],
    ['on', { deliveryEnabled: true }, true, 0],
    ['never used', null, true, 0]
  ])('delivery switch %s: COD, returns and the own delivery charge follow it', async (_name, row, expected, charge) => {
    const service = new SettingsService({
      prisma: {
        deliveryModeState: { findUnique: async () => row },
        storeSettings: { findUnique: async () => ({
            isCodEnabled: true,
            returnsEnabled: true,
            reviewsEnabled: true,
            selfDeliveryChargePaise: 5000
          })
        },
        coupon: { count: vi.fn() }
      }
    } as unknown as FastifyInstance);
    const app = Fastify();
    app.get('/config', { schema: { response: { 200: getPublicStoreConfigSchema.response[200] } } }, () =>
      service.getPublicStoreConfig()
    );
    const response = await app.inject({ url: '/config' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      deliveryEnabled: expected,
      selfDeliveryChargePaise: charge,
      isCodEnabled: expected,
      returnsEnabled: expected,
      reviewsEnabled: true
    });
    await app.close();
  });
});
