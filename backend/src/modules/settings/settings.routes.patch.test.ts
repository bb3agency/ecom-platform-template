import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { resolveOtpDeliveryChannels } from '@common/notifications/otp-deliverability';
import { registerSettingsRoutes } from './settings.routes';

type Row = Record<string, unknown>;

/** A saved settings row in which no value equals its default, so a reset to a default shows. */
function savedRow(overrides: Row = {}): Row {
  return {
    singletonKey: 'default',
    pickupPincode: '522006',
    minOrderValuePaise: 10000,
    selfDeliveryChargePaise: 5000,
    defaultLowStockThreshold: 7,
    isCodEnabled: true,
    mobileOtpSignupEnabled: true,
    couponsEnabled: true,
    reviewsEnabled: true,
    galleryEnabled: true,
    returnsEnabled: false,
    gstInvoicingEnabled: null,
    gstBillingEnabled: null,
    cancellationWindowHours: 48,
    sellerState: 'Telangana',
    notifyEmailEnabled: false,
    notifySmsEnabled: true,
    notifyWhatsappEnabled: true,
    primaryNotificationChannels: { OrderConfirmed: ['SMS'], LowStockAlert: ['WHATSAPP'] },
    smsTemplates: { OrderConfirmed: 'Order placed', OrderShipped: 'Order on its way' },
    localDeliveryEnabled: true,
    localDeliveryPincodes: [{ pincode: '560001', feePaise: 1500 }],
    localDeliveryDefaultFeePaise: 4000,
    localDeliveryFreeAbovePaise: 90000,
    localDeliveryEstimatedDays: 3,
    storeName: 'Test Store',
    websiteUrl: 'https://shop.example',
    logoUrl: null,
    logoMimeType: null,
    contactEmail: 'owner@shop.example',
    contactPhone: '+91 98765 43210',
    gstin: '36ABCDE1234F1Z5',
    fssaiNumber: '12345678901234',
    sellerLegalName: 'Test Store Pvt Ltd',
    sellerAddress: 'Street 1',
    facebookUrl: 'https://facebook.com/shop',
    instagramUrl: null,
    ...overrides
  };
}

let app: FastifyInstance;
const store: { row: Row | null } = { row: null };

/** Real routes, schemas and error handler over one settings row held in memory. */
beforeAll(async () => {
  app = Fastify();
  app.decorateRequest('jwtVerify', async function (this: { user?: unknown }) {
    this.user = { sub: 'user-1', role: 'ADMIN', permissions: ['settings:read', 'settings:write'] };
  } as never);
  const prisma = {
    opsConfigSecret: { findMany: async () => [] },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
    $queryRaw: async () => (store.row ? [{ id: 'settings-1' }] : []),
    storeSettings: {
      findUnique: async () => (store.row ? { ...store.row } : null),
      createMany: async (args: { data: Row }) => {
        store.row ??= { ...args.data };
        return { count: 1 };
      },
      update: async (args: { data: Row }) => {
        store.row = { ...store.row, ...args.data };
        return { ...store.row };
      },
      upsert: async (args: { create: Row; update: Row }) => {
        store.row = store.row ? { ...store.row, ...args.update } : { minOrderValuePaise: 0, selfDeliveryChargePaise: 0, ...args.create };
        return { ...store.row };
      }
    }
  };
  app.decorate('prisma', prisma as never);
  await registerGlobalErrorHandler(app);
  await registerSettingsRoutes(app);
});

afterAll(async () => {
  await app?.close();
});

function start(initial: Row | null) {
  store.row = initial;
  const url = (panel: string) => `/api/v1/admin/settings/${panel}`;
  return {
    store,
    patch: (panel: string, payload: Row) => app.inject({ method: 'PATCH', url: url(panel), payload }),
    get: (panel: string) => app.inject({ method: 'GET', url: url(panel) })
  };
}

