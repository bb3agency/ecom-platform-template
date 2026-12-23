import {
  OrderStatus,
  PaymentMode,
  PaymentStatus,
  Prisma,
  PrismaClient as RealPrismaClient,
  type ShipmentStatus
} from '@prisma/client';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import pino from 'pino';
import { releaseCouponUsageForOrder, clearUnfinalizedCouponLinks } from '@common/coupons/coupon-usage';
import { orderHasDelivery } from '@common/reliability/delivery-mode';
import { releaseReservationsForOrder } from '@common/orders/release-reservations';
import { canTransitionOrder } from '@common/orders/order-state-machine';
import { restockOnFullRefund } from '@common/orders/restock-on-full-refund';
import {
  RAZORPAY_CAPTURE_RECONCILE_JOB,
  isRazorpayCaptureReconcileEnabled
} from '@common/payments/razorpay-capture-reconcile-config';
import type { PaymentProviderAdapter } from '@common/interfaces/payment-provider.interface';
import { createPaymentProvider } from '@modules/payments/payment-provider';
import { sendTechnicalFailureAlert } from '../../src/modules/notifications/notification-failure-alert';
import {
  WEBHOOK_INBOX_RECLAIM_JOB_NAME,
  reclaimStuckWebhookInboxEvents
} from '../../src/common/reliability/webhook-inbox-reclaim';
import { defaultJobOptions, MAX_STALLED_COUNT, orderProcessingJobOptions } from '../queue-registry';
import { RAZORPAY_RECONCILE_ISSUE, runRazorpayCaptureReconcile } from './razorpay-capture-reconcile';
import { checkLongPendingRefunds } from './refund-pending-check';
import { SOLD_STOCK_NOT_DEDUCTED_ISSUE } from './sold-stock-shortage';

const inboxReclaimLog = pino({ name: 'webhook-inbox-reclaim' });
const log = pino({ name: 'reconciliation-worker' });

/** Counted from the order's last change, which includes a retry after a failed payment. */
const STALE_PENDING_PAYMENT_MS = 30 * 60 * 1000;
/** Scan orders that were created, changed, or had their payment change within this window. */
const SCAN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Long enough for the outbox relay plus every BullMQ attempt of process-order-update. */
const UNPROCESSED_ORDER_GRACE_MS = 15 * 60 * 1000;
/** One bad order must not stop the check of the others; this many mean that something else is wrong. */
const MAX_FAILED_ORDERS_PER_RUN = 10;

// Runtime-configurable auto-heal set.
// Set RECONCILIATION_AUTO_HEAL_ISSUES to a comma-separated list of issue types
// to enable. Omitting or setting to an empty string disables all auto-heals
// without a code deploy — useful during fraud investigations or incident triage.
// Default: every safe type below is enabled. The two RAZORPAY_* keys gate the
// scheduled capture reconciliation's heal (re-drive payment.captured) and its
// orphan-capture refund; detection and issue rows happen regardless.
const DEFAULT_AUTO_HEAL_ISSUES = [
  'PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED',
  'REFUNDED_STATUS_MISMATCH',
  'STALE_PENDING_PAYMENT',
  'STALE_PAYMENT_FAILED',
  'CONFIRMED_ORDER_NOT_PROCESSED',
  RAZORPAY_RECONCILE_ISSUE.webhookMissing,
  RAZORPAY_RECONCILE_ISSUE.orphanCapture
];
function resolveAutoHealSet(): ReadonlySet<string> {
  const raw = process.env.RECONCILIATION_AUTO_HEAL_ISSUES;
  if (raw === undefined) {
    return new Set(DEFAULT_AUTO_HEAL_ISSUES);
  }
  if (raw.trim() === '') {
    return new Set();
  }
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
  );
}

function issueKey(orderId: string, issueType: string): string {
  return `${orderId}:${issueType}`;
}

function orderIdFromIssueKey(aggregateRef: string, issueType: string): string | null {
  const suffix = `:${issueType}`;
  return aggregateRef.endsWith(suffix) ? aggregateRef.slice(0, -suffix.length) : null;
}

