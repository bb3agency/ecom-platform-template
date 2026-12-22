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
  const orderFindUnique = vi.fn(async () => ({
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
      inventoryAdjustment: { create: inventoryAdjustmentCreate },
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
    process.env.RECONCILIATION_AUTO_HEAL_ISSUES = 'ORDER_SHIPPED_WITHOUT_SHIPMENT,PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED,REFUNDED_STATUS_MISMATCH,STALE_PENDING_PAYMENT';
    orders = [];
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
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      payment: { status: 'CAPTURED' },
      shipment: null
    };
    orders = [{ ...order, deliveryEnabled: false }];
    await processor?.({ name: 'run-order-lifecycle-check' });
    expect(issueCreate).not.toHaveBeenCalled();

    // The same order WITH delivery is still reported when it claims to be shipped.
    orders = [{ ...order, deliveryEnabled: true }];
    await processor?.({ name: 'run-order-lifecycle-check' });
    expect(issueCreate).toHaveBeenCalledTimes(status === 'SHIPPED' ? 1 : 0);
  });

  it('auto-heals captured payment orders stuck in pending payment by enqueuing process-order-update', async () => {
    createReconciliationWorker({} as never, workerDeps);
    orders = [
      {
        id: 'order_auto',
        status: 'PENDING_PAYMENT',
        createdAt: new Date(),
        payment: { status: 'CAPTURED' },
        shipment: null
      }
    ];

    await processor?.({ name: 'run-order-lifecycle-check' });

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

  it('sends terminal failure alert when reconciliation job exhausts all attempts', () => {
    createReconciliationWorker({} as never, workerDeps);

    const terminalJob = { name: 'run-order-lifecycle-check', id: 'job_rec1', opts: { attempts: 2 }, attemptsMade: 2 };
    failedHandler?.(terminalJob, new Error('db scan failed'));

    expect(sendTechnicalFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        queueName: 'reconciliation',
        jobName: 'run-order-lifecycle-check',
        jobId: 'job_rec1',
        terminalFailure: true,
        errorMessage: 'db scan failed'
      })
    );
  });

  it('does NOT send alert when reconciliation job still has remaining attempts', () => {
    createReconciliationWorker({} as never, workerDeps);

    const retryJob = { name: 'run-order-lifecycle-check', id: 'job_rec2', opts: { attempts: 3 }, attemptsMade: 1 };
    failedHandler?.(retryJob, new Error('transient error'));

    expect(sendTechnicalFailureAlert).not.toHaveBeenCalled();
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
        payment: { status: 'FAILED' },
        shipment: null
      }
    ];

    await processor?.({ name: 'run-order-lifecycle-check' });

    expect(orderUpdateMany).toHaveBeenCalledWith({
      where: { id: 'order_stale_failed', status: 'PAYMENT_FAILED' },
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

  describe('be-rel-04: captured-payment auto-heal', () => {
    it('uses the registry defaultJobOptions and an hour-bucketed jobId, and does NOT resolve the issue at enqueue time', async () => {
      createReconciliationWorker({} as never, workerDeps);
      orders = [
        { id: 'order_auto', status: 'PENDING_PAYMENT', createdAt: new Date(), payment: { status: 'CAPTURED' }, shipment: null }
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
          defaultJobOptions: expect.objectContaining({ attempts: 3, removeOnFail: expect.anything() })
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
        return where.id ? [{ id: 'order_healed', status: 'CONFIRMED', payment: { status: 'CAPTURED' }, shipment: null }] : [];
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
