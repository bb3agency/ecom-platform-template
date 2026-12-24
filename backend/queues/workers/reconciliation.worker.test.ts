import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildHealJobId, createReconciliationWorker } from './reconciliation.worker';

type ReconciliationDeps = NonNullable<Parameters<typeof createReconciliationWorker>[1]>;
type ReconciliationWorkerType = NonNullable<ReconciliationDeps['Worker']>;
type ReconciliationPrismaType = NonNullable<ReconciliationDeps['PrismaClient']>;
type ReconciliationQueueType = NonNullable<ReconciliationDeps['Queue']>;

describe('reconciliation worker', () => {
  const originalAutoHealEnv = process.env.RECONCILIATION_AUTO_HEAL_ISSUES;
  let processor: undefined | ((job: { name: string }) => Promise<void>);
  let failedHandler: ((job: unknown, error: Error) => void) | undefined;
  let orders: Array<Record<string, unknown>> = [];
  const issueCreate = vi.fn();
  const issueFindFirst = vi.fn();
  const issueUpdateMany = vi.fn(async () => ({ count: 0 }));
  const issueFindMany = vi.fn(async (): Promise<Array<{ id: string; aggregateRef: string }>> => []);
  const orderFindMany = vi.fn(async (): Promise<Array<Record<string, unknown>>> => orders);
  const inboxFindMany = vi.fn(async (): Promise<Array<Record<string, unknown>>> => []);
  const paymentFindMany = vi.fn(async (): Promise<Array<Record<string, unknown>>> => []);
  const outboxFindFirst = vi.fn(async (_args: unknown): Promise<{ id: string } | null> => null);
  let queueCtorArgs: Array<[string, Record<string, unknown>]> = [];
  const orderUpdate = vi.fn(async () => undefined);
  const orderUpdateMany = vi.fn(async () => ({ count: 1 }));
  const orderStatusHistoryCreate = vi.fn(async () => undefined);
  const inventoryUpdateMany = vi.fn(async () => ({ count: 1 }));
  // A stock restore now writes a movement ledger row, so the fake transaction needs the
  // read-back that snapshots before/after and the ledger insert alongside the updateMany.
  const inventoryFindUnique = vi.fn(async () => ({
    quantity: 10,
    lowStockThreshold: 5,
    lowStockAlerted: false
  }));
  const inventoryAdjustmentCreate = vi.fn(async () => undefined);
  const orderFindUnique = vi.fn(async (): Promise<Record<string, unknown>> => ({
    id: 'order_refund',
    status: 'CONFIRMED',
    paymentMode: 'PREPAID',
    items: [{ variantId: 'variant_1', quantity: 1 }],
    statusHistory: [{ triggeredBy: 'PAYMENT_WEBHOOK' }]
  }));
  const transactionFn = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      order: {
        updateMany: orderUpdateMany,
        update: orderUpdate,
        findUnique: orderFindUnique
      },
      inventory: {
        updateMany: inventoryUpdateMany,
        findUnique: inventoryFindUnique
      },
      inventoryAdjustment: { findUnique: async () => null, create: inventoryAdjustmentCreate },
      orderStatusHistory: { create: orderStatusHistoryCreate, findFirst: vi.fn(async () => null) },
      cart: { findFirst: vi.fn(async () => ({ id: 'cart_1' })) },
      cartReservation: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      couponUsage: {
        findMany: vi.fn(async () => []),
        delete: vi.fn(async () => undefined)
      },
      coupon: { update: vi.fn(async () => undefined) }
    })
  );
  const queueAdd = vi.fn(async () => undefined);
  const queueClose = vi.fn(async () => undefined);

  function MockWorker(_name: string, proc: (job: { name: string }) => Promise<void>) {
    processor = proc;
    return { on: (event: string, handler: (job: unknown, error: Error) => void) => { if (event === 'failed') failedHandler = handler; } };
  }

  function MockPrismaClient() {
    return {
      $transaction: transactionFn,
      order: {
        findMany: orderFindMany,
        update: orderUpdate,
        updateMany: orderUpdateMany
      },
      reconciliationIssue: {
        findFirst: issueFindFirst,
        findMany: issueFindMany,
        create: issueCreate,
        updateMany: issueUpdateMany
      },
      payment: { findMany: paymentFindMany },
      outboxMessage: { findFirst: outboxFindFirst },
      webhookInboxEvent: {
        findMany: inboxFindMany,
        updateMany: vi.fn(async () => ({ count: 0 }))
      }
    };
  }

  function MockQueue(name: string, opts: Record<string, unknown>) {
    queueCtorArgs.push([name, opts]);
    return { add: queueAdd, close: queueClose };
  }

  const sendTechnicalFailureAlert = vi.fn().mockResolvedValue(undefined);

  const workerDeps = {
    Worker: MockWorker as unknown as ReconciliationWorkerType,
    PrismaClient: MockPrismaClient as unknown as ReconciliationPrismaType,
    Queue: MockQueue as unknown as ReconciliationQueueType,
    sendTechnicalFailureAlert
  };

  beforeEach(() => {
    processor = undefined;
    failedHandler = undefined;
    sendTechnicalFailureAlert.mockReset();
    process.env.RECONCILIATION_AUTO_HEAL_ISSUES = 'ORDER_SHIPPED_WITHOUT_SHIPMENT,PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED,REFUNDED_STATUS_MISMATCH,STALE_PENDING_PAYMENT,STALE_PAYMENT_FAILED,CONFIRMED_ORDER_NOT_PROCESSED';
    orders = [];
    outboxFindFirst.mockReset().mockResolvedValue(null);
    issueCreate.mockReset();
    issueFindFirst.mockReset();
    issueUpdateMany.mockReset();
    orderUpdate.mockReset();
    orderUpdateMany.mockReset();
    orderStatusHistoryCreate.mockReset();
    // mockReset() clears the implementation too, so the row count the ledger's guard reads
    // has to be re-seeded or updateMany resolves undefined.
    inventoryUpdateMany.mockReset();
    inventoryUpdateMany.mockResolvedValue({ count: 1 });
    inventoryFindUnique.mockReset();
    inventoryFindUnique.mockResolvedValue({
      quantity: 10,
      lowStockThreshold: 5,
      lowStockAlerted: false
    });
    inventoryAdjustmentCreate.mockReset();
    orderFindUnique.mockReset();
    transactionFn.mockClear();
    queueAdd.mockReset();
    queueClose.mockReset();
    issueFindFirst.mockResolvedValue(null);
    issueUpdateMany.mockResolvedValue({ count: 0 });
    issueFindMany.mockReset();
    issueFindMany.mockResolvedValue([]);
    orderFindMany.mockReset();
    orderFindMany.mockImplementation(async () => orders);
    queueCtorArgs = [];
  });

  afterEach(() => {
    if (originalAutoHealEnv === undefined) {
      delete process.env.RECONCILIATION_AUTO_HEAL_ISSUES;
      return;
    }
    process.env.RECONCILIATION_AUTO_HEAL_ISSUES = originalAutoHealEnv;
  });

  it('the hourly check reports a refund that has been waiting for days', async () => {
    createReconciliationWorker({} as never, workerDeps);
    paymentFindMany.mockResolvedValueOnce([
      {
        id: 'payment_1',
        orderId: 'order_1',
        providerPaymentId: 'pay_1',
        refundPendingAmountPaise: 5000,
        updatedAt: new Date(0),
        order: { orderNumber: 'ORD-1' }
      }
    ]);

    await processor?.({ name: 'run-order-lifecycle-check' });

    expect(issueCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ issueType: 'REFUND_PENDING_TOO_LONG' })
    });
  });

  it('runs the stuck webhook inbox sweep (only) for reclaim-stuck-webhook-inbox jobs', async () => {
    createReconciliationWorker({} as never, workerDeps);
    inboxFindMany.mockClear();

    await processor?.({ name: 'reclaim-stuck-webhook-inbox' });

    expect(inboxFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PROCESSING', updatedAt: { lt: expect.any(Date) } })
      })
    );
    // The order lifecycle scan does not run for the sweep job.
    expect(orderFindMany).not.toHaveBeenCalled();
  });

  it('creates classification-enriched issues for mismatches', async () => {
    createReconciliationWorker({} as never, workerDeps);
    orders = [
      {
        id: 'order_1',
        status: 'CONFIRMED',
        createdAt: new Date(),
        payment: { status: 'REFUNDED' },
        shipment: null
      }
    ];

    await processor?.({ name: 'run-order-lifecycle-check' });

    expect(issueCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          issueType: 'ORDER_CONFIRMED_WITHOUT_CAPTURED_PAYMENT',
          details: expect.objectContaining({ severity: 'critical' })
        })
      })
    );
  });

  it.each([
    ['confirmed for days with no shipment', 'CONFIRMED'],
    ['shipped with no shipment row', 'SHIPPED']
  ])('raises nothing for an order placed without delivery: %s', async (_name, status) => {
    createReconciliationWorker({} as never, workerDeps);
    const order = {
      id: 'order_1',
      status,
      paymentMode: 'PREPAID',
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      payment: { status: 'CAPTURED' },
      shipment: null,
      statusHistory: [
        { triggeredBy: 'SYSTEM', fromStatus: null, toStatus: 'CONFIRMED' },
        { triggeredBy: 'PREPAID_CONFIRMED', fromStatus: 'CONFIRMED', toStatus: 'CONFIRMED' }
      ]
    };
    orders = [{ ...order, deliveryEnabled: false }];
    await processor?.({ name: 'run-order-lifecycle-check' });
    expect(issueCreate).not.toHaveBeenCalled();

    // The same order WITH delivery is still reported when it claims to be shipped.
    orders = [{ ...order, deliveryEnabled: true }];
    await processor?.({ name: 'run-order-lifecycle-check' });
    expect(issueCreate).toHaveBeenCalledTimes(status === 'SHIPPED' ? 1 : 0);
  });

  it.each(['CAPTURED', 'PARTIALLY_REFUNDED'])('auto-heals orders stuck in pending payment whose payment is %s by enqueuing process-order-update', async (paymentStatus) => {
    createReconciliationWorker({} as never, workerDeps);
    orders = [
      {
        id: 'order_auto',
        status: 'PENDING_PAYMENT',
        createdAt: new Date(),
        updatedAt: new Date(),
        payment: { status: paymentStatus },
        shipment: null
      }
    ];

    await processor?.({ name: 'run-order-lifecycle-check' });

    expect(issueCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ issueType: 'PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED' })
    });

    expect(queueAdd).toHaveBeenCalledWith(
      'process-order-update',
      expect.objectContaining({
        orderId: 'order_auto',
        toStatus: 'CONFIRMED',
        triggeredBy: 'RECONCILIATION'
      }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^reconcile-process-order-update-order_auto-\d+$/)
      })
    );
    expect(orderUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'CONFIRMED' } })
    );
  });

  it('auto-heals captured payment orders stuck in payment failed by enqueuing process-order-update', async () => {
    createReconciliationWorker({} as never, workerDeps);
    orders = [
      {
        id: 'order_failed_captured',
        status: 'PAYMENT_FAILED',
        createdAt: new Date(),
        updatedAt: new Date(),
        payment: { status: 'CAPTURED' },
        shipment: null
      }
    ];

    await processor?.({ name: 'run-order-lifecycle-check' });

    expect(queueAdd).toHaveBeenCalledWith(
      'process-order-update',
      expect.objectContaining({
        orderId: 'order_failed_captured',
        toStatus: 'CONFIRMED',
        triggeredBy: 'RECONCILIATION'
      }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^reconcile-process-order-update-order_failed_captured-\d+$/)
      })
    );
  });

  it('leaves the mail about a lost job to the handler that covers every queue', () => {
    createReconciliationWorker({} as never, workerDeps);
    expect(failedHandler).toBeUndefined();
  });

  it('does not auto-heal partially refunded payments to refunded order status', async () => {
    createReconciliationWorker({} as never, workerDeps);
    orders = [
      {
        id: 'order_partial_refund',
        status: 'DELIVERED',
        createdAt: new Date(),
        payment: { status: 'PARTIALLY_REFUNDED' },
        shipment: null
      }
    ];

    await processor?.({ name: 'run-order-lifecycle-check' });

    expect(orderUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order_partial_refund' },
        data: { status: 'REFUNDED' }
      })
    );
  });

  it('does not cancel stale pending orders when payment is already captured', async () => {
    createReconciliationWorker({} as never, workerDeps);
    orders = [
      {
        id: 'order_stale_captured',
        status: 'PENDING_PAYMENT',
        createdAt: new Date(Date.now() - 45 * 60 * 1000),
        updatedAt: new Date(Date.now() - 45 * 60 * 1000),
        payment: { status: 'CAPTURED' },
        shipment: null
      }
    ];

    await processor?.({ name: 'run-order-lifecycle-check' });

    expect(queueAdd).toHaveBeenCalledWith(
      'process-order-update',
      expect.objectContaining({ orderId: 'order_stale_captured' }),
      expect.anything()
    );
    expect(orderUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'order_stale_captured', status: 'PENDING_PAYMENT' }),
        data: { status: 'CANCELLED' }
      })
    );
  });

  it('auto-cancels stale payment failed orders and clears coupon links', async () => {
    createReconciliationWorker({} as never, workerDeps);
    orders = [
      {
        id: 'order_stale_failed',
        status: 'PAYMENT_FAILED',
        createdAt: new Date(Date.now() - 45 * 60 * 1000),
        updatedAt: new Date(Date.now() - 45 * 60 * 1000),
        payment: { status: 'FAILED' },
        shipment: null
      }
    ];

    await processor?.({ name: 'run-order-lifecycle-check' });

    expect(orderUpdateMany).toHaveBeenCalledWith({
      where: { id: 'order_stale_failed', status: 'PAYMENT_FAILED', updatedAt: expect.any(Date) },
      data: { status: 'CANCELLED' }
    });
    expect(orderUpdate).toHaveBeenCalledWith({
      where: { id: 'order_stale_failed' },
      data: { coupons: { set: [] } }
    });
  });

  it('restores inventory when auto-healing refunded status mismatch on confirmed orders', async () => {
    createReconciliationWorker({} as never, workerDeps);
    orders = [
      {
        id: 'order_refund',
        status: 'CONFIRMED',
        createdAt: new Date(),
        payment: { status: 'REFUNDED' },
        shipment: null
      }
    ];

    await processor?.({ name: 'run-order-lifecycle-check' });

    expect(inventoryUpdateMany).toHaveBeenCalled();
    expect(orderUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'order_refund' }),
        data: { status: 'REFUNDED' }
      })
    );
  });

  describe('refunded status mismatch respects the state machine (finding 5)', () => {
    const refunded = (status: string) => ({
      id: 'order_x',
      status,
      createdAt: new Date(),
      payment: { status: 'REFUNDED' },
      shipment: null
    });

    it.each(['SHIPPED', 'OUT_FOR_DELIVERY'])('never force-writes a %s order to REFUNDED; it stays listed for a person', async (status) => {
      createReconciliationWorker({} as never, workerDeps);
      orders = [refunded(status)];

      await processor?.({ name: 'run-order-lifecycle-check' });

      expect(orderUpdateMany).not.toHaveBeenCalled();
      expect(issueCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          issueType: 'REFUNDED_STATUS_MISMATCH',
          details: expect.objectContaining({ healPolicy: 'manual_review' })
        })
      });
    });

    it('never restocks an order placed without delivery: the goods may be gone', async () => {
      createReconciliationWorker({} as never, workerDeps);
      orders = [refunded('CONFIRMED')];
      orderFindUnique.mockResolvedValue({
        id: 'order_x',
        status: 'CONFIRMED',
        paymentMode: 'PREPAID',
        deliveryEnabled: false,
        items: [{ variantId: 'v1', quantity: 2 }],
        shipment: null,
        statusHistory: []
      });

      await processor?.({ name: 'run-order-lifecycle-check' });

      expect(orderUpdateMany).toHaveBeenCalledWith({
        where: { id: 'order_x', status: 'CONFIRMED' },
        data: { status: 'REFUNDED' }
      });
      expect(inventoryUpdateMany).not.toHaveBeenCalled();
    });

    it('writes a history row and claims the exact prior status when it heals', async () => {
      createReconciliationWorker({} as never, workerDeps);
      orders = [refunded('DELIVERED')];
      orderFindUnique.mockResolvedValue({
        id: 'order_x', status: 'DELIVERED', paymentMode: 'PREPAID', items: [], statusHistory: []
      });

      await processor?.({ name: 'run-order-lifecycle-check' });

      expect(orderUpdateMany).toHaveBeenCalledWith({
        where: { id: 'order_x', status: 'DELIVERED' },
        data: { status: 'REFUNDED' }
      });
      expect(orderStatusHistoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ fromStatus: 'DELIVERED', toStatus: 'REFUNDED', triggeredBy: 'RECONCILIATION' })
      });
    });
  });

  describe('stale checkout kill switches are per status (finding 14)', () => {
    const stale = (status: string) => ({
      id: `order_${status}`,
      status,
      createdAt: new Date(Date.now() - 45 * 60 * 1000),
      updatedAt: new Date(Date.now() - 45 * 60 * 1000),
      payment: null,
      shipment: null
    });

    it.each([
      ['STALE_PENDING_PAYMENT', 'PENDING_PAYMENT'],
      ['STALE_PAYMENT_FAILED', 'PAYMENT_FAILED']
    ])('%s alone cancels only %s orders', async (key, status) => {
      process.env.RECONCILIATION_AUTO_HEAL_ISSUES = key;
      createReconciliationWorker({} as never, workerDeps);
      orders = [stale('PENDING_PAYMENT'), stale('PAYMENT_FAILED')];

      await processor?.({ name: 'run-order-lifecycle-check' });

      expect(orderUpdateMany).toHaveBeenCalledTimes(1);
      expect(orderUpdateMany).toHaveBeenCalledWith({
        where: { id: `order_${status}`, status, updatedAt: expect.any(Date) },
        data: { status: 'CANCELLED' }
      });
    });

    it('both are on by default', async () => {
      delete process.env.RECONCILIATION_AUTO_HEAL_ISSUES;
      createReconciliationWorker({} as never, workerDeps);
      orders = [stale('PENDING_PAYMENT'), stale('PAYMENT_FAILED')];
      await processor?.({ name: 'run-order-lifecycle-check' });
      expect(orderUpdateMany).toHaveBeenCalledTimes(2);
    });
  });

  describe('an unpaid order is abandoned 30 minutes after its last change', () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000);

    it.each([
      ['PENDING_PAYMENT', 'placed 5 minutes ago', 5, 5, false],
      ['PAYMENT_FAILED', 'placed 5 minutes ago', 5, 5, false],
      ['PENDING_PAYMENT', 'placed 2 hours ago, being paid again since a minute', 120, 1, false],
      ['PENDING_PAYMENT', 'placed 2 hours ago, last tried 31 minutes ago', 120, 31, true],
      ['PAYMENT_FAILED', 'placed 2 hours ago, last tried 31 minutes ago', 120, 31, true]
    ])('%s, %s', async (status, _label, placed, changed, abandoned) => {
      createReconciliationWorker({} as never, workerDeps);
      const updatedAt = minutesAgo(changed);
      orders = [
        {
          id: 'order_unpaid',
          status,
          paymentMode: 'PREPAID',
          createdAt: minutesAgo(placed),
          updatedAt,
          payment: { status: 'CREATED', updatedAt: minutesAgo(changed) },
          shipment: null
        }
      ];

      await processor?.({ name: 'run-order-lifecycle-check' });

      expect(issueCreate).toHaveBeenCalledTimes(abandoned ? 1 : 0);
      expect(orderUpdateMany.mock.calls).toEqual(
        // Only while the order is still as it was read (V8-2).
        abandoned ? [[{ where: { id: 'order_unpaid', status, updatedAt }, data: { status: 'CANCELLED' } }]] : []
      );
    });
  });

  describe('confirmed but never processed (finding 9)', () => {
    const born = { fromStatus: null, toStatus: 'CONFIRMED', triggeredBy: 'SYSTEM' };
    const unprocessed = (over: Record<string, unknown> = {}) => ({
      id: 'order_u',
      status: 'CONFIRMED',
      paymentMode: 'PREPAID',
      createdAt: new Date(Date.now() - 20 * 60 * 1000),
      payment: { status: 'CAPTURED' },
      shipment: null,
      statusHistory: [born],
      ...over
    });
    const issueTypes = () =>
      issueCreate.mock.calls.map(([arg]) => (arg as { data: { issueType: string } }).data.issueType);

    it.each([
      ['PREPAID', 'PREPAID_CONFIRMED', { status: 'CAPTURED' }],
      ['COD', 'COD_ORDER_CREATED', { status: 'CREATED' }]
    ])('%s: raises a critical issue and re-queues the side effects as %s', async (paymentMode, triggeredBy, payment) => {
      createReconciliationWorker({} as never, workerDeps);
      orders = [unprocessed({ paymentMode, payment })];

      await processor?.({ name: 'run-order-lifecycle-check' });

      expect(issueTypes()).toEqual(['CONFIRMED_ORDER_NOT_PROCESSED']);
      expect(queueAdd).toHaveBeenCalledWith(
        'process-order-update',
        expect.objectContaining({ orderId: 'order_u', toStatus: 'CONFIRMED', triggeredBy }),
        { jobId: expect.stringMatching(/^reconcile-unprocessed-[^:]+$/) }
      );
    });

    it.each([
      ['processed', { statusHistory: [born, { fromStatus: 'CONFIRMED', toStatus: 'CONFIRMED', triggeredBy: 'PREPAID_CONFIRMED' }] }],
      ['still inside the grace period', { createdAt: new Date(Date.now() - 5 * 60 * 1000) }],
      ['confirmed by the old webhook flow', { statusHistory: [{ fromStatus: null, toStatus: 'PENDING_PAYMENT', triggeredBy: 'SYSTEM' }] }]
    ])('leaves an order alone that is %s, however long it stays CONFIRMED', async (_label, over) => {
      createReconciliationWorker({} as never, workerDeps);
      orders = [unprocessed(over)];
      await processor?.({ name: 'run-order-lifecycle-check' });
      expect(issueCreate).not.toHaveBeenCalled();
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it('is reported but not repaired while its repair is switched off', async () => {
      process.env.RECONCILIATION_AUTO_HEAL_ISSUES = 'STALE_PENDING_PAYMENT';
      createReconciliationWorker({} as never, workerDeps);
      orders = [unprocessed()];
      await processor?.({ name: 'run-order-lifecycle-check' });
      expect(issueTypes()).toEqual(['CONFIRMED_ORDER_NOT_PROCESSED']);
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it.each(['PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'])(
      'also heals an order that was already moved on to %s',
      async (status) => {
        createReconciliationWorker({} as never, workerDeps);
        orders = [unprocessed({ status, shipment: { id: 'shipment_1', status: 'DELIVERED' } })];
        await processor?.({ name: 'run-order-lifecycle-check' });
        expect(issueCreate).toHaveBeenCalledWith({
          data: expect.objectContaining({
            issueType: 'CONFIRMED_ORDER_NOT_PROCESSED',
            details: expect.objectContaining({ orderStatus: status, healPolicy: 'auto_heal_safe' })
          })
        });
        expect(queueAdd).toHaveBeenCalledWith(
          'process-order-update',
          expect.objectContaining({ orderId: 'order_u', triggeredBy: 'PREPAID_CONFIRMED' }),
          expect.anything()
        );
      }
    );

    it.each([
      ['a prepaid order that is not paid', { status: 'PROCESSING', payment: { status: 'CREATED' } }, 1],
      ['a cancelled order', { status: 'CANCELLED' }, 0],
      ['a refunded order', { status: 'REFUNDED', payment: { status: 'REFUNDED' } }, 0]
    ])('never re-runs %s', async (_label, over, listed) => {
      createReconciliationWorker({} as never, workerDeps);
      orders = [unprocessed(over)];
      await processor?.({ name: 'run-order-lifecycle-check' });
      expect(issueTypes().filter((type) => type === 'CONFIRMED_ORDER_NOT_PROCESSED')).toHaveLength(listed);
      expect(queueAdd).not.toHaveBeenCalled();
    });
  });

  describe('an order that needs a person', () => {
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const born = { fromStatus: null, toStatus: 'CONFIRMED', triggeredBy: 'SYSTEM' };
    const order = (over: Record<string, unknown> = {}) => ({
      id: 'order_p',
      orderNumber: 'ORD-7KQ2',
      status: 'CONFIRMED',
      paymentMode: 'PREPAID',
      createdAt: old,
      updatedAt: old,
      payment: { status: 'CAPTURED', updatedAt: old },
      shipment: null,
      statusHistory: [born],
      ...over
    });
    const processed = [born, { fromStatus: 'CONFIRMED', toStatus: 'CONFIRMED', triggeredBy: 'PREPAID_CONFIRMED' }];
    const unpaid = order({ payment: { status: 'FAILED', updatedAt: old }, statusHistory: processed });
    const paidButWaiting = order({ status: 'PENDING_PAYMENT', statusHistory: [] });
    const run = async (...list: Array<Record<string, unknown>>) => {
      orders = list;
      createReconciliationWorker({} as never, workerDeps);
      await processor?.({ name: 'run-order-lifecycle-check' });
      return sendTechnicalFailureAlert.mock.calls.map(([alert]) => alert as { template: string; errorMessage: string });
    };

    it('is mailed once, by its order number', async () => {
      const issues: unknown[] = [];
      issueCreate.mockImplementation(async (args: unknown) => void issues.push(args));
      issueFindFirst.mockImplementation(async () => issues[0] ?? null);
      expect(await run(unpaid)).toEqual([
        expect.objectContaining({
          template: 'ORDER_CONFIRMED_WITHOUT_CAPTURED_PAYMENT',
          recipient: 'ORD-7KQ2',
          failureStage: 'CORE_LOGIC',
          errorMessage: expect.stringContaining('ORD-7KQ2')
        })
      ]);
      expect(await run(unpaid)).toHaveLength(1);
      expect(issues).toHaveLength(1);
    });

    it('is mailed again in the next run when the mail could not be sent', async () => {
      const issues: unknown[] = [];
      issueCreate.mockImplementation(async (args: unknown) => void issues.push(args));
      issueFindFirst.mockImplementation(async () => issues[0] ?? null);
      sendTechnicalFailureAlert.mockResolvedValueOnce('failed');
      expect(await run(unpaid)).toHaveLength(1);
      expect(issues).toHaveLength(0);
      expect(await run(unpaid)).toHaveLength(2);
      expect(issues).toHaveLength(1);
      expect(await run(unpaid)).toHaveLength(2);
    });

    it.each([
      ['PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED', paidButWaiting],
      ['CONFIRMED_ORDER_NOT_PROCESSED', order()]
    ])('%s is mailed when its repair is switched off, and says so', async (issueType, broken) => {
      process.env.RECONCILIATION_AUTO_HEAL_ISSUES = '';
      const alerts = await run(broken);
      expect(alerts.map((alert) => alert.template)).toEqual([issueType]);
      expect(alerts[0]?.errorMessage).toContain('repair is switched off');
      expect(issueCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ issueType, details: expect.objectContaining({ healPolicy: 'manual_review' }) })
      });
    });

    it.each([
      ['its repair is on', true, paidButWaiting],
      ['its repair is on (never processed)', true, order()],
      ['a full refund closes it in the same run', true, order({ payment: { status: 'REFUNDED', updatedAt: old } })],
      ['it is not critical', false, order({ status: 'PENDING_PAYMENT', payment: null, statusHistory: [] })],
      ['the order is fine', false, order({ statusHistory: processed })]
    ])('no mail when %s', async (_label, repairs, quiet) => {
      if (!repairs) process.env.RECONCILIATION_AUTO_HEAL_ISSUES = '';
      expect(await run(quiet)).toEqual([]);
    });

    it('no issue and no mail while the payment was recorded a moment ago or the job is still on its way', async () => {
      process.env.RECONCILIATION_AUTO_HEAL_ISSUES = '';
      outboxFindFirst.mockResolvedValue({ id: 'outbox_1' });
      const placed = new Date(Date.now() - 20 * 60 * 1000);
      const justPaid = { ...paidButWaiting, createdAt: placed, updatedAt: placed, payment: { status: 'CAPTURED', updatedAt: new Date() } };
      expect(await run(justPaid, order())).toEqual([]);
      expect(issueCreate).not.toHaveBeenCalled();
      expect(outboxFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            jobId: { in: ['process-order-update-cod-created-order_p', 'process-order-update-prepaid-confirmed-order_p'] }
          })
        })
      );
    });
  });

  it('checks the other orders and closes fixed issues although one order fails, and names that order', async () => {
    issueFindFirst.mockImplementation(async (args: { where: { aggregateRef: string } }) => {
      if (args.where.aggregateRef.startsWith('order_bad')) throw new Error('bad row');
      return null;
    });
    const shipped = (id: string) => ({
      id,
      orderNumber: `ORD-${id}`,
      status: 'SHIPPED',
      paymentMode: 'COD',
      createdAt: new Date(),
      payment: { status: 'CREATED' },
      shipment: null,
      statusHistory: []
    });
    orders = [shipped('order_bad'), shipped('order_good')];
    createReconciliationWorker({} as never, workerDeps);

    await expect(processor?.({ name: 'run-order-lifecycle-check' })).rejects.toThrow('ORD-order_bad: bad row');

    expect(issueCreate).toHaveBeenCalledTimes(1);
    expect(issueFindMany).toHaveBeenCalled();
  });

  describe('open issues clear once the order is fixed (finding 16)', () => {
    const openFor = (issueType: string) =>
      issueFindMany.mockImplementation(async (args?: unknown) =>
        (args as { where: { issueType: string } }).where.issueType === issueType
          ? [
              { id: 'i1', aggregateRef: `order_fixed:${issueType}` },
              { id: 'i2', aggregateRef: `order_broken:${issueType}` }
            ]
          : []
      );
    const old = new Date(Date.now() - 60 * 60 * 1000);
    const row = (id: string, over: Record<string, unknown>) => ({
      id,
      createdAt: old,
      updatedAt: old,
      paymentMode: 'PREPAID',
      payment: { status: 'CAPTURED' },
      shipment: null,
      statusHistory: [],
      ...over
    });

    it.each([
      ['ORDER_CONFIRMED_WITHOUT_CAPTURED_PAYMENT', { status: 'CONFIRMED' }, { status: 'CONFIRMED', payment: { status: 'CREATED' } }],
      ['SHIPMENT_TERMINAL_STATE_MISMATCH', { status: 'DELIVERED', shipment: { id: 's', status: 'DELIVERED' } }, { status: 'DELIVERED', shipment: { id: 's', status: 'IN_TRANSIT' } }],
      ['STALE_PENDING_PAYMENT', { status: 'CANCELLED' }, { status: 'PENDING_PAYMENT', payment: null }],
      ['STALE_PAYMENT_FAILED', { status: 'CONFIRMED' }, { status: 'PAYMENT_FAILED', payment: null }],
      ['REFUNDED_STATUS_MISMATCH', { status: 'REFUNDED', payment: { status: 'REFUNDED' } }, { status: 'SHIPPED', payment: { status: 'REFUNDED' } }],
      [
        'CONFIRMED_ORDER_NOT_PROCESSED',
        { status: 'CONFIRMED', statusHistory: [{ triggeredBy: 'PREPAID_CONFIRMED', fromStatus: 'CONFIRMED', toStatus: 'CONFIRMED' }] },
        { status: 'CONFIRMED' }
      ]
    ])('%s', async (issueType, fixed, broken) => {
      createReconciliationWorker({} as never, workerDeps);
      openFor(issueType);
      orderFindMany.mockImplementation(async (args?: unknown) =>
        (args as { where: { id?: unknown } }).where.id ? [row('order_fixed', fixed), row('order_broken', broken)] : []
      );

      await processor?.({ name: 'run-order-lifecycle-check' });

      expect(issueUpdateMany).toHaveBeenCalledTimes(1);
      expect(issueUpdateMany).toHaveBeenCalledWith({
        where: { issueType, isResolved: false, aggregateRef: { in: [`order_fixed:${issueType}`] } },
        data: { isResolved: true, resolvedAt: expect.any(Date) }
      });
    });

    it('does not call a normal COD order critical for having no captured payment', async () => {
      createReconciliationWorker({} as never, workerDeps);
      orders = [
        { id: 'order_cod', status: 'CONFIRMED', paymentMode: 'COD', createdAt: new Date(), payment: { status: 'CREATED' }, shipment: null }
      ];
      await processor?.({ name: 'run-order-lifecycle-check' });
      expect(issueCreate).not.toHaveBeenCalled();
    });

    it('scans old orders that changed recently, not only recently created ones', async () => {
      createReconciliationWorker({} as never, workerDeps);
      await processor?.({ name: 'run-order-lifecycle-check' });
      const since = { gte: expect.any(Date) };
      expect(orderFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { OR: [{ createdAt: since }, { updatedAt: since }, { payment: { is: { updatedAt: since } } }] }
        })
      );
    });
  });

  describe('be-rel-04: captured-payment auto-heal', () => {
    it('uses the registry defaultJobOptions and an hour-bucketed jobId, and does NOT resolve the issue at enqueue time', async () => {
      createReconciliationWorker({} as never, workerDeps);
      orders = [
        { id: 'order_auto', status: 'PENDING_PAYMENT', createdAt: new Date(), updatedAt: new Date(), payment: { status: 'CAPTURED' }, shipment: null }
      ];
      // The heal has not landed yet: the order is still PENDING_PAYMENT when the
      // resolution pass checks the open issue.
      issueFindMany.mockImplementation(async (args?: unknown) => {
        const where = (args as { where: { issueType: string } }).where;
        return where.issueType === 'PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED'
          ? [{ id: 'iss_1', aggregateRef: 'order_auto:PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED' }]
          : [];
      });

      await processor?.({ name: 'run-order-lifecycle-check' });

      expect(queueCtorArgs).toHaveLength(1);
      expect(queueCtorArgs[0]?.[1]).toEqual(
        expect.objectContaining({
          defaultJobOptions: expect.objectContaining({ attempts: 8, removeOnFail: expect.anything() })
        })
      );
      expect(queueClose).toHaveBeenCalledTimes(1);
      expect(issueUpdateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ issueType: 'PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED' })
        })
      );
    });

    it('resolves the issue on a later run once the order is CONFIRMED', async () => {
      createReconciliationWorker({} as never, workerDeps);
      orders = [];
      issueFindMany.mockImplementation(async (args?: unknown) => {
        const where = (args as { where: { issueType: string } }).where;
        return where.issueType === 'PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED'
          ? [{ id: 'iss_1', aggregateRef: 'order_healed:PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED' }]
          : [];
      });
      orderFindMany.mockImplementation(async (args?: unknown) => {
        const where = (args as { where: { id?: { in: string[] } } }).where;
        return where.id
          ? [{ id: 'order_healed', status: 'CONFIRMED', createdAt: new Date(), statusHistory: [], payment: { status: 'CAPTURED' }, shipment: null }]
          : [];
      });

      await processor?.({ name: 'run-order-lifecycle-check' });

      expect(issueUpdateMany).toHaveBeenCalledWith({
        where: {
          issueType: 'PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED',
          isResolved: false,
          aggregateRef: { in: ['order_healed:PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED'] }
        },
        data: { isResolved: true, resolvedAt: expect.any(Date) }
      });
    });

    it('builds a different jobId in the next hour so a retained failed heal job cannot block re-enqueue', () => {
      const hour = 60 * 60 * 1000;
      expect(buildHealJobId('o1', 10 * hour)).not.toBe(buildHealJobId('o1', 11 * hour));
      expect(buildHealJobId('o1', 10 * hour)).toBe(buildHealJobId('o1', 10 * hour + 59 * 60 * 1000));
      expect(buildHealJobId('o1', 10 * hour)).not.toContain(':');
    });
  });

  describe('be-rel-10: ORDER_SHIPPED_WITHOUT_SHIPMENT resolution', () => {
    it('only looks up orders referenced by open issues, never every shipped order', async () => {
      createReconciliationWorker({} as never, workerDeps);
      orders = [];
      issueFindMany.mockImplementation(async (args?: unknown) => {
        const where = (args as { where: { issueType: string } }).where;
        return where.issueType === 'ORDER_SHIPPED_WITHOUT_SHIPMENT'
          ? [
              { id: 'iss_a', aggregateRef: 'order_a:ORDER_SHIPPED_WITHOUT_SHIPMENT' },
              { id: 'iss_b', aggregateRef: 'order_b:ORDER_SHIPPED_WITHOUT_SHIPMENT' }
            ]
          : [];
      });
      orderFindMany.mockImplementation(async (args?: unknown) => {
        const where = (args as { where: { id?: { in: string[] } } }).where;
        if (!where.id) return [];
        return [
          { id: 'order_a', status: 'SHIPPED', payment: null, shipment: { id: 'shp_a' } },
          { id: 'order_b', status: 'SHIPPED', payment: null, shipment: null }
        ];
      });

      await processor?.({ name: 'run-order-lifecycle-check' });

      expect(orderFindMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { shipment: { isNot: null } } })
      );
      expect(orderFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: ['order_a', 'order_b'] } } })
      );
      expect(issueUpdateMany).toHaveBeenCalledWith({
        where: {
          issueType: 'ORDER_SHIPPED_WITHOUT_SHIPMENT',
          isResolved: false,
          aggregateRef: { in: ['order_a:ORDER_SHIPPED_WITHOUT_SHIPMENT'] }
        },
        data: { isResolved: true, resolvedAt: expect.any(Date) }
      });
    });
  });
});