const HEAL_JOB_BUCKET_MS = 60 * 60 * 1000;
const ISSUE_RESOLVE_PAGE_SIZE = 500;

/**
 * Heal jobId is bucketed per hour so a heal job that FAILED (and is retained in
 * Redis by removeOnFail) does not silently swallow every later re-enqueue — BullMQ
 * returns the existing job for a duplicate jobId and enqueues nothing.
 */
export function buildHealJobId(orderId: string, nowMs: number = Date.now()): string {
  return `reconcile-process-order-update-${orderId}-${Math.floor(nowMs / HEAL_JOB_BUCKET_MS)}`;
}

/** History triggers the order-processing worker writes once stock, invoice and messages are done. */
const SIDE_EFFECTS_DONE_TRIGGERS: ReadonlySet<string> = new Set(['COD_ORDER_CREATED', 'PREPAID_CONFIRMED']);

type IssueCheckOrder = {
  id: string;
  status: OrderStatus;
  deliveryEnabled: boolean;
  createdAt: Date;
  updatedAt: Date;
  paymentMode: PaymentMode;
  payment: { status: PaymentStatus } | null;
  shipment: { id: string; status: ShipmentStatus } | null;
  statusHistory: Array<{ triggeredBy: string; fromStatus: OrderStatus | null; toStatus: OrderStatus }>;
};

type LifecycleIssueType =
  | 'ORDER_CONFIRMED_WITHOUT_CAPTURED_PAYMENT'
  | 'PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED'
  | 'ORDER_SHIPPED_WITHOUT_SHIPMENT'
  | 'REFUNDED_STATUS_MISMATCH'
  | 'STALE_PAYMENT_FAILED'
  | 'STALE_PENDING_PAYMENT'
  | 'SHIPMENT_TERMINAL_STATE_MISMATCH'
  | 'CONFIRMED_ORDER_NOT_PROCESSED';

type LifecycleIssue = { issueType: LifecycleIssueType; details: Record<string, unknown> };

function isAwaitingPayment(status: OrderStatus): boolean {
  return status === OrderStatus.PENDING_PAYMENT || status === OrderStatus.PAYMENT_FAILED;
}

function staleIssueType(status: OrderStatus): 'STALE_PAYMENT_FAILED' | 'STALE_PENDING_PAYMENT' {
  return status === OrderStatus.PAYMENT_FAILED ? 'STALE_PAYMENT_FAILED' : 'STALE_PENDING_PAYMENT';
}

/**
 * An order BORN confirmed (COD, or confirm-prepaid) whose side-effect job never completed:
 * no stock deducted, no invoice, no message. Orders confirmed by the old webhook flow are
 * confirmed and processed in one transaction, so they cannot be in this state.
 */
function isConfirmedButUnprocessed(order: IssueCheckOrder, nowMs: number): boolean {
  const age = nowMs - order.createdAt.getTime();
  if (age < UNPROCESSED_ORDER_GRACE_MS || age > SCAN_WINDOW_MS) {
    return false;
  }
  if (isAwaitingPayment(order.status) || order.status === OrderStatus.CANCELLED || order.status === OrderStatus.REFUNDED) {
    return false;
  }
  const history = order.statusHistory;
  return (
    history.some((entry) => entry.fromStatus === null && entry.toStatus === OrderStatus.CONFIRMED) &&
    !history.some((entry) => SIDE_EFFECTS_DONE_TRIGGERS.has(entry.triggeredBy))
  );
}

/**
 * process-order-update runs the side effects of any live order, however far it has moved on
 * (`isConfirmedButUnprocessed` already leaves out the cancelled and refunded ones). A prepaid
 * order must also be paid.
 */
function canHealUnprocessed(order: IssueCheckOrder): boolean {
  return (
    order.paymentMode === PaymentMode.COD ||
    order.payment?.status === PaymentStatus.CAPTURED ||
    order.payment?.status === PaymentStatus.PARTIALLY_REFUNDED
  );
}

