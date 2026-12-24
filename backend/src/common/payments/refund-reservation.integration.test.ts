import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { DelayedError } from 'bullmq';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createOrderProcessingWorker } from '@queues/workers/order-processing.worker';
import { buildRefundReceipt, createRefundsWorker } from '@queues/workers/refunds.worker';
import { PaymentProviderError } from '@common/errors/payment-provider-error';
import {
  closeRefundReservation,
  holdRefundReservation,
  releaseRefundReservation,
  sumHeldReservations
} from '@common/payments/refund-reservation';
import { REFUND_AUTO_RETRY_DELAYS_MS } from '@common/payments/refund-retry-policy';
import { OrdersService } from '@modules/orders/orders.service';

const databaseUrl = process.env.DATABASE_URL;

type Processor = (job: Record<string, unknown>, token?: string) => Promise<void>;
type ProviderRefund = { providerRefundId: string; receipt: string; amount: number; status: string };
type RefundsDeps = NonNullable<Parameters<typeof createRefundsWorker>[1]>;
type OrderDeps = NonNullable<Parameters<typeof createOrderProcessingWorker>[6]>;
type QueueArg = Parameters<typeof createOrderProcessingWorker>[1];

const MINUTE_MS = 60_000;

/** Runs the real job handlers against Postgres with a fake payment provider. */
describe.skipIf(!databaseUrl)('refund reservations against Postgres', () => {
  const unique = `refund-test-${crypto.randomUUID()}`;
  const orderIds: string[] = [];
  let prisma: PrismaClient;
  const userId = crypto.randomUUID();
  let clockMs = 0;
  let ledger: ProviderRefund[] = [];
  let alerts: string[] = [];
  /** Replaces the next provider calls, one entry per call. */
  let answers: Array<(refund: ProviderRefund) => Promise<ProviderRefund>> = [];
  let sent: Array<{ amount: number; receipt: string }> = [];
  let lookups = 0;
  /** What the provider says when it is asked for a refund and cannot tell. */
  let lookupError: Error | null = null;

  const alert = (async (input: { template: string }) => {
    alerts.push(input.template);
  }) as unknown as NonNullable<RefundsDeps['sendTechnicalFailureAlert']>;

  function capture(create: (WorkerCtor: unknown) => void): Processor {
    let processor: Processor | undefined;
    create(function FakeWorker(_name: string, handler: Processor) {
      processor = handler;
      return { on: () => undefined };
    });
    return processor!;
  }

  const refundsHandler = (client: PrismaClient = prisma): Processor =>
    capture((WorkerCtor) =>
      createRefundsWorker({} as never, {
        prisma: client,
        Worker: WorkerCtor as NonNullable<RefundsDeps['Worker']>,
        sendTechnicalFailureAlert: alert,
        now: () => Date.now() + clockMs,
        createPaymentProvider: (() => ({
          findRefundByReceipt: async ({ receipt }: { receipt: string }) => {
            lookups += 1;
            if (lookupError) throw lookupError;
            return ledger.find((refund) => refund.receipt === receipt && refund.status !== 'failed') ?? null;
          },
          initiateRefund: async ({ amount, receipt }: { amount: number; receipt: string }) => {
            sent.push({ amount, receipt });
            const refund = { providerRefundId: `rfnd_${crypto.randomUUID()}`, receipt, amount, status: 'pending' };
            const answer = answers.shift();
            if (answer) return answer(refund);
            ledger.push(refund);
            return refund;
          }
        })) as unknown as NonNullable<RefundsDeps['createPaymentProvider']>
      })
    );

  const noQueue = { add: async () => undefined } as unknown as QueueArg;
  const webhookHandler = (): Processor =>
    capture((WorkerCtor) =>
      createOrderProcessingWorker({} as never, noQueue, noQueue, {} as never, noQueue, noQueue, {
        prisma,
        Worker: WorkerCtor as NonNullable<OrderDeps['Worker']>,
        sendTechnicalFailureAlert: alert
      })
    );

  async function createOrder(status: 'CANCELLED' | 'CONFIRMED' | 'DELIVERED', payment: Record<string, unknown> = {}) {
    const key = `${unique}-${orderIds.length}`;
    const order = await prisma.order.create({
      data: {
        orderNumber: key,
        userId,
        status,
        paymentMode: 'PREPAID',
        shippingAddress: {},
        subtotal: 100000,
        total: 100000,
        payment: {
          create: {
            provider: 'RAZORPAY',
            providerOrderId: `order_${key}`,
            providerPaymentId: `pay_${key}`,
            amount: 100000,
            status: 'CAPTURED',
            ...payment
          }
        }
      }
    });
    orderIds.push(order.id);
    return order.id;
  }

  const owing = (paise: number) => ({ refundOwedPaise: paise, refundOwedSince: new Date() });
  const paymentOf = (orderId: string) => prisma.payment.findUniqueOrThrow({ where: { orderId } });
  const retriesOf = (orderId: string) =>
    prisma.outboxMessage.findMany({
      where: { queueName: 'refunds', payload: { path: ['orderId'], equals: orderId } },
      orderBy: { createdAt: 'asc' }
    });
  const notesOf = async (orderId: string) =>
    (await prisma.orderStatusHistory.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } })).map(
      ({ note }) => note ?? ''
    );

  function refundJob(orderId: string, data: Record<string, unknown> = {}, id = `job-${crypto.randomUUID()}`) {
    const job = {
      name: 'initiate-razorpay-refund',
      id,
      opts: { attempts: 3 },
      attemptsMade: 0,
      data: { orderId, reason: 'test', ...data } as Record<string, unknown>,
      updateData: async (next: Record<string, unknown>) => {
        job.data = next;
      },
      moveToDelayed: async () => undefined
    };
    return job;
  }

  async function webhook(
    orderId: string,
    event: 'refund.processed' | 'refund.failed',
    refund: { providerRefundId: string; amount: number; receipt?: string }
  ) {
    const payment = await paymentOf(orderId);
    await webhookHandler()({
      name: 'payment-webhook',
      id: `payment-webhook-${refund.providerRefundId}`,
      data: {
        event,
        providerOrderId: payment.providerOrderId,
        providerPaymentId: payment.providerPaymentId,
        providerRefundId: refund.providerRefundId,
        refundAmountPaise: refund.amount,
        ...(refund.receipt ? { refundAttemptId: refund.receipt } : {})
      }
    });
  }

  /** One run of a job as BullMQ does it: a failure counts as an attempt, a postponement does not. */
  async function run(job: ReturnType<typeof refundJob>, client?: PrismaClient): Promise<string> {
    try {
      await refundsHandler(client)(job);
      return 'done';
    } catch (error) {
      if (error instanceof DelayedError) return 'delayed';
      job.attemptsMade += 1;
      return job.attemptsMade < job.opts.attempts ? 'retry' : 'failed';
    }
  }

  /** The admin's "Retry refund" button: the job it queued, or the status code of its refusal. */
  async function retryRefund(orderId: string) {
    const orders = new OrdersService({ prisma, queues: {} } as unknown as FastifyInstance);
    orders.adminGetOrderById = async () => null as never;
    const refused = await orders.adminRetryRefund(orderId, 'admin').then(
      () => null,
      (error: { statusCode?: number }) => error.statusCode ?? error
    );
    if (refused) return refused;
    const queued = (await retriesOf(orderId)).at(-1)!;
    return refundJob(orderId, queued.payload as Record<string, unknown>, queued.jobId!);
  }

  const liveRefunds = () => ledger.filter(({ status }) => status !== 'failed');
  const paidOut = () => liveRefunds().reduce((sum, { amount }) => sum + amount, 0);
  const recordOf = (orderId: string) =>
    prisma.idempotencyRecord.findFirstOrThrow({ where: { scopeKey: `refund-reservation:${orderId}` } });
  const recorded = (paise: number) => ({ refundAmountPaise: paise, recordedOwed: true });

  /** The worker process is killed while the provider call is open. */
  async function runUntilKilled(job: Record<string, unknown>, accepted: boolean) {
    const calling = new Promise<void>((resolve) => {
      answers.push((refund) => {
        if (accepted) ledger.push(refund);
        resolve();
        return new Promise(() => undefined);
      });
    });
    void refundsHandler()(job);
    await calling;
  }

  const acceptedButNoAnswer = async (refund: ProviderRefund): Promise<ProviderRefund> => {
    ledger.push(refund);
    throw timeout();
  };
  const refusal = async (): Promise<ProviderRefund> => {
    throw new PaymentProviderError({ provider: 'Razorpay', httpStatus: 400, providerDescription: 'low balance' });
  };

  const timeout = () => Object.assign(new Error('timeout'), { name: 'TimeoutError' });

  beforeAll(async () => {
    // Other workers may share this database: a row written as PUBLISHED is not theirs to send.
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! }).$extends({
      query: {
        outboxMessage: {
          create: ({ args, query }) => query({ ...args, data: { ...args.data, status: 'PUBLISHED' } })
        }
      }
    }) as unknown as PrismaClient;
    await prisma.user.create({ data: { id: userId, email: `${unique}@test.local`, passwordHash: 'x' } });
  });

  afterEach(() => {
    clockMs = 0;
    ledger = [];
    alerts = [];
    answers = [];
    sent = [];
    lookups = 0;
    lookupError = null;
  });

  afterAll(async () => {
    for (const orderId of orderIds) {
      await prisma.outboxMessage.deleteMany({ where: { payload: { path: ['orderId'], equals: orderId } } });
      await prisma.idempotencyRecord.deleteMany({ where: { scopeKey: `refund-reservation:${orderId}` } });
    }
    const ofOrders = { orderId: { in: orderIds } };
    await prisma.orderStatusHistory.deleteMany({ where: ofOrders });
    await prisma.payment.deleteMany({ where: ofOrders });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.user.delete({ where: { id: userId } });
    await prisma.$disconnect();
  });

  describe('a job that stopped after it reserved the amount', () => {
    it('sends the refund when the provider never got it, once and with the same receipt', async () => {
      const orderId = await createOrder('CANCELLED');
      const job = refundJob(orderId);
      await runUntilKilled(job, false);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(100000);

      clockMs = 2 * MINUTE_MS;
      await refundsHandler()(job);
      await refundsHandler()(job);

      expect(ledger).toHaveLength(1);
      expect(ledger[0]).toMatchObject({ amount: 100000, receipt: buildRefundReceipt(job, orderId) });
      expect(await paymentOf(orderId)).toMatchObject({ refundPendingAmountPaise: 100000, refundedAmountPaise: 0 });
      expect((await notesOf(orderId)).filter((note) => note.startsWith('Refund sent'))).toHaveLength(1);
    });

    it('sends nothing when the provider already has it', async () => {
      const orderId = await createOrder('CANCELLED');
      const job = refundJob(orderId, { refundAmountPaise: 30000 });
      await runUntilKilled(job, true);

      clockMs = 2 * MINUTE_MS;
      await refundsHandler()(job);

      expect(sent).toHaveLength(1);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);
      expect(await notesOf(orderId)).toEqual([expect.stringContaining(ledger[0]!.providerRefundId)]);
    });

    it('waits until the interrupted provider call can no longer be under way', async () => {
      const orderId = await createOrder('CANCELLED');
      const job = refundJob(orderId);
      await runUntilKilled(job, false);

      await expect(refundsHandler()(job)).rejects.toBeInstanceOf(DelayedError);

      expect(sent).toHaveLength(1);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(100000);
    });

    it('pays when only the release of the reservation failed', async () => {
      const orderId = await createOrder('CANCELLED');
      let failRelease = true;
      const flaky = prisma.$extends({
        query: {
          payment: {
            async updateMany({ args, query }) {
              if (failRelease && JSON.stringify(args.data).includes('decrement')) {
                failRelease = false;
                throw new Error('Server has closed the connection');
              }
              return query(args);
            }
          }
        }
      }) as unknown as PrismaClient;
      answers.push(refusal);
      const job = refundJob(orderId);
      await expect(refundsHandler(flaky)(job)).rejects.toThrow('closed the connection');
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(100000);

      clockMs = 2 * MINUTE_MS;
      await refundsHandler()({ ...job, attemptsMade: 1 });

      expect(ledger).toHaveLength(1);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(100000);
    });

    it('sends only what is still owed when someone paid the rest in the meantime', async () => {
      const orderId = await createOrder('DELIVERED', owing(30000));
      const job = refundJob(orderId, { refundAmountPaise: 30000, recordedOwed: true });
      await runUntilKilled(job, false);
      await webhook(orderId, 'refund.processed', { providerRefundId: `rfnd_dash_${orderId}`, amount: 30000 });

      clockMs = 2 * MINUTE_MS;
      await refundsHandler()(job);

      expect(ledger).toHaveLength(0);
      expect(await paymentOf(orderId)).toMatchObject({
        refundedAmountPaise: 30000,
        refundPendingAmountPaise: 0,
        refundOwedPaise: 0
      });
    });
  });

  it('asks the provider first when an earlier version released the amount without a sure answer', async () => {
    const orderId = await createOrder('CANCELLED');
    // The provider took the refund, but neither the answer nor the first lookup came through.
    answers.push(async (refund) => {
      setTimeout(() => ledger.push(refund), 0);
      throw timeout();
    });
    const job = refundJob(orderId, { refundAmountPaise: 30000 });
    await expect(refundsHandler()(job)).rejects.toThrow('timeout');
    await releaseRefundReservation(prisma, {
      orderId,
      paymentId: (await paymentOf(orderId)).id,
      receipt: buildRefundReceipt(job, orderId),
      amountPaise: 30000
    });
    expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(0);

    // BullMQ hands a stalled job over with attemptsMade unchanged.
    const lookupsBefore = lookups;
    await refundsHandler()(job);

    expect(lookups).toBeGreaterThan(lookupsBefore);
    expect(sent).toHaveLength(1);
    expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);
  });

  it('reserves again under the same receipt in each slow retry round', async () => {
    const orderId = await createOrder('CANCELLED');
    const refuse = async () => {
      throw new PaymentProviderError({ provider: 'Razorpay', httpStatus: 400 });
    };
    answers.push(refuse, refuse);
    const job = refundJob(orderId);
    await expect(refundsHandler()(job)).rejects.toBeInstanceOf(DelayedError);
    await expect(refundsHandler()(job)).rejects.toBeInstanceOf(DelayedError);
    expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(0);
    await refundsHandler()(job);

    expect(new Set(sent.map(({ receipt }) => receipt)).size).toBe(1);
    expect(ledger).toHaveLength(1);
    expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(100000);
  });

  it('never sends again once the refund has settled, although the order still has a balance', async () => {
    const orderId = await createOrder('CANCELLED');
    const job = refundJob(orderId, { refundAmountPaise: 30000 });
    await refundsHandler()(job);
    await webhook(orderId, 'refund.processed', ledger[0]!);

    clockMs = 2 * MINUTE_MS;
    await refundsHandler()(job);

    expect(sent).toHaveLength(1);
    expect(await paymentOf(orderId)).toMatchObject({ refundedAmountPaise: 30000, refundPendingAmountPaise: 0 });
  });

  it('two refunds of one payment keep their own reservations', async () => {
    const orderId = await createOrder('DELIVERED', owing(50000));
    await refundsHandler()(refundJob(orderId, { refundAmountPaise: 30000, recordedOwed: true }));
    await refundsHandler()(refundJob(orderId, { refundAmountPaise: 20000, recordedOwed: true }));
    expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(50000);

    await webhook(orderId, 'refund.failed', ledger[1]!);
    expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);
    await webhook(orderId, 'refund.processed', ledger[0]!);
    expect(await paymentOf(orderId)).toMatchObject({
      refundPendingAmountPaise: 0,
      refundedAmountPaise: 30000,
      refundOwedPaise: 20000
    });
  });

  describe('a refund whose outcome is not known, while another one is open', () => {
    /** Refund A is held and the provider said nothing about it; refund B was accepted. */
    const twoOpenRefunds = async () => {
      const orderId = await createOrder('DELIVERED', owing(50000));
      const jobA = refundJob(orderId, recorded(30000));
      answers.push(async () => {
        throw timeout();
      });
      lookupError = timeout();
      expect(await run(jobA)).toBe('retry');
      lookupError = null;
      expect(await run(refundJob(orderId, recorded(20000)))).toBe('done');
      clockMs = 20 * MINUTE_MS;
      return { orderId, jobA };
    };

    it('is not sent any more once staff refunded the same amount in the Razorpay Dashboard (R5-1)', async () => {
      const { orderId, jobA } = await twoOpenRefunds();
      await webhook(orderId, 'refund.processed', { providerRefundId: `rfnd_dash_${orderId}`, amount: 30000 });

      expect(await run(jobA)).toBe('done');
      expect(sent.map(({ amount }) => amount)).toEqual([30000, 20000]);
      expect(ledger).toHaveLength(1);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(20000);

      await webhook(orderId, 'refund.processed', ledger[0]!);
      expect(await paymentOf(orderId)).toMatchObject({
        refundedAmountPaise: 50000,
        refundPendingAmountPaise: 0,
        refundOwedPaise: 0
      });
    });

    it('is still sent when the Dashboard refund was as large as the one the provider has', async () => {
      const { orderId, jobA } = await twoOpenRefunds();
      await prisma.payment.update({ where: { orderId }, data: { refundOwedPaise: 70000 } });
      await webhook(orderId, 'refund.processed', { providerRefundId: `rfnd_dash_${orderId}`, amount: 20000 });

      expect(await run(jobA)).toBe('done');
      expect(ledger.map(({ amount }) => amount)).toEqual([20000, 30000]);
    });
  });

  it('a job whose refund was booked long ago does not hold the money of another refund (R5-5)', async () => {
    const orderId = await createOrder('DELIVERED', owing(50000));
    const oldJob = refundJob(orderId, recorded(30000));
    answers.push(acceptedButNoAnswer);
    lookupError = timeout();
    expect(await run(oldJob)).toBe('retry');
    lookupError = null;
    // Core 0.10.0 gave the amount back at this point and booked the refund without closing the record.
    await releaseRefundReservation(prisma, {
      orderId,
      paymentId: (await paymentOf(orderId)).id,
      receipt: buildRefundReceipt(oldJob, orderId),
      amountPaise: 30000
    });
    await prisma.payment.update({
      where: { orderId },
      data: { status: 'PARTIALLY_REFUNDED', refundedAmountPaise: 30000, refundOwedPaise: 20000 }
    });
    await prisma.outboxMessage.create({
      data: {
        queueName: 'refunds',
        jobName: 'generate-credit-note',
        payload: { orderId },
        jobId: `generate-credit-note-${orderId}-${ledger[0]!.providerRefundId}`
      }
    });

    expect(await run(oldJob)).toBe('done');
    expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(0);
    expect(await run(refundJob(orderId, recorded(20000)))).toBe('done');
    expect(sent.map(({ amount }) => amount)).toEqual([30000, 20000]);
    expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(20000);
  });

  describe('refund.processed', () => {
    it('counts a refund once when its job runs twice, and adds up different refunds', async () => {
      const orderId = await createOrder('DELIVERED', { ...owing(90000), refundPendingAmountPaise: 90000 });
      const first = { providerRefundId: `rfnd_a_${orderId}`, amount: 50000 };

      await webhook(orderId, 'refund.processed', first);
      await webhook(orderId, 'refund.processed', first);
      expect(await paymentOf(orderId)).toMatchObject({
        refundedAmountPaise: 50000,
        refundPendingAmountPaise: 40000,
        status: 'PARTIALLY_REFUNDED'
      });

      await webhook(orderId, 'refund.processed', { providerRefundId: `rfnd_b_${orderId}`, amount: 40000 });
      expect(await paymentOf(orderId)).toMatchObject({ refundedAmountPaise: 90000, refundPendingAmountPaise: 0 });
    });

    it('does not release the reservation of another refund when its own was already released', async () => {
      const orderId = await createOrder('CANCELLED');
      let late: ProviderRefund | undefined;
      answers.push(async (refund) => {
        late = refund;
        throw timeout();
      }, refusal);
      const job = refundJob(orderId, { refundAmountPaise: 30000 });
      expect(await run(job)).toBe('retry');
      clockMs = 2 * MINUTE_MS;
      expect(await run(job)).toBe('delayed');
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(0);
      await refundsHandler()(refundJob(orderId, { refundAmountPaise: 20000 }));

      await webhook(orderId, 'refund.processed', late!);

      expect(await paymentOf(orderId)).toMatchObject({ refundedAmountPaise: 30000, refundPendingAmountPaise: 20000 });
    });
  });

  describe('refund.failed', () => {
    it('releases once and queues one retry when its job runs twice, even if the retry has reserved again', async () => {
      const orderId = await createOrder('DELIVERED', owing(30000));
      await refundsHandler()(refundJob(orderId, { refundAmountPaise: 30000, recordedOwed: true }));
      const failed = ledger[0]!;
      failed.status = 'failed';
      await webhook(orderId, 'refund.failed', failed);
      const [retry] = await retriesOf(orderId);
      await refundsHandler()(refundJob(orderId, retry!.payload as Record<string, unknown>, retry!.jobId!));
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);

      await webhook(orderId, 'refund.failed', failed);

      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);
      expect(await retriesOf(orderId)).toHaveLength(1);
      expect(alerts.filter((template) => template === 'RefundFailedAtProvider')).toHaveLength(1);
    });

    it('leaves the reservation in flight alone when the failed refund was made in the Razorpay Dashboard', async () => {
      const orderId = await createOrder('DELIVERED', owing(30000));
      await refundsHandler()(refundJob(orderId, { refundAmountPaise: 30000, recordedOwed: true }));

      await webhook(orderId, 'refund.failed', { providerRefundId: `rfnd_dash_${orderId}`, amount: 20000 });

      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);
      expect(await retriesOf(orderId)).toHaveLength(0);
      expect((await notesOf(orderId)).at(-1)).toMatch(/^Razorpay Dashboard refund failed \(20000 paise\)/);
    });

    it.each([['with its receipt', true], ['without any mark', false]])(
      'still retries a refund that was sent before reservations were recorded, %s',
      async (_label, marked) => {
        const orderId = await createOrder('DELIVERED', { ...owing(30000), refundPendingAmountPaise: 30000 });
        const job = refundJob(orderId, { refundAmountPaise: 30000, recordedOwed: true });
        await webhook(orderId, 'refund.failed', {
          providerRefundId: `rfnd_old_${orderId}`,
          amount: 30000,
          ...(marked ? { receipt: buildRefundReceipt(job, orderId) } : {})
        });

        expect(await paymentOf(orderId)).toMatchObject({ refundPendingAmountPaise: 0, refundOwedPaise: 30000 });
        expect(await retriesOf(orderId)).toHaveLength(1);
      }
    );

    it('pays once when it arrives while the answer to the refund call is lost', async () => {
      const orderId = await createOrder('DELIVERED', owing(30000));
      answers.push(async (refund) => {
        ledger.push({ ...refund, status: 'failed' });
        await webhook(orderId, 'refund.failed', refund);
        throw timeout();
      });
      const job = refundJob(orderId, { refundAmountPaise: 30000, recordedOwed: true });
      await refundsHandler()(job).catch(() => undefined);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(0);

      await refundsHandler()({ ...job, attemptsMade: 1 });
      const [retry] = await retriesOf(orderId);
      await refundsHandler()(refundJob(orderId, retry!.payload as Record<string, unknown>, retry!.jobId!));

      expect(ledger.filter(({ status }) => status !== 'failed')).toHaveLength(1);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);
    });
  });

  describe('the provider can neither answer the refund call nor say whether it has the refund', () => {
    it('keeps the amount reserved, so "Retry refund" cannot send it a second time', async () => {
      const orderId = await createOrder('DELIVERED', owing(30000));
      const job = refundJob(orderId, recorded(30000));
      answers.push(acceptedButNoAnswer);
      lookupError = timeout();
      expect(await run(job)).toBe('retry');
      clockMs = 2 * MINUTE_MS;
      expect(await run(job)).toBe('retry');
      expect(await run(job)).toBe('delayed');

      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);
      expect(await retryRefund(orderId)).toBe(409);

      lookupError = null;
      clockMs = 20 * MINUTE_MS;
      expect(await run(job)).toBe('done');
      expect(sent).toHaveLength(1);
      await webhook(orderId, 'refund.processed', ledger[0]!);
      expect(await paymentOf(orderId)).toMatchObject({
        refundedAmountPaise: 30000,
        refundPendingAmountPaise: 0,
        refundOwedPaise: 0
      });
    });

    it('sends the refund in a later round when it turns out that it never arrived', async () => {
      const orderId = await createOrder('CANCELLED');
      const job = refundJob(orderId);
      answers.push(async () => {
        throw timeout();
      });
      lookupError = timeout();
      job.opts.attempts = 1;
      expect(await run(job)).toBe('delayed');
      expect(sent).toHaveLength(1);

      lookupError = null;
      clockMs = 20 * MINUTE_MS;
      expect(await run(job)).toBe('done');

      expect(paidOut()).toBe(100000);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(100000);
    });

    it('does not trust a "no such refund" given while the refund may still be on its way', async () => {
      const orderId = await createOrder('DELIVERED', owing(30000));
      const job = refundJob(orderId, recorded(30000));
      let onItsWay: ProviderRefund | undefined;
      answers.push(async (refund) => {
        onItsWay = refund;
        throw timeout();
      });

      expect(await run(job)).toBe('retry');
      expect(lookups).toBe(1);
      expect(await run(job)).toBe('delayed');
      expect(await retryRefund(orderId)).toBe(409);
      ledger.push(onItsWay!);
      clockMs = 2 * MINUTE_MS;
      expect(await run(job)).toBe('done');

      expect(sent).toHaveLength(1);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);
    });

    it('does not take a refused question for the answer that there is no refund', async () => {
      const orderId = await createOrder('CANCELLED');
      const job = refundJob(orderId, { refundAmountPaise: 30000 });
      await runUntilKilled(job, true);
      lookupError = new PaymentProviderError({ provider: 'Razorpay', httpStatus: 401 });
      clockMs = 2 * MINUTE_MS;

      expect(await run(job)).toBe('delayed');

      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);
      expect(await retryRefund(orderId)).toBe(409);
    });

    it('still holds the amount when the retries end, and tells the merchant to look at the payment', async () => {
      const orderId = await createOrder('CANCELLED');
      const job = refundJob(orderId, { autoRetryRound: REFUND_AUTO_RETRY_DELAYS_MS.length });
      job.attemptsMade = 2;
      // The lookup before the refund is sent still works, the one after it does not.
      answers.push((refund) => {
        lookupError = timeout();
        return acceptedButNoAnswer(refund);
      });

      expect(await run(job)).toBe('done');

      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(100000);
      expect((await notesOf(orderId)).at(-1)).toMatch(/^Refund still owed \(100000 paise\).*Razorpay Dashboard/);
      expect(alerts).toEqual(['RefundsWorkerTerminalFailure']);
      // The refund did arrive, and its webhook settles it without the job.
      await webhook(orderId, 'refund.processed', ledger[0]!);
      expect(await paymentOf(orderId)).toMatchObject({ status: 'REFUNDED', refundPendingAmountPaise: 0 });
    });

    it('says nothing about a failure when the refund has settled meanwhile', async () => {
      const orderId = await createOrder('CANCELLED');
      const job = refundJob(orderId);
      job.attemptsMade = 2;
      answers.push(async (refund) => {
        ledger.push(refund);
        await webhook(orderId, 'refund.processed', refund);
        lookupError = timeout();
        throw timeout();
      });

      expect(await run(job)).toBe('done');

      expect((await notesOf(orderId)).filter((note) => note.startsWith('Refund failed'))).toHaveLength(0);
      expect(alerts).toHaveLength(0);
    });
  });

  describe('a late refund.failed of an earlier try', () => {
    /** The first try was accepted without an answer and then failed at the provider. */
    async function sendTwice(answerToSecond?: (refund: ProviderRefund) => Promise<ProviderRefund>) {
      const orderId = await createOrder('DELIVERED', owing(30000));
      const job = refundJob(orderId, recorded(30000));
      answers.push(acceptedButNoAnswer);
      lookupError = timeout();
      await run(job);
      lookupError = null;
      ledger[0]!.status = 'failed';
      if (answerToSecond) answers.push(answerToSecond);
      clockMs = 2 * MINUTE_MS;
      const outcome = await run(job);
      expect(sent).toHaveLength(2);
      return { orderId, job, outcome };
    }

    async function runQueuedRetries(orderId: string) {
      for (const { payload, jobId } of await retriesOf(orderId)) {
        await run(refundJob(orderId, payload as Record<string, unknown>, jobId!));
      }
    }

    it('leaves the refund that was sent after it alone', async () => {
      const { orderId } = await sendTwice();

      await webhook(orderId, 'refund.failed', ledger[0]!);
      await runQueuedRetries(orderId);

      expect(paidOut()).toBe(30000);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);

      // The one it stands for does count.
      ledger[1]!.status = 'failed';
      await webhook(orderId, 'refund.failed', ledger[1]!);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(0);
      await runQueuedRetries(orderId);
      expect(paidOut()).toBe(30000);
    });

    it('also when the later refund was only found by asking', async () => {
      const { orderId, outcome } = await sendTwice(acceptedButNoAnswer);
      expect(outcome).toBe('done');

      await webhook(orderId, 'refund.failed', ledger[0]!);
      await runQueuedRetries(orderId);

      expect(paidOut()).toBe(30000);
    });

    it('also while nobody knows whether the later refund arrived', async () => {
      const { orderId, job } = await sendTwice((refund) => {
        lookupError = timeout();
        return acceptedButNoAnswer(refund);
      });

      await webhook(orderId, 'refund.failed', ledger[0]!);
      lookupError = null;
      await runQueuedRetries(orderId);
      clockMs = 10 * MINUTE_MS;
      await run(job);

      expect(paidOut()).toBe(30000);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);
    });

    it('sends again when the failure of the later refund comes before its own answer', async () => {
      const { orderId, job, outcome } = await sendTwice(async (refund) => {
        ledger.push({ ...refund, status: 'failed' });
        await webhook(orderIds.at(-1)!, 'refund.failed', refund);
        return refund;
      });
      expect(outcome).toBe('delayed');
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(0);

      await run(job);

      expect(paidOut()).toBe(30000);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(30000);
    });
  });

  it('pays the whole order when it is cancelled while a part refund is cut off', async () => {
    const orderId = await createOrder('CONFIRMED', owing(30000));
    const partRefund = refundJob(orderId, recorded(30000));
    await runUntilKilled(partRefund, false);
    await prisma.order.update({ where: { id: orderId }, data: { status: 'CANCELLED' } });
    await run(refundJob(orderId));
    expect(paidOut()).toBe(70000);
    await webhook(orderId, 'refund.processed', ledger[0]!);

    clockMs = 2 * MINUTE_MS;
    expect(await run(partRefund)).toBe('done');

    expect(paidOut()).toBe(100000);
    await webhook(orderId, 'refund.processed', ledger[1]!);
    expect(await paymentOf(orderId)).toMatchObject({ status: 'REFUNDED', refundPendingAmountPaise: 0 });
  });

  describe('the database goes away while a refund is refused', () => {
    const goneClient = () =>
      prisma.$extends({
        query: {
          $allOperations: async () => {
            throw new Error("Can't reach database server");
          }
        }
      }) as unknown as PrismaClient;

    async function refusedWhileGone() {
      const orderId = await createOrder('CANCELLED');
      let gone = false;
      const flaky = prisma.$extends({
        query: {
          $allOperations: ({ args, query }) =>
            gone ? Promise.reject(new Error("Can't reach database server")) : (query(args) as Promise<unknown>)
        }
      }) as unknown as PrismaClient;
      const job = refundJob(orderId);
      answers.push(() => {
        gone = true;
        return refusal();
      });
      expect(await run(job, flaky)).toBe('retry');
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(100000);
      return { orderId, job };
    }

    it('tries again some minutes later instead of giving up, with one alert', async () => {
      const { orderId, job } = await refusedWhileGone();
      expect(await run(job, goneClient())).toBe('retry');
      expect(await run(job, goneClient())).toBe('delayed');
      expect(await run(job, goneClient())).toBe('delayed');
      expect(alerts).toHaveLength(1);

      clockMs = 10 * MINUTE_MS;
      expect(await run(job)).toBe('done');

      expect(paidOut()).toBe(100000);
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(100000);
    });

    it('gives up after the retry window', async () => {
      const { job } = await refusedWhileGone();
      job.attemptsMade = 2;
      expect(await run(job, goneClient())).toBe('delayed');

      clockMs = 4 * 24 * 60 * MINUTE_MS;
      expect(await run(job, goneClient())).toBe('failed');
    });
  });

  describe('a late answer about a refund whose amount was already given back', () => {
    it('refund.failed leaves the refund under way its amount and queues nothing', async () => {
      const orderId = await createOrder('CANCELLED');
      const job = refundJob(orderId, { refundAmountPaise: 30000 });
      answers.push(acceptedButNoAnswer);
      lookupError = timeout();
      expect(await run(job)).toBe('retry');
      lookupError = null;
      await releaseRefundReservation(prisma, {
        orderId,
        paymentId: (await paymentOf(orderId)).id,
        receipt: buildRefundReceipt(job, orderId),
        amountPaise: 30000
      });
      expect(await run(refundJob(orderId, { refundAmountPaise: 20000 }))).toBe('done');

      await webhook(orderId, 'refund.failed', ledger[0]!);

      expect(await paymentOf(orderId)).toMatchObject({ refundedAmountPaise: 0, refundPendingAmountPaise: 20000 });
      expect(await retriesOf(orderId)).toHaveLength(0);
    });

    it('nothing stays under way once the whole payment went back', async () => {
      const orderId = await createOrder('CANCELLED');
      let late: ProviderRefund | undefined;
      answers.push(async (refund) => {
        late = refund;
        throw timeout();
      }, refusal);
      const job = refundJob(orderId);
      expect(await run(job)).toBe('retry');
      clockMs = 2 * MINUTE_MS;
      expect(await run(job)).toBe('delayed');
      expect(await run(refundJob(orderId, { refundAmountPaise: 20000 }))).toBe('done');
      expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(20000);

      await webhook(orderId, 'refund.processed', late!);

      expect(await paymentOf(orderId)).toMatchObject({
        status: 'REFUNDED',
        refundedAmountPaise: 100000,
        refundPendingAmountPaise: 0
      });
    });
  });

  it('a job reserves only what it does not hold and what is not settled, and only held amounts are counted', async () => {
    const orderId = await createOrder('CANCELLED');
    const { id: paymentId, providerPaymentId } = await paymentOf(orderId);
    const hold = (receipt: string, amountPaise: number) =>
      prisma.$transaction((tx) =>
        holdRefundReservation(tx, { orderId, receipt, paymentId, providerPaymentId: providerPaymentId!, amountPaise })
      );
    const held = () => prisma.$transaction((tx) => sumHeldReservations(tx, orderId));

    expect(await hold('a', 30000)).toBe(true);
    expect(await hold('b', 20000)).toBe(true);
    expect(await hold('a', 30000)).toBe(false);
    expect(await held()).toBe(50000);

    await releaseRefundReservation(prisma, { orderId, paymentId, receipt: 'b', amountPaise: 20000 });
    expect(await held()).toBe(30000);
    expect(await hold('b', 25000)).toBe(true);
    expect(await held()).toBe(55000);

    await prisma.$transaction((tx) => closeRefundReservation(tx, orderId, 'a'));
    expect(await hold('a', 30000)).toBe(false);
    expect(await held()).toBe(25000);
  });

  it('does not end a job from before reservations that is still retrying', async () => {
    const orderId = await createOrder('CANCELLED');
    const job = refundJob(orderId, { autoRetryRound: 2 });

    await webhook(orderId, 'refund.failed', {
      providerRefundId: `rfnd_old_${orderId}`,
      amount: 100000,
      receipt: buildRefundReceipt(job, orderId)
    });
    expect(await retriesOf(orderId)).toHaveLength(0);
    expect(await run(job)).toBe('done');

    expect(paidOut()).toBe(100000);
  });

  it('still retries a failed refund whose record does not say which refund it stands for', async () => {
    const orderId = await createOrder('DELIVERED', owing(30000));
    await run(refundJob(orderId, recorded(30000)));
    const { id, responsePayload } = await recordOf(orderId);
    const { paymentId, providerPaymentId, amountPaise } = responsePayload as Record<string, string | number>;
    await prisma.idempotencyRecord.update({
      where: { id },
      data: { responsePayload: { paymentId: paymentId!, providerPaymentId: providerPaymentId!, amountPaise: amountPaise! } }
    });

    await webhook(orderId, 'refund.failed', ledger[0]!);

    expect((await paymentOf(orderId)).refundPendingAmountPaise).toBe(0);
    expect(await retriesOf(orderId)).toHaveLength(1);
  });
});