describe('reconciliation worker — razorpay-capture-reconcile job', () => {
  type CaptureDeps = NonNullable<Parameters<typeof createReconciliationWorker>[1]>;

  function build() {
    let captured: ((job: { name: string }) => Promise<void>) | undefined;
    const queueAdd = vi.fn(async () => undefined);
    const queueClose = vi.fn(async () => undefined);
    const queueNames: string[] = [];
    const listCapturedPayments = vi.fn(async () => ({
      items: [
        {
          providerPaymentId: 'pay_orphan',
          providerOrderId: 'order_o',
          amount: 5000,
          currency: 'INR',
          createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000)
        }
      ],
      hasMore: false
    }));
    const createPaymentProvider = vi.fn(() => ({ listCapturedPayments }));
    const prisma = {
      payment: { findMany: vi.fn(async () => []) },
      reconciliationIssue: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async () => undefined),
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 }))
      }
    };
    function MockWorker(_name: string, proc: (job: { name: string }) => Promise<void>) {
      captured = proc;
      return { on: vi.fn() };
    }
    function MockQueue(name: string) {
      queueNames.push(name);
      return { add: queueAdd, close: queueClose };
    }
    createReconciliationWorker({} as never, {
      Worker: MockWorker as unknown as NonNullable<CaptureDeps['Worker']>,
      Queue: MockQueue as unknown as NonNullable<CaptureDeps['Queue']>,
      prisma: prisma as unknown as NonNullable<CaptureDeps['prisma']>,
      sendTechnicalFailureAlert: vi.fn().mockResolvedValue(undefined),
      createPaymentProvider: createPaymentProvider as unknown as NonNullable<CaptureDeps['createPaymentProvider']>
    });
    return {
      run: async () => captured?.({ name: 'razorpay-capture-reconcile' }),
      queueAdd,
      queueClose,
      queueNames,
      listCapturedPayments,
      createPaymentProvider,
      prisma
    };
  }

  const savedAutoHeal = process.env.RECONCILIATION_AUTO_HEAL_ISSUES;

  beforeEach(() => {
    // Exercise the DEFAULT auto-heal set unless a test stubs it.
    delete process.env.RECONCILIATION_AUTO_HEAL_ISSUES;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedAutoHeal === undefined) {
      delete process.env.RECONCILIATION_AUTO_HEAL_ISSUES;
    } else {
      process.env.RECONCILIATION_AUTO_HEAL_ISSUES = savedAutoHeal;
    }
  });

  it('runs the capture reconciliation when Razorpay is the provider and the flag is on by default', async () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');
    vi.stubEnv('RAZORPAY_RECONCILE_ENABLED', '');
    const harness = build();

    await harness.run();

    expect(harness.listCapturedPayments).toHaveBeenCalledTimes(1);
    expect(harness.queueAdd).toHaveBeenCalledWith(
      'refund-orphan-capture',
      expect.objectContaining({ providerPaymentId: 'pay_orphan' }),
      { jobId: 'refund-orphan-capture-pay_orphan' }
    );
    expect(harness.queueNames.sort()).toEqual(['order-processing', 'refunds']);
    expect(harness.queueClose).toHaveBeenCalledTimes(2);
    // The lifecycle scan is a different job — it must not run here.
    expect(harness.prisma.reconciliationIssue.create).toHaveBeenCalledTimes(1);
  });

  it('builds the payment provider once across runs', async () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');
    const harness = build();

    await harness.run();
    await harness.run();

    expect(harness.createPaymentProvider).toHaveBeenCalledTimes(1);
    expect(harness.listCapturedPayments).toHaveBeenCalledTimes(2);
  });

  it('does nothing when RAZORPAY_RECONCILE_ENABLED=false', async () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');
    vi.stubEnv('RAZORPAY_RECONCILE_ENABLED', 'false');
    const harness = build();

    await harness.run();

    expect(harness.createPaymentProvider).not.toHaveBeenCalled();
    expect(harness.queueNames).toEqual([]);
  });

  it('does nothing when the provider is not Razorpay', async () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'cod');
    vi.stubEnv('RAZORPAY_RECONCILE_ENABLED', 'true');
    const harness = build();

    await harness.run();

    expect(harness.createPaymentProvider).not.toHaveBeenCalled();
  });

  it('respects RECONCILIATION_AUTO_HEAL_ISSUES: detection only when the orphan refund is not enabled', async () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');
    vi.stubEnv('RECONCILIATION_AUTO_HEAL_ISSUES', 'PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED');
    const harness = build();

    await harness.run();

    expect(harness.queueAdd).not.toHaveBeenCalled();
    expect(harness.prisma.reconciliationIssue.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ issueType: 'RAZORPAY_ORPHAN_CAPTURE' }) })
    );
  });
});