/**
 * Every lifecycle problem an order shows right now. Used both to raise issues and to
 * decide that an open one is over, so the two can never disagree.
 */
function detectLifecycleIssues(order: IssueCheckOrder, nowMs: number): LifecycleIssue[] {
  const issues: LifecycleIssue[] = [];
  const paymentStatus = order.payment?.status ?? null;

  // COD collects at the door, so an uncaptured payment is normal there; a partly refunded
  // payment was captured.
  if (
    order.status === OrderStatus.CONFIRMED &&
    order.paymentMode !== PaymentMode.COD &&
    paymentStatus !== PaymentStatus.CAPTURED &&
    paymentStatus !== PaymentStatus.PARTIALLY_REFUNDED
  ) {
    issues.push({
      issueType: 'ORDER_CONFIRMED_WITHOUT_CAPTURED_PAYMENT',
      details: { orderStatus: order.status, paymentStatus, severity: 'critical', healPolicy: 'manual_review' }
    });
  }

  if (
    isAwaitingPayment(order.status) &&
    (paymentStatus === PaymentStatus.CAPTURED || paymentStatus === PaymentStatus.PARTIALLY_REFUNDED)
  ) {
    issues.push({
      issueType: 'PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED',
      details: { orderStatus: order.status, paymentStatus, severity: 'critical', healPolicy: 'auto_heal_safe' }
    });
  }

  // An order placed without delivery never has a shipment, so that is not an issue.
  if (order.status === OrderStatus.SHIPPED && !order.shipment && orderHasDelivery(order)) {
    issues.push({
      issueType: 'ORDER_SHIPPED_WITHOUT_SHIPMENT',
      details: { orderStatus: order.status, severity: 'high', healPolicy: 'manual_review' }
    });
  }

  if (paymentStatus === PaymentStatus.REFUNDED && order.status !== OrderStatus.REFUNDED) {
    issues.push({
      issueType: 'REFUNDED_STATUS_MISMATCH',
      details: {
        orderStatus: order.status,
        paymentStatus,
        severity: 'high',
        // A refunded parcel that is still travelling must be cancelled or delivered first.
        healPolicy: canTransitionOrder(order.status, OrderStatus.REFUNDED) ? 'auto_heal_safe' : 'manual_review'
      }
    });
  }

  if (isAwaitingPayment(order.status) && nowMs - order.updatedAt.getTime() > STALE_PENDING_PAYMENT_MS) {
    issues.push({
      issueType: staleIssueType(order.status),
      details: {
        orderStatus: order.status,
        ageSeconds: Math.floor((nowMs - order.updatedAt.getTime()) / 1000),
        severity: 'medium',
        healPolicy: 'auto_heal_safe'
      }
    });
  }

  if (
    (order.status === OrderStatus.DELIVERED ||
      order.status === OrderStatus.REFUNDED ||
      order.status === OrderStatus.CANCELLED) &&
    order.shipment &&
    order.shipment.status !== 'DELIVERED' &&
    order.shipment.status !== 'CANCELLED' &&
    order.shipment.status !== 'RTO_DELIVERED'
  ) {
    issues.push({
      issueType: 'SHIPMENT_TERMINAL_STATE_MISMATCH',
      details: {
        orderStatus: order.status,
        shipmentStatus: order.shipment.status,
        severity: 'medium',
        healPolicy: 'manual_review'
      }
    });
  }

  if (isConfirmedButUnprocessed(order, nowMs)) {
    issues.push({
      issueType: 'CONFIRMED_ORDER_NOT_PROCESSED',
      details: {
        orderStatus: order.status,
        paymentStatus,
        paymentMode: order.paymentMode,
        severity: 'critical',
        healPolicy: canHealUnprocessed(order) ? 'auto_heal_safe' : 'manual_review'
      }
    });
  }

  return issues;
}

