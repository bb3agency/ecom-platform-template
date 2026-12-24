import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsService } from './settings.service';

/** Only Postgres itself shows what two saves at the same moment do to each other. */
const databaseUrl = process.env.DATABASE_URL;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Works on a settings row of its own, under its own key; never on the store's row. */
describe.skipIf(!databaseUrl)('saving notification settings against Postgres', () => {
  const singletonKey = `settings-test-${crypto.randomUUID()}`;
  const keyed = SettingsService as unknown as { singletonKey: string };
  const originalKey = keyed.singletonKey;
  let prisma: PrismaClient;
  let service: SettingsService;

  beforeAll(() => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    // Holds every save for a moment after it read the row, as a busy server does.
    const observed = prisma.$extends({
      query: {
        storeSettings: {
          async findUnique({ args, query }) {
            const row = await query(args);
            await wait(200);
            return row;
          }
        }
      }
    });
    service = new SettingsService({ prisma: observed, log: { error: vi.fn() } } as unknown as FastifyInstance);
    keyed.singletonKey = singletonKey;
  });

  beforeEach(async () => {
    await prisma.storeSettings.deleteMany({ where: { singletonKey } });
  });

  afterAll(async () => {
    keyed.singletonKey = originalKey;
    await prisma.storeSettings.deleteMany({ where: { singletonKey } });
    await prisma.$disconnect();
  });

  const saved = () => prisma.storeSettings.findUniqueOrThrow({ where: { singletonKey } });

  it.each([
    ['a saved row', true],
    ['no saved row yet', false]
  ])('keeps both changes when two admins save at the same moment, with %s', async (_label, rowExists) => {
    if (rowExists) {
      await prisma.storeSettings.create({
        data: { singletonKey, pickupPincode: '560001', primaryNotificationChannels: { OrderConfirmed: 'SMS' }, smsTemplates: { OrderConfirmed: 'A' } }
      });
    }

    await Promise.all([
      service.updateNotificationSettings({ primaryChannels: { OrderShipped: ['SMS'] }, smsTemplates: { OrderShipped: 'B' } }),
      service.updateNotificationSettings({ primaryChannels: { OrderDelivered: ['SMS'] }, smsTemplates: { OrderDelivered: 'C' } })
    ]);

    const row = await saved();
    expect(row.primaryNotificationChannels).toEqual({
      ...(rowExists ? { OrderConfirmed: 'SMS' } : {}),
      OrderShipped: ['SMS'],
      OrderDelivered: ['SMS']
    });
    expect(row.smsTemplates).toEqual({ ...(rowExists ? { OrderConfirmed: 'A' } : {}), OrderShipped: 'B', OrderDelivered: 'C' });
  });

  it('a first save on another page keeps SMS and WhatsApp as the server has them', async () => {
    vi.stubEnv('NOTIFY_SMS_ENABLED', 'true');
    vi.stubEnv('NOTIFY_WHATSAPP_ENABLED', 'true');
    try {
      await service.updateCodSettings({ mobileOtpSignupEnabled: true });
      expect(await saved()).toMatchObject({ mobileOtpSignupEnabled: true, notifySmsEnabled: true, notifyWhatsappEnabled: true });

      // The row is the merchant's from now on.
      await service.updateNotificationSettings({ smsEnabled: false });
      await service.updateCodSettings({ mobileOtpSignupEnabled: false });
      expect(await saved()).toMatchObject({ notifySmsEnabled: false, notifyWhatsappEnabled: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