describe('a settings PATCH changes only the keys it carries (JADM-17)', () => {
  it.each([
    ['cod', { reviewsEnabled: false }, { reviewsEnabled: false }],
    ['cod', { cancellationWindowHours: 12 }, { cancellationWindowHours: 12 }],
    ['cod', { sellerState: 'Karnataka' }, { sellerState: 'Karnataka' }],
    ['shipping', { pickupPincode: '560001' }, { pickupPincode: '560001' }],
    ['shipping', { minOrderValuePaise: 15000 }, { minOrderValuePaise: 15000 }],
    ['shipping', { selfDeliveryChargePaise: 6000 }, { selfDeliveryChargePaise: 6000 }],
    ['inventory', { defaultLowStockThreshold: 9 }, { defaultLowStockThreshold: 9 }],
    ['notifications', { smsEnabled: false }, { notifySmsEnabled: false }],
    ['local-delivery', { enabled: false }, { localDeliveryEnabled: false }],
    ['local-delivery', { defaultFeePaise: 2500 }, { localDeliveryDefaultFeePaise: 2500 }],
    ['local-delivery', { freeAbovePaise: null }, { localDeliveryFreeAbovePaise: null }],
    ['local-delivery', { estimatedDays: 2 }, { localDeliveryEstimatedDays: 2 }],
    ['local-delivery', { pincodes: [{ pincode: '560002' }] }, { localDeliveryPincodes: [{ pincode: '560002', feePaise: null }] }]
  ])('%s %j', async (panel, payload, change) => {
    const { store, patch } = start(savedRow());
    const response = await patch(panel, payload);
    expect(response.statusCode, response.body).toBe(200);
    expect(store.row).toEqual(savedRow(change));
  });

  it('keeps the channels of notifications that were not sent', async () => {
    const { store, patch } = start(savedRow());
    const response = await patch('notifications', { primaryChannels: { OrderShipped: ['EMAIL', 'SMS'] } });
    expect(response.statusCode, response.body).toBe(200);
    const expected = { OrderConfirmed: ['SMS'], LowStockAlert: ['WHATSAPP'], OrderShipped: ['EMAIL', 'SMS'] };
    expect(response.json().primaryChannels).toMatchObject(expected);
    const { primaryNotificationChannels } = store.row!;
    expect(primaryNotificationChannels).toMatchObject(expected);
    expect(store.row).toEqual(savedRow({ primaryNotificationChannels }));
  });

  it('keeps the SMS texts that were not sent, and clears one that is sent blank', async () => {
    const { store, patch } = start(savedRow());
    await patch('notifications', { smsTemplates: { OrderConfirmed: 'Thank you' } });
    expect(store.row!.smsTemplates).toEqual({ OrderConfirmed: 'Thank you', OrderShipped: 'Order on its way' });
    const response = await patch('notifications', { smsTemplates: { OrderConfirmed: '' } });
    expect(response.json().smsTemplates).toEqual({ OrderShipped: 'Order on its way' });
  });

  it('saves one shipping value for a shop that has no settings yet', async () => {
    const { store, patch } = start(null);
    const response = await patch('shipping', { minOrderValuePaise: 15000 });
    expect(response.statusCode, response.body).toBe(200);
    expect(store.row).toMatchObject({ minOrderValuePaise: 15000, pickupPincode: expect.stringMatching(/^\d{6}$/) });
  });

  it.each(['shipping', 'inventory', 'notifications'])('refuses an empty %s body and changes nothing', async (panel) => {
    const { store, patch } = start(savedRow());
    expect((await patch(panel, {})).statusCode).toBe(400);
    expect(store.row).toEqual(savedRow());
  });
});