const MANUAL_REVIEW_TEXT: Partial<Record<LifecycleIssueType, string>> = {
  ORDER_CONFIRMED_WITHOUT_CAPTURED_PAYMENT:
    'is a confirmed online-payment order, but no captured payment is recorded for it. Check the payment in the payment gateway before you ship.',
  PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED:
    'is paid, but was never confirmed: it is not being prepared and the customer got no confirmation.',
  CONFIRMED_ORDER_NOT_PROCESSED:
    'was confirmed more than 15 minutes ago, but its stock was not deducted and no invoice or message was sent.'
};

type ReconciliationWorkerDeps = {
  PrismaClient?: typeof RealPrismaClient;
  /** Shared process-wide client (workers/index.ts) — avoids one connection pool per worker. */
  prisma?: RealPrismaClient;
  Worker?: typeof Worker;
  Queue?: typeof Queue;
  sendTechnicalFailureAlert?: typeof sendTechnicalFailureAlert;
  createPaymentProvider?: () => PaymentProviderAdapter;
};

export function createReconciliationWorker(
  connection: ConnectionOptions,
  deps?: ReconciliationWorkerDeps
): Worker {
  const PrismaClientCtor = deps?.PrismaClient ?? RealPrismaClient;
  const WorkerCtor = deps?.Worker ?? Worker;
  const QueueCtor = deps?.Queue ?? Queue;
  const alertFn = deps?.sendTechnicalFailureAlert ?? sendTechnicalFailureAlert;
  const prisma = deps?.prisma ?? new PrismaClientCtor();
  const resolvePaymentProvider = deps?.createPaymentProvider ?? createPaymentProvider;
  // Created on the first capture-reconcile run, so a COD/noop deployment never builds one.
  let paymentProvider: PaymentProviderAdapter | null = null;

  const runCaptureReconcile = async (): Promise<void> => {
    // Re-checked at run time: a scheduler registered before the flag was switched off
    // (or before PAYMENT_PROVIDER changed) must not reach the provider.
    if (!isRazorpayCaptureReconcileEnabled()) {
      return;
    }
    paymentProvider ??= resolvePaymentProvider();
    const orderProcessingQueue = new QueueCtor('order-processing', { connection, defaultJobOptions: orderProcessingJobOptions });
    const refundsQueue = new QueueCtor('refunds', { connection, defaultJobOptions });
    try {
      await runRazorpayCaptureReconcile({
        prisma,
        provider: paymentProvider,
        orderProcessingQueue,
        refundsQueue,
        autoHealIssues: resolveAutoHealSet(),
        alert: alertFn
      });
    } finally {
      await Promise.allSettled([orderProcessingQueue.close(), refundsQueue.close()]);
    }
  };

  const worker = new WorkerCtor(
    'reconciliation',
    async (job) => {
      if (job.name === RAZORPAY_CAPTURE_RECONCILE_JOB) {
        await runCaptureReconcile();
        return;
      }
      if (job.name === WEBHOOK_INBOX_RECLAIM_JOB_NAME) {
        await reclaimStuckWebhookInboxEvents({ prisma, sendTechnicalFailureAlert: alertFn, log: inboxReclaimLog });
        return;
      }
      if (job.name !== 'run-order-lifecycle-check') {
        return;
      }

      const SAFE_AUTO_HEAL_ISSUES = resolveAutoHealSet();

      /**
       * The order or its payment changed a moment ago, or the job that finishes the order is still
       * on its way (workers just started, a queue was paused): the next hourly run looks again.
       */
      const isStillMoving = async (
        order: { id: string; updatedAt: Date; payment: { updatedAt: Date } | null },
        issueType: LifecycleIssueType,
        nowMs: number
      ): Promise<boolean> => {
        const recently = new Date(nowMs - UNPROCESSED_ORDER_GRACE_MS);
        if (issueType !== 'CONFIRMED_ORDER_NOT_PROCESSED') {
          return order.updatedAt > recently || (order.payment !== null && order.payment.updatedAt > recently);
        }
        const job = await prisma.outboxMessage.findFirst({
          where: {
            jobId: {
              in: [
                `process-order-update-cod-created-${order.id}`,
                `process-order-update-prepaid-confirmed-${order.id}`
              ]
            },
            OR: [{ status: 'PENDING' }, { status: 'PUBLISHED', updatedAt: { gt: recently } }]
          },
          select: { id: true }
        });
        return job !== null;
      };

      // One order-processing producer per run, created on first heal, carrying the
      // registry defaults (attempts/backoff/removeOn*) so a heal job is retried and
      // does not live in Redis forever.
      const healQueue: { current: Queue | null } = { current: null };
      const getOrderProcessingQueue = (): Queue => {
        healQueue.current ??= new QueueCtor('order-processing', { connection, defaultJobOptions: orderProcessingJobOptions });
        return healQueue.current;
      };

      /**
       * Resolve open issues of `issueType` whose order no longer exhibits the
       * problem. Walks the (small) set of unresolved issues rather than every
       * order, so cost does not grow with lifetime order volume.
       */
      const resolveClearedIssues = async (
        issueType: LifecycleIssueType | typeof SOLD_STOCK_NOT_DEDUCTED_ISSUE,
        isStillBroken: (order: IssueCheckOrder) => boolean
      ): Promise<void> => {
        let issueCursor: string | undefined;
        while (true) {
          const openIssues = await prisma.reconciliationIssue.findMany({
            where: { issueType, isResolved: false },
            select: { id: true, aggregateRef: true },
            take: ISSUE_RESOLVE_PAGE_SIZE,
            ...(issueCursor ? { skip: 1, cursor: { id: issueCursor } } : {}),
            orderBy: { id: 'asc' }
          });
          const orderIds = [
            ...new Set(
              openIssues
                .map(({ aggregateRef }) => orderIdFromIssueKey(aggregateRef, issueType))
                .filter((id): id is string => id !== null)
            )
          ];
          if (orderIds.length > 0) {
            const checked: IssueCheckOrder[] = await prisma.order.findMany({
              where: { id: { in: orderIds } },
              select: {
                id: true,
                status: true,
                deliveryEnabled: true,
                createdAt: true,
                updatedAt: true,
                paymentMode: true,
                payment: { select: { status: true } },
                shipment: { select: { id: true, status: true } },
                statusHistory: { select: { triggeredBy: true, fromStatus: true, toStatus: true } }
              }
            });
            const cleared = checked
              .filter((order) => !isStillBroken(order))
              .map(({ id }) => issueKey(id, issueType));
            if (cleared.length > 0) {
              await prisma.reconciliationIssue.updateMany({
                where: { issueType, isResolved: false, aggregateRef: { in: cleared } },
                data: { isResolved: true, resolvedAt: new Date() }
              });
            }
          }
          if (openIssues.length < ISSUE_RESOLVE_PAGE_SIZE) break;
          issueCursor = openIssues[openIssues.length - 1]?.id;
        }
      };

      try {
        const failedOrders: string[] = [];
        const pageSize = 200;
        let cursor: string | undefined;
        const nowMs = Date.now();
        const scanSince = new Date(nowMs - SCAN_WINDOW_MS);
        // deterministic page walk to avoid partial scans under growth.
        while (true) {
          const orders = await prisma.order.findMany({
            where: {
              // Not only new orders: one that breaks on day 8 (a refund, a late webhook)
              // was invisible when only the creation date counted.
              OR: [
                { createdAt: { gte: scanSince } },
                { updatedAt: { gte: scanSince } },
                { payment: { is: { updatedAt: { gte: scanSince } } } }
              ]
            },
            include: {
              payment: true,
              shipment: true,
              statusHistory: { select: { triggeredBy: true, fromStatus: true, toStatus: true } }
            },
            take: pageSize,
            ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
            orderBy: { id: 'asc' }
          });

          for (const order of orders) {
            try {
              const issues = detectLifecycleIssues(order, nowMs);
              const paymentStatus = order.payment?.status ?? null;

              for (const issue of issues) {
                const aggregateRef = issueKey(order.id, issue.issueType);
                const existing = await prisma.reconciliationIssue.findFirst({
                  where: {
                    aggregateRef,
                    issueType: issue.issueType,
                    isResolved: false
                  }
                });
                if (existing) continue;

                const repairOff =
                  issue.details['healPolicy'] === 'auto_heal_safe' && !SAFE_AUTO_HEAL_ISSUES.has(issue.issueType);
                const healPolicy = repairOff ? 'manual_review' : issue.details['healPolicy'];
                // A fully refunded order is moved to REFUNDED further down, which also ends this issue.
                const endsInThisRun =
                  paymentStatus === PaymentStatus.REFUNDED &&
                  canTransitionOrder(order.status, OrderStatus.REFUNDED) &&
                  SAFE_AUTO_HEAL_ISSUES.has('REFUNDED_STATUS_MISMATCH');
                const reviewText = MANUAL_REVIEW_TEXT[issue.issueType];
                const needsPerson =
                  issue.details['severity'] === 'critical' && healPolicy === 'manual_review' && !endsInThisRun;
                if (needsPerson && (await isStillMoving(order, issue.issueType, nowMs))) continue;

                if (needsPerson && reviewText) {
                  const result = await alertFn({
                    prisma,
                    template: issue.issueType,
                    channel: 'UNKNOWN',
                    recipient: order.orderNumber,
                    errorMessage:
                      `Order ${order.orderNumber} (${order.status}) ${reviewText}` +
                      (repairOff
                        ? ` Automatic repair is switched off: ${issue.issueType} is not in RECONCILIATION_AUTO_HEAL_ISSUES.`
                        : ''),
                    failureStage: 'CORE_LOGIC',
                    domain: 'orders',
                    component: 'order-lifecycle-check',
                    queueName: 'reconciliation',
                    jobName: job.name,
                    terminalFailure: false
                  });
                  // An issue on record is not mailed again, so the next run has to find it new.
                  if (result === 'failed') continue;
                }
                await prisma.reconciliationIssue.create({
                  data: {
                    aggregateRef,
                    issueType: issue.issueType,
                    details: { ...issue.details, healPolicy } as Prisma.InputJsonValue
                  }
                });
              }

              if (
                (order.status === OrderStatus.PENDING_PAYMENT ||
                  order.status === OrderStatus.PAYMENT_FAILED) &&
                (order.payment?.status === PaymentStatus.CAPTURED ||
                  order.payment?.status === PaymentStatus.PARTIALLY_REFUNDED) &&
                SAFE_AUTO_HEAL_ISSUES.has('PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED')
              ) {
                // Re-enqueue a process-order-update job so that inventory deduction,
                // coupon usesCount increment, cart reservation release, notifications,
                // and analytics all fire through the canonical order-processing path.
                // A raw prisma.order.update() here would bypass all of that logic.
                //
                // The issue is NOT marked resolved here: enqueueing is not healing. It is
                // resolved by resolveClearedIssues() on a later run once the order is
                // actually CONFIRMED, so a failed heal stays visible on the dashboard.
                await getOrderProcessingQueue().add(
                  'process-order-update',
                  {
                    orderId: order.id,
                    toStatus: OrderStatus.CONFIRMED,
                    triggeredBy: 'RECONCILIATION',
                    note: 'Auto-heal: payment captured but order not confirmed'
                  },
                  { jobId: buildHealJobId(order.id) }
                );
              }

              if (
                SAFE_AUTO_HEAL_ISSUES.has('CONFIRMED_ORDER_NOT_PROCESSED') &&
                isConfirmedButUnprocessed(order, nowMs) &&
                canHealUnprocessed(order)
              ) {
                // Same job the checkout queued. The handler returns early if the original
                // finished meanwhile, and stock movements are keyed per order line, so a
                // race cannot deduct twice. Resolved once the history row exists.
                await getOrderProcessingQueue().add(
                  'process-order-update',
                  {
                    orderId: order.id,
                    toStatus: OrderStatus.CONFIRMED,
                    triggeredBy: order.paymentMode === PaymentMode.COD ? 'COD_ORDER_CREATED' : 'PREPAID_CONFIRMED',
                    note: 'Auto-heal: order was confirmed but never processed'
                  },
                  { jobId: `reconcile-unprocessed-${buildHealJobId(order.id, nowMs)}` }
                );
              }

              if (
                order.payment &&
                order.payment.status === PaymentStatus.REFUNDED &&
                canTransitionOrder(order.status, OrderStatus.REFUNDED) &&
                SAFE_AUTO_HEAL_ISSUES.has('REFUNDED_STATUS_MISMATCH')
              ) {
                const refundHealed = await prisma.$transaction(async (tx) => {
                  const orderDelegate = tx.order as unknown as {
                    findUnique?: (args: {
                      where: { id: string };
                      select: { status: true };
                    }) => Promise<{ status: OrderStatus } | null>;
                    updateMany?: (args: {
                      where: Record<string, unknown>;
                      data: Record<string, unknown>;
                    }) => Promise<{ count: number }>;
                    update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
                  };
                  const snapshot = orderDelegate.findUnique
                    ? await orderDelegate.findUnique({
                        where: { id: order.id },
                        select: { status: true }
                      })
                    : null;
                  const priorStatus = snapshot?.status ?? order.status;
                  if (!canTransitionOrder(priorStatus, OrderStatus.REFUNDED)) {
                    return false;
                  }
                  let healed = false;
                  if (typeof orderDelegate.updateMany === 'function') {
                    const result = await orderDelegate.updateMany({
                      where: { id: order.id, status: priorStatus },
                      data: { status: OrderStatus.REFUNDED }
                    });
                    healed = result.count > 0;
                  } else {
                    await orderDelegate.update({
                      where: { id: order.id },
                      data: { status: OrderStatus.REFUNDED }
                    });
                    healed = true;
                  }
                  if (healed) {
                    await tx.orderStatusHistory.create({
                      data: {
                        orderId: order.id,
                        fromStatus: priorStatus,
                        toStatus: OrderStatus.REFUNDED,
                        triggeredBy: 'RECONCILIATION',
                        note: 'Auto-heal: the payment is fully refunded but the order was not marked refunded'
                      }
                    });
                    if (snapshot) {
                      await restockOnFullRefund(tx, {
                        orderId: order.id,
                        priorStatus,
                        actor: { type: 'SYSTEM', label: 'reconciliation-worker' },
                        reason: `Restocked while auto-healing a refunded status mismatch on order ${order.id}`
                      });
                    }
                    await releaseCouponUsageForOrder(tx, order.id);
                    await clearUnfinalizedCouponLinks(tx, order.id);
                  }
                  return healed;
                });
                if (refundHealed) {
                  await prisma.reconciliationIssue.updateMany({
                    where: {
                      aggregateRef: issueKey(order.id, 'REFUNDED_STATUS_MISMATCH'),
                      issueType: 'REFUNDED_STATUS_MISMATCH',
                      isResolved: false
                    },
                    data: {
                      isResolved: true,
                      resolvedAt: new Date()
                    }
                  });
                }
              }

              const paymentBlocksStaleCancel =
                paymentStatus === PaymentStatus.CAPTURED ||
                paymentStatus === PaymentStatus.PARTIALLY_REFUNDED;

              if (
                (order.status === OrderStatus.PENDING_PAYMENT ||
                  order.status === OrderStatus.PAYMENT_FAILED) &&
                Date.now() - order.updatedAt.getTime() > STALE_PENDING_PAYMENT_MS &&
                !paymentBlocksStaleCancel &&
                // Each status has its own kill switch, matching the issue type it is listed under.
                SAFE_AUTO_HEAL_ISSUES.has(staleIssueType(order.status))
              ) {
                const staleFromStatus = order.status;
                await prisma.$transaction(async (tx) => {
                  const orderDelegate = tx.order as unknown as {
                    updateMany?: (args: {
                      where: Record<string, unknown>;
                      data: Record<string, unknown>;
                    }) => Promise<{ count: number }>;
                    update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
                  };
                  let cancelled = false;
                  if (typeof orderDelegate.updateMany === 'function') {
                    const result = await orderDelegate.updateMany({
                      // Not when it changed since this page was read: "Pay again" starts the 30 minutes anew.
                      where: { id: order.id, status: staleFromStatus, updatedAt: order.updatedAt },
                      data: { status: OrderStatus.CANCELLED }
                    });
                    cancelled = result.count > 0;
                  } else {
                    await orderDelegate.update({
                      where: { id: order.id },
                      data: { status: OrderStatus.CANCELLED }
                    });
                    cancelled = true;
                  }
                  if (cancelled) {
                    if (staleFromStatus === OrderStatus.PENDING_PAYMENT) {
                      await releaseReservationsForOrder(tx, order.id);
                    }
                    await clearUnfinalizedCouponLinks(tx, order.id);
                    await tx.orderStatusHistory.create({
                      data: {
                        orderId: order.id,
                        fromStatus: staleFromStatus,
                        toStatus: OrderStatus.CANCELLED,
                        triggeredBy: 'RECONCILIATION',
                        note:
                          staleFromStatus === OrderStatus.PAYMENT_FAILED
                            ? 'Auto-heal: stale payment failed checkout abandoned'
                            : 'Auto-heal: stale pending payment checkout abandoned'
                      }
                    });
                  }
                });
                await prisma.reconciliationIssue.updateMany({
                  where: {
                    aggregateRef: issueKey(order.id, staleIssueType(staleFromStatus)),
                    issueType: staleIssueType(staleFromStatus),
                    isResolved: false
                  },
                  data: {
                    isResolved: true,
                    resolvedAt: new Date()
                  }
                });
              }
            } catch (orderError) {
              log.error({ err: orderError, orderId: order.id }, 'Lifecycle check of one order failed');
              failedOrders.push(`${order.orderNumber}: ${orderError instanceof Error ? orderError.message : String(orderError)}`);
              if (failedOrders.length >= MAX_FAILED_ORDERS_PER_RUN) throw orderError;
            }
          }
          if (orders.length < pageSize) break;
          cursor = orders[orders.length - 1]?.id;
        }

        await resolveClearedIssues('ORDER_SHIPPED_WITHOUT_SHIPMENT', (order) => order.shipment === null && orderHasDelivery(order));
        // Every other type is over as soon as the order no longer shows it, however it got
        // fixed: by a heal, a late webhook or a person.
        for (const issueType of [
          'PAYMENT_CAPTURED_ORDER_NOT_CONFIRMED',
          'ORDER_CONFIRMED_WITHOUT_CAPTURED_PAYMENT',
          'REFUNDED_STATUS_MISMATCH',
          'SHIPMENT_TERMINAL_STATE_MISMATCH',
          'STALE_PENDING_PAYMENT',
          'STALE_PAYMENT_FAILED'
        ] as const) {
          await resolveClearedIssues(issueType, (order) =>
            detectLifecycleIssues(order, nowMs).some((issue) => issue.issueType === issueType)
          );
        }
        // Leaving the detection window is not a fix: only the worker's own history row, or
        // the order ending, closes these.
        for (const issueType of ['CONFIRMED_ORDER_NOT_PROCESSED', SOLD_STOCK_NOT_DEDUCTED_ISSUE] as const) {
          await resolveClearedIssues(
            issueType,
            (order) =>
              order.status !== OrderStatus.CANCELLED &&
              order.status !== OrderStatus.REFUNDED &&
              !order.statusHistory.some((entry) => SIDE_EFFECTS_DONE_TRIGGERS.has(entry.triggeredBy))
          );
        }
        await checkLongPendingRefunds({ prisma, alert: alertFn, nowMs });
        if (failedOrders.length > 0) {
          throw new Error(`Lifecycle check failed for ${failedOrders.length} order(s): ${failedOrders.join('; ')}`);
        }
      } finally {
        await healQueue.current?.close();
      }
    },
    { connection, maxStalledCount: MAX_STALLED_COUNT }
  );

  return worker;
}
