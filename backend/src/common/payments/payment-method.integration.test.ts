import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOrderProcessingWorker } from '@queues/workers/order-processing.worker';

const databaseUrl = process.env.DATABASE_URL;

type Processor = (job: { name: string; data: unknown }) => Promise<void>;
type OrderDeps = NonNullable<Parameters<typeof createOrderProcessingWorker>[6]>;
type QueueArg = Parameters<typeof createOrderProcessingWorker>[1];

/** The real job handler against Postgres. Creates its own orders and removes them again. */
describe.skipIf(!databaseUrl)('payment method from the captured webhook, against Postgres', () => {
  const unique = `method-test-${crypto.randomUUID()}`;
  const userId = crypto.randomUUID();
  const orderIds: string[] = [];
  let prisma: PrismaClient;
  let run: Processor;
  let queued: Array<{ name: string; data: unknown }> = [];

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    await prisma.user.create({ data: { id: userId, email: `${unique}@example.test`, passwordHash: 'x' } });
    const queue = { add: async (name: string, data: unknown) => void queued.push({ name, data }) } as unknown as QueueArg;
    let processor: Processor | undefined;
    createOrderProcessingWorker({} as never, queue, queue, {} as never, queue, queue, {
      // Without the outbox table the follow-up jobs stay in this test.
      prisma: { payment: prisma.payment } as unknown as PrismaClient,
      Worker: function FakeWorker(_name: string, handler: Processor) {
        processor = handler;
        return { on: () => undefined };
      } as unknown as NonNullable<OrderDeps['Worker']>
    });
    run = processor!;
  });

  afterAll(async () => {
    await prisma.payment.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.user.delete({ where: { id: userId } });
    await prisma.$disconnect();
  });

  /** What confirm-prepaid stores, unless told otherwise. */
  async function pay(key: string, payment: Record<string, unknown> = {}): Promise<() => Promise<string | null>> {
    const order = await prisma.order.create({
      data: {
        orderNumber: `${unique}-${key}`,
        userId,
        status: 'CONFIRMED',
        paymentMode: 'PREPAID',
        shippingAddress: {},
        subtotal: 100,
        total: 100,
        payment: {
          create: {
            provider: 'RAZORPAY',
            providerOrderId: `order_${unique}-${key}`,
            providerPaymentId: `pay_${unique}-${key}`,
            amount: 100,
            status: 'CAPTURED',
            ...payment
          }
        }
      }
    });
    orderIds.push(order.id);
    return async () => (await prisma.payment.findUniqueOrThrow({ where: { orderId: order.id } })).method;
  }
  const captured = (key: string, data: Record<string, unknown> = {}) => ({
    event: 'payment.captured',
    providerOrderId: `order_${unique}-${key}`,
    providerPaymentId: `pay_${unique}-${key}`,
    ...data
  });

  it.each(['deduct-inventory', 'payment-webhook'])('%s stores it on a payment confirm-prepaid already captured', async (name) => {
    const method = await pay(name);
    await run({ name, data: captured(name, { method: 'upi' }) });
    expect(await method()).toBe('upi');
    // The same webhook again, and one of an older version that carries no method.
    await run({ name, data: captured(name, { method: 'upi' }) });
    await run({ name, data: captured(name) });
    await run({ name, data: captured(name, { method: '  ' }) });
    expect(await method()).toBe('upi');
  });

  it('stores it when the webhook came before confirm-prepaid', async () => {
    queued = [];
    await run({ name: 'deduct-inventory', data: captured('early', { method: 'card' }) });
    const method = await pay('early');
    expect(queued.map(({ name }) => name)).toEqual(['orphan-capture-check']);
    await run(queued[0]!);
    expect(await method()).toBe('card');
  });

  it('stores it for the attempt that succeeded after a failed one', async () => {
    const method = await pay('second-try', { status: 'FAILED', providerPaymentId: `pay_${unique}-first-try` });
    await run({ name: 'deduct-inventory', data: captured('second-try', { method: 'netbanking' }) });
    expect(await method()).toBe('netbanking');
  });

  it('ignores another capture on the same Razorpay order', async () => {
    const method = await pay('double');
    await run({ name: 'deduct-inventory', data: { ...captured('double', { method: 'card' }), providerPaymentId: `pay_${unique}-extra` } });
    expect(await method()).toBeNull();
  });

  it('keeps an unusually long value within bounds', async () => {
    const method = await pay('long');
    await run({ name: 'deduct-inventory', data: captured('long', { method: 'x'.repeat(500) }) });
    expect(await method()).toBe('x'.repeat(50));
  });
});
