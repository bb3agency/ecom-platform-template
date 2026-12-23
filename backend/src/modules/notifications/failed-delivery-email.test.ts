import { afterEach, expect, it, vi } from 'vitest';
import { buildShipmentStatusNotification } from '@common/shipping/shipment-status-notification';
import { createNotificationsWorker } from '../../../queues/workers/notifications.worker';

type Deps = NonNullable<Parameters<typeof createNotificationsWorker>[1]>;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('a failed delivery attempt reaches the customer by email with default settings', async () => {
  vi.stubEnv('NOTIFY_EMAIL_ENABLED', 'true');
  vi.stubEnv('RESEND_API_KEY', 'key');
  vi.stubEnv('RESEND_FROM', 'shop@example.com');
  const fetchMock = vi.fn(async (_url: string, _init: { body: string }) => new Response('{"id":"m1"}'));
  vi.stubGlobal('fetch', fetchMock);

  let run: ((job: { id: string; timestamp: number; name: string; data: unknown }) => Promise<void>) | undefined;
  function FakeWorker(_name: string, processor: typeof run) {
    run = processor;
    return { on: () => undefined };
  }
  const prisma = {
    storeSettings: { findUnique: async () => null },
    order: { findUnique: async () => ({ status: 'OUT_FOR_DELIVERY' }) },
    opsConfigSecret: { findMany: async () => [] },
    notificationLog: { create: async () => undefined },
    notificationAcceptance: { findUnique: async () => null, create: async () => undefined }
  };
  createNotificationsWorker({} as Parameters<typeof createNotificationsWorker>[0], {
    prisma: prisma as unknown as NonNullable<Deps['prisma']>,
    Worker: FakeWorker as unknown as NonNullable<Deps['Worker']>
  });

  const notification = buildShipmentStatusNotification(
    {
      id: 'o1',
      orderNumber: 'ORD-1',
      status: 'OUT_FOR_DELIVERY',
      previousStatus: 'OUT_FOR_DELIVERY',
      email: 'c@example.com',
      phone: null,
      estimatedDelivery: null,
      trackingUrl: null
    },
    'FAILED_DELIVERY',
    'AWB-1',
    'Undelivered'
  );
  await run?.({ id: 'j1', timestamp: 1, name: 'send-primary', data: notification?.payload });

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({
    to: ['c@example.com'],
    subject: expect.stringContaining('ORD-1')
  });
});