describe('saving notification channels', () => {
  const credentials = {
    RESEND_API_KEY: 're_test',
    SMS_PROVIDER: 'msg91',
    MSG91_AUTH_KEY: 'msg91',
    META_WHATSAPP_ACCESS_TOKEN: 'tok',
    META_WHATSAPP_PHONE_NUMBER_ID: 'pid',
    OTP_WHATSAPP_ENABLED: 'false',
    NOTIFY_EMAIL_ENABLED: 'true',
    NOTIFY_SMS_ENABLED: 'true',
    NOTIFY_WHATSAPP_ENABLED: 'true'
  };

  beforeEach(() => {
    for (const [key, value] of Object.entries(credentials)) vi.stubEnv(key, value);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Where a sign-in code goes with the settings as they are stored now, by the rule the sender uses. */
  function codeChannels(templateKey: 'CustomerOtpVerification' | 'OtpVerification') {
    const { row } = store;
    return resolveOtpDeliveryChannels({
      templateKey,
      storeFlags: row
        ? {
            emailEnabled: row.notifyEmailEnabled as boolean,
            smsEnabled: row.notifySmsEnabled as boolean,
            whatsappEnabled: row.notifyWhatsappEnabled as boolean
          }
        : undefined,
      primaryChannels: row?.primaryNotificationChannels,
      runtime: process.env,
      ...(templateKey === 'OtpVerification' ? { preferEmail: true } : {})
    }).channels.map((channel) => channel.toUpperCase());
  }

  const full = Object.fromEntries(
    ['OrderConfirmed', 'OrderShipped', 'OrderDelivered', 'OtpVerification', 'CustomerOtpVerification'].map((id) => [id, ['EMAIL']])
  );

  it.each([
    ['nothing stored', null],
    ['an empty object', {}],
    ['some notifications', { OrderConfirmed: ['SMS'], LowStockAlert: ['WHATSAPP'] }],
    ['every notification', full],
    ['one channel as plain text', { OrderConfirmed: 'SMS', CustomerOtpVerification: 'EMAIL' }],
    ['codes chosen with an empty list', { CustomerOtpVerification: [], OrderConfirmed: ['SMS'] }]
  ])('saving one notification leaves every other one alone with %s', async (_label, stored) => {
    const { patch, get } = start(savedRow({ notifyEmailEnabled: true, primaryNotificationChannels: stored }));
    const customer = codeChannels('CustomerOtpVerification');
    const admin = codeChannels('OtpVerification');
    const shown = (await get('notifications')).json().primaryChannels;

    const response = await patch('notifications', { primaryChannels: { OrderShipped: ['SMS'] } });

    expect(response.statusCode, response.body).toBe(200);
    expect(store.row!.primaryNotificationChannels).toEqual({ ...stored, OrderShipped: ['SMS'] });
    expect(codeChannels('CustomerOtpVerification')).toEqual(customer);
    expect(codeChannels('OtpVerification')).toEqual(admin);
    expect(response.json().primaryChannels).toEqual({ ...shown, OrderShipped: ['SMS'] });
  });

  it.each([
    ['email and SMS on', { notifyEmailEnabled: true, notifySmsEnabled: true }, ['SMS']],
    ['only email on', { notifyEmailEnabled: true, notifySmsEnabled: false }, ['EMAIL']],
    ['every switch off', { notifyEmailEnabled: false, notifySmsEnabled: false }, ['EMAIL']]
  ])('shows the channel customer codes really use when none was chosen: %s', async (_label, switches, expected) => {
    const { get } = start(savedRow({ notifyWhatsappEnabled: true, primaryNotificationChannels: null, ...switches }));
    const { primaryChannels } = (await get('notifications')).json();
    expect(codeChannels('CustomerOtpVerification')).toEqual(expected);
    expect(primaryChannels).toMatchObject({
      CustomerOtpVerification: expected,
      OtpVerification: ['EMAIL'],
      OrderConfirmed: ['EMAIL']
    });
  });

  it('shows where codes go after a switch is turned on, and shows a chosen channel as chosen', async () => {
    const { patch, get } = start(savedRow({ notifyEmailEnabled: true, notifySmsEnabled: false, primaryNotificationChannels: null }));
    expect((await get('notifications')).json().primaryChannels.CustomerOtpVerification).toEqual(['EMAIL']);
    expect((await patch('notifications', { smsEnabled: true })).json().primaryChannels.CustomerOtpVerification).toEqual(['SMS']);
    const chosen = await patch('notifications', { primaryChannels: { CustomerOtpVerification: ['EMAIL'] } });
    expect(chosen.json().primaryChannels.CustomerOtpVerification).toEqual(['EMAIL']);
    expect(codeChannels('CustomerOtpVerification')).toEqual(['EMAIL']);
  });

  it('keeps the server switches and makes no choice for other notifications on the first save of a store', async () => {
    const { patch, get } = start(null);
    const before = codeChannels('CustomerOtpVerification');
    expect((await get('notifications')).json()).toMatchObject({ emailEnabled: true, smsEnabled: true, whatsappEnabled: true });

    const response = await patch('notifications', { primaryChannels: { OrderShipped: ['SMS'] } });

    expect(response.statusCode, response.body).toBe(200);
    expect(store.row).toMatchObject({
      notifyEmailEnabled: true,
      notifySmsEnabled: true,
      notifyWhatsappEnabled: true,
      primaryNotificationChannels: { OrderShipped: ['SMS'] }
    });
    expect(codeChannels('CustomerOtpVerification')).toEqual(before);
  });
});

describe('store profile checks (JADM-18)', () => {
  it.each([
    ['gstin', '36ABC'],
    ['gstin', '36ABCDE1234F1X5'],
    ['fssaiNumber', '12'],
    ['fssaiNumber', '1234567890123A'],
    ['contactPhone', '12'],
    ['contactPhone', '1234567890123456'],
    ['contactPhone', 'call 9876543210'],
    ['facebookUrl', 'javascript:alert(1)'],
    ['instagramUrl', 'instagram.com/shop'],
    ['websiteUrl', 'ftp://shop.example'],
    ['logoUrl', 'data:image/png;base64,AAAA'],
    ['logoUrl', '//cdn.example/logo.png']
  ])('refuses %s "%s" and names the field', async (field, value) => {
    const { store, patch } = start(savedRow());
    const response = await patch('store', { [field]: value, storeName: 'New name' });
    expect(response.statusCode, response.body).toBe(400);
    const { error } = response.json();
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details.fields).toEqual([{ field, rule: 'pattern', message: error.message }]);
    expect(store.row).toEqual(savedRow());
  });

  it('names every wrong field at once', async () => {
    const { patch } = start(savedRow());
    const { error } = (await patch('store', { gstin: '36ABC', fssaiNumber: '12' })).json<{
      error: { message: string; details: { fields: Array<{ field: string; message: string }> } };
    }>();
    expect(error.details.fields.map((entry) => entry.field)).toEqual(['gstin', 'fssaiNumber']);
    for (const entry of error.details.fields) expect(error.message).toContain(entry.message);
  });

  it.each([
    ['gstin', ' 29abcde1234f1z5 ', '29ABCDE1234F1Z5'],
    ['fssaiNumber', ' 98765432109876 ', '98765432109876'],
    ['contactPhone', '(040) 2345-6789', '(040) 2345-6789'],
    ['contactPhone', '+91 9876543210', '+91 9876543210'],
    ['websiteUrl', 'http://shop.example/a?b=1', 'http://shop.example/a?b=1'],
    ['instagramUrl', 'https://instagram.com/shop', 'https://instagram.com/shop'],
    // The invoice reads a path of the shop's own site too.
    ['logoUrl', '/logo.png', '/logo.png']
  ])('stores %s "%s" as "%s"', async (field, value, stored) => {
    const { store, patch } = start(savedRow());
    const response = await patch('store', { [field]: value });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()[field]).toBe(stored);
    expect(store.row).toEqual(savedRow({ [field]: stored }));
  });

  it.each([null, '', '  '])('clears a checked field with %j', async (value) => {
    const { store, patch } = start(savedRow());
    const fields = ['gstin', 'fssaiNumber', 'contactPhone', 'websiteUrl', 'facebookUrl'];
    const response = await patch('store', Object.fromEntries(fields.map((field) => [field, value])));
    expect(response.statusCode, response.body).toBe(200);
    expect(store.row).toEqual(savedRow(Object.fromEntries(fields.map((field) => [field, null]))));
  });

  describe('for a shop with an old value that would be refused today', () => {
    const old = { gstin: '36abc', fssaiNumber: '12', contactPhone: '12', facebookUrl: 'facebook.com/shop' };

    it('still reads the profile', async () => {
      const { get } = start(savedRow(old));
      const response = await get('store');
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject(old);
    });

    it('saves another field, also when the old values are sent along unchanged', async () => {
      const { store, patch } = start(savedRow(old));
      expect((await patch('store', { storeName: 'One' })).statusCode).toBe(200);
      const response = await patch('store', { ...old, storeName: 'Two' });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ ...old, storeName: 'Two' });
      expect(store.row).toEqual(savedRow({ ...old, storeName: 'Two' }));
    });

    it('refuses to replace the old value with another wrong one', async () => {
      const { store, patch } = start(savedRow(old));
      expect((await patch('store', { gstin: '36ABD' })).statusCode).toBe(400);
      expect(store.row).toEqual(savedRow(old));
    });
  });
});
