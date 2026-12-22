import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrdersService } from './orders.service';

function createServiceHarness() {
  const keys = new Set<string>();
  const shippingJobs: Array<{ payload: Record<string, unknown> }> = [];
  const shippingAdd = vi.fn(async (_name: string, payload: Record<string, unknown>) => {
    shippingJobs.push({ payload });
  });
  const service = new OrdersService({
    redis: { set: async (key: string) => (keys.has(key) ? null : (keys.add(key), 'OK')), del: async () => 1 },
    queues: { shipping: { add: shippingAdd } }
  } as unknown as FastifyInstance);
  return { service, shippingJobs, shippingAdd };
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('DELHIVERY_API_KEY', 'delhivery-token');
  vi.stubEnv('DELHIVERY_WEBHOOK_TOKEN', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(['UTC', 'Asia/Kolkata'])('Delhivery push scans on a server in %s', (zone) => {
  const originalZone = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = zone;
  });
  afterEach(() => {
    if (originalZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalZone;
  });

  /** Delhivery's documented body: Indian time, with a "T" and without a zone. */
  const push = (occurredMs: number) =>
    Buffer.from(
      JSON.stringify({
        Shipment: {
          AWB: 'awb_push',
          ReferenceNo: 'ORD-1',
          Status: {
            Status: 'In Transit',
            StatusType: 'UD',
            StatusDateTime: new Date(occurredMs + 330 * 60_000).toISOString().replace('Z', ''),
            StatusLocation: 'Hub A',
            Instructions: 'Bag received'
          }
        }
      })
    );

  it.each([
    ['just now', 0],
    ['six hours ago', 6 * 3600_000],
    ['three days ago', 72 * 3600_000]
  ])('accepts a scan made %s, with its real time, once', async (_label, ageMs) => {
    const { service, shippingJobs } = createServiceHarness();
    const scannedAt = Date.now() - ageMs;
    await service.processShippingWebhook('Token delhivery-token', push(scannedAt));
    await service.processShippingWebhook('Token delhivery-token', push(scannedAt));
    expect(shippingJobs).toHaveLength(1);
    expect(shippingJobs[0]?.payload).toMatchObject({
      awb: 'awb_push',
      occurredAt: new Date(scannedAt).toISOString()
    });
  });

  it('refuses a scan from the future', async () => {
    const { service, shippingAdd } = createServiceHarness();
    await expect(
      service.processShippingWebhook('Token delhivery-token', push(Date.now() + 400_000))
    ).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORISED' });
    expect(shippingAdd).not.toHaveBeenCalled();
  });
});
