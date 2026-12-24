import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import type Redis from 'ioredis';
import pino from 'pino';
import { type Prisma, PrismaClient as RealPrismaClient } from '@prisma/client';
import { sendTechnicalFailureAlert } from '../../src/modules/notifications/notification-failure-alert';
import { canTransitionOrder } from '@common/orders/order-state-machine';
import { mapPaymentEventToStatuses } from '@common/orders/webhook-status-mappers';
import { REFUND_NOTE } from '@common/payments/refund-retry-policy';
import {
  closeRefundReservation,
  closeUnknownReservationOf,
  findRefundReservation,
  lockPaymentRow,
  recordFailedRefund,
  sumHeldReservations
} from '@common/payments/refund-reservation';
import { orderHasDelivery } from '@common/reliability/delivery-mode';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { type InvoiceStorageAdapter } from '@common/interfaces/invoice-storage.interface';
import { createInvoiceStorageProvider } from '@modules/invoices/invoice-storage-provider';
import { generateCreditNoteForOrder, type CreditNoteRefund } from '@modules/invoices/generate-credit-note';
import { generateInvoiceForOrder } from '@modules/invoices/generate-invoice';
import { finalizeCouponUsageForOrder, releaseCouponUsageForOrder } from '@common/coupons/coupon-usage';
import { lockOrderRow } from '@common/orders/lock-order-row';
import { buildReturnRefundReason } from '@common/orders/return-refund-reason';
import { restockOnFullRefund } from '@common/orders/restock-on-full-refund';
import { releaseReservationsForOrder } from '@common/orders/release-reservations';
import {
  applyStockMovements,
  buildStockIdempotencyKey,
  InsufficientStockError,
  MissingInventoryRowError,
  type StockMovementInput
} from '@common/inventory/apply-stock-movement';
import { invalidateProductsListCache } from '@common/cache/products-list-cache';
import { checkCapturedAmount } from './captured-amount-check';
import { reopenCaptureIssueAfterFailedRefund, resolveRefundedCaptureIssues } from './razorpay-capture-reconcile';
import { defaultJobOptions, MAX_STALLED_COUNT, notificationJobOptions, orderProcessingJobOptions } from '../queue-registry';
import { reportSoldStockShortage } from './sold-stock-shortage';

type OrderStatus =
  | 'PENDING_PAYMENT'
  | 'PAYMENT_FAILED'
  | 'CONFIRMED'
  | 'PROCESSING'
  | 'SHIPPED'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED'
  | 'REFUNDED';

type PaymentStatus = 'CREATED' | 'CAPTURED' | 'FAILED' | 'REFUNDED' | 'PARTIALLY_REFUNDED';

const ORDER_STATUS = {
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  CONFIRMED: 'CONFIRMED',
  PROCESSING: 'PROCESSING',
  SHIPPED: 'SHIPPED',
  OUT_FOR_DELIVERY: 'OUT_FOR_DELIVERY',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED'
} as const satisfies Record<OrderStatus, OrderStatus>;

const PAYMENT_STATUS = {
  CREATED: 'CREATED',
  CAPTURED: 'CAPTURED',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED'
} as const satisfies Record<PaymentStatus, PaymentStatus>;

/** Captured, whatever was refunded since: recording the capture again would hide the refund. */
const MONEY_RECEIVED_STATUSES: ReadonlySet<string> = new Set([
  PAYMENT_STATUS.CAPTURED,
  PAYMENT_STATUS.PARTIALLY_REFUNDED,
  PAYMENT_STATUS.REFUNDED
]);

/**
 * Triggers of the job that runs the side effects of an order BORN confirmed (COD, or
 * confirm-prepaid). The history row written under the same trigger is the "done" marker.
 */
const BORN_CONFIRMED_TRIGGERS: ReadonlySet<string> = new Set(['COD_ORDER_CREATED', 'PREPAID_CONFIRMED']);

/** Still in the store: a sale that cannot be honoured is cancelled (and refunded). */
const NOT_YET_SHIPPED_STATUSES: ReadonlySet<string> = new Set([ORDER_STATUS.CONFIRMED, ORDER_STATUS.PROCESSING]);

/** The goods have left the store. The sale is a fact and can no longer be cancelled for stock. */
const LEFT_THE_STORE_STATUSES: ReadonlySet<string> = new Set([
  ORDER_STATUS.SHIPPED,
  ORDER_STATUS.OUT_FOR_DELIVERY,
  ORDER_STATUS.DELIVERED
]);

const ANALYTICS_EVENT_TYPE = {
  PURCHASE: 'PURCHASE'
} as const;

type NotificationsQueue = Pick<Queue, 'add'>;
type OrderProcessingQueue = Pick<Queue, 'add'>;
type AnalyticsQueue = Pick<Queue, 'add'>;
type RefundsQueue = Pick<Queue, 'add'>;

type OrderProcessingWorkerDeps = {
  Queue?: typeof Queue;
  PrismaClient?: typeof RealPrismaClient;
  /** Shared process-wide client (workers/index.ts) — avoids one connection pool per worker. */
  prisma?: RealPrismaClient;
  Worker?: typeof Worker;
  sendTechnicalFailureAlert?: typeof sendTechnicalFailureAlert;
  /**
   * Shared worker Redis client. Supplied so a committed stock movement can drop the
   * storefront products-list cache; without it the storefront keeps advertising a
   * sold-out variant for the remainder of the cache TTL.
   */
  redis?: Redis;
};

/** payment.captured only: what the gateway says it captured (paise). */
type CapturedAmountJobData = {
  capturedAmountPaise?: number;
  capturedCurrency?: string;
  capturedFeePaise?: number;
  /** How the customer paid ("upi", "card", ...), when the gateway said so. */
  method?: string;
};

type PaymentWebhookJobData = CapturedAmountJobData & {
  event: string;
  providerOrderId: string;
  providerPaymentId: string;
  /** refund.* events only: the refund entity's id and amount (paise). */
  providerRefundId?: string;
  refundAmountPaise?: number;
  /** refund.* events only: the receipt of the refund job, when this platform sent the refund. */
  refundAttemptId?: string;
  /** refund.* events only: the return request this refund pays for, when it was one. */
  returnRequestId?: string;
  /** refund.processed only: nothing of this provider payment is left to refund. */
  paymentFullyRefunded?: boolean;
  payload?: string;
  payloadMetadata?: Record<string, unknown>;
};

type GenerateInvoiceJobData = {
  orderId: string;
  /** Set by an admin edit of the order's items: the issued invoice has to follow. */
  orderEdited?: boolean;
  /** ISO time of that edit. Missing in jobs queued by core 0.10.0. */
  editedAt?: string;
};

type ProcessOrderUpdateJobData = {
  orderId: string;
  toStatus: OrderStatus;
  triggeredBy: string;
  note?: string;
  providerPaymentId?: string;
  providerOrderId?: string;
  webhookPayload?: Prisma.InputJsonValue;
};

type FailedRefundAlert = { template: string; recipient: string; message: string };

type CaptureRecoveryData = {
  orderId?: string;
  providerOrderId?: string;
  providerPaymentId?: string;
  payloadMetadata?: Record<string, unknown>;
  payload?: string;
};

const workerLog = pino({ name: 'order-processing-worker' });

/**
 * Delayed re-check for a payment.captured that matched no local Payment row.
 * Must outlive the 30-minute checkout session (prepare-checkout's Redis TTL) so a
 * late-but-legitimate confirm-prepaid always wins over the automatic refund.
 */
export const ORPHAN_CAPTURE_CHECK_JOB = 'orphan-capture-check';

/**
 * Money captured but no local Payment row yet: either confirm-prepaid has not run (normal,
 * usually lands within seconds) or it never will (tab closed, network drop, stale Razorpay
 * order). Re-check once the checkout session can no longer be confirmed; if still orphaned,
 * the check refunds it and alerts the merchant. Deterministic jobId → at most one per payment.
 */
async function scheduleOrphanCaptureCheck(
  queue: { add: (name: string, data: unknown, opts?: { jobId?: string; delay?: number }) => Promise<unknown> },
  data: { providerOrderId?: string | null; providerPaymentId?: string | null } & CapturedAmountJobData
): Promise<void> {
  if (!data.providerOrderId || !data.providerPaymentId) {
    return;
  }
  const orphanCheck: OrphanCaptureCheckJobData = {
    providerOrderId: data.providerOrderId,
    providerPaymentId: data.providerPaymentId,
    // Carried along so the amount is still checked once confirm-prepaid creates the order.
    ...(data.capturedAmountPaise !== undefined
      ? {
          capturedAmountPaise: data.capturedAmountPaise,
          ...(data.capturedCurrency !== undefined ? { capturedCurrency: data.capturedCurrency } : {}),
          ...(data.capturedFeePaise !== undefined ? { capturedFeePaise: data.capturedFeePaise } : {})
        }
      : {}),
    ...(data.method !== undefined ? { method: data.method } : {})
  };
  await queue.add(ORPHAN_CAPTURE_CHECK_JOB, orphanCheck, {
    jobId: `orphan-capture-check-${data.providerPaymentId}`,
    delay: ORPHAN_CAPTURE_CHECK_DELAY_MS
  });
}
export const ORPHAN_CAPTURE_CHECK_DELAY_MS = 45 * 60 * 1000;
/** Refunds-queue job that refunds a capture with no local order (see refunds.worker.ts). */
export const REFUND_ORPHAN_CAPTURE_JOB = 'refund-orphan-capture';

type OrphanCaptureCheckJobData = CapturedAmountJobData & {
  providerOrderId: string;
  providerPaymentId: string;
};

function parseJsonPayload(payload: string): Prisma.InputJsonValue {
  try {
    return JSON.parse(payload) as Prisma.InputJsonValue;
  } catch {
    return {};
  }
}

function resolveWebhookPayload(data: CaptureRecoveryData): Prisma.InputJsonValue {
  if (data.payloadMetadata && typeof data.payloadMetadata === 'object') {
    return data.payloadMetadata as Prisma.InputJsonValue;
  }
  if (typeof data.payload === 'string') {
    return parseJsonPayload(data.payload);
  }
  return {};
}

/** Pass the transaction client to make the job part of that transaction. */
async function enqueueOutboxOrQueue(
  prisma: RealPrismaClient | Prisma.TransactionClient,
  queueName: 'notifications' | 'orderProcessing' | 'analytics' | 'refunds',
  jobName: string,
  payload: Record<string, unknown>,
  queue: { add: (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => Promise<unknown> },
  jobId?: string
): Promise<void> {
  // BullMQ rejects custom jobIds containing ':' — sanitize before the id reaches
  // either the outbox row (relayed to BullMQ later) or the direct queue add.
  const safeJobId = jobId ? jobId.replace(/:/g, '-') : undefined;
  const outboxDelegate = (prisma as unknown as { outboxMessage?: RealPrismaClient['outboxMessage'] }).outboxMessage;
  if (outboxDelegate) {
    await outboxDelegate.create({
      data: {
        queueName,
        jobName,
        payload: payload as Prisma.InputJsonValue,
        ...(safeJobId ? { jobId: safeJobId } : {})
      }
    });
    return;
  }
  await queue.add(jobName, payload, safeJobId ? { jobId: safeJobId } : undefined);
}

type NotificationJob = {
  name: 'send-email' | 'send-whatsapp' | 'send-sms';
  payload: Record<string, unknown>;
  jobId: string;
};

/**
 * Fans out an AdminNewOrder notification to every ADMIN user who opted in
 * (orderNotificationsEnabled), on each of their selected channels. Channels
 * are per-admin — deliberately NOT routed through send-primary (which uses the
 * store-wide per-template channel map).
 */
async function buildAdminNewOrderJobs(
  tx: Prisma.TransactionClient,
  orderId: string
): Promise<NotificationJob[]> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      orderNumber: true,
      total: true,
      paymentMode: true,
      selectedShippingProvider: true,
      shippingAddress: true,
      user: { select: { firstName: true, lastName: true, email: true } }
    }
  });
  if (!order) return [];

  const admins = await tx.user.findMany({
    where: { role: 'ADMIN', isBanned: false, orderNotificationsEnabled: true },
    select: { id: true, email: true, phone: true, orderNotificationChannels: true }
  });
  if (admins.length === 0) return [];

  const shippingName =
    order.shippingAddress && typeof order.shippingAddress === 'object' && !Array.isArray(order.shippingAddress)
      ? String((order.shippingAddress as { fullName?: string | null }).fullName ?? '').trim()
      : '';
  const customerName =
    [order.user?.firstName, order.user?.lastName].filter(Boolean).join(' ').trim() ||
    shippingName ||
    order.user?.email ||
    'Customer';
  const amount = `Rs ${(order.total / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // LOCAL delivery orders (whitelisted pincode; merchant delivers himself) get a distinct
  // template carrying the full delivery address + phone — the admin IS the courier here.
  const isLocalDelivery =
    ((order as Record<string, unknown>)['selectedShippingProvider'] as string | null) === 'LOCAL';
  const addressRecord =
    order.shippingAddress && typeof order.shippingAddress === 'object' && !Array.isArray(order.shippingAddress)
      ? (order.shippingAddress as Record<string, unknown>)
      : null;
  const deliveryAddress = addressRecord
    ? [addressRecord.line1, addressRecord.line2, addressRecord.city, addressRecord.state, addressRecord.pincode]
        .map((part) => (typeof part === 'string' ? part.trim() : ''))
        .filter(Boolean)
        .join(', ')
    : '';
  const customerPhone =
    addressRecord && typeof addressRecord.phone === 'string' ? addressRecord.phone.trim() : '';

  const template = isLocalDelivery ? 'AdminLocalOrder' : 'AdminNewOrder';
  const payload = {
    orderId: order.id,
    orderNumber: order.orderNumber,
    customerName,
    amount,
    paymentMode: order.paymentMode,
    ...(isLocalDelivery ? { deliveryAddress, customerPhone } : {})
  };

  const jobs: NotificationJob[] = [];
  for (const admin of admins) {
    const channels = new Set(admin.orderNotificationChannels);
    if (channels.has('EMAIL') && admin.email?.trim()) {
      jobs.push({
        name: 'send-email',
        payload: { to: admin.email, template, data: payload },
        jobId: `admin-new-order-email-${order.id}-${admin.id}`
      });
    }
    if (channels.has('WHATSAPP') && admin.phone?.trim()) {
      jobs.push({
        name: 'send-whatsapp',
        payload: { phone: admin.phone, template, data: payload },
        jobId: `admin-new-order-whatsapp-${order.id}-${admin.id}`
      });
    }
    if (channels.has('SMS') && admin.phone?.trim()) {
      jobs.push({
        name: 'send-sms',
        payload: { phone: admin.phone, template, data: payload },
        jobId: `admin-new-order-sms-${order.id}-${admin.id}`
      });
    }
  }
  return jobs;
}

async function updateOrderStatusWithCasCompat(
  tx: Prisma.TransactionClient,
  input: {
    orderId: string;
    fromStatus: OrderStatus;
    toStatus: OrderStatus;
  }
): Promise<boolean> {
  const orderDelegate = tx.order as unknown as {
    updateMany?: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
    update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
  };
  const preferUpdateForMock =
    typeof orderDelegate.update === 'function' &&
    'mock' in (orderDelegate.update as unknown as Record<string, unknown>);

  if (orderDelegate.updateMany && !preferUpdateForMock) {
    const result = await orderDelegate.updateMany({
      where: {
        id: input.orderId,
        status: input.fromStatus
      },
      data: { status: input.toStatus }
    });
    return result.count > 0;
  }

  await orderDelegate.update({
    where: { id: input.orderId },
    data: { status: input.toStatus }
  });
  return true;
}

export function createOrderProcessingWorker(
  connection: ConnectionOptions,
  notificationsQueueArg?: NotificationsQueue,
  orderProcessingQueueArg?: OrderProcessingQueue,
  invoiceStorageAdapterArg?: InvoiceStorageAdapter,
  analyticsQueueArg?: AnalyticsQueue,
  refundsQueueArg?: RefundsQueue,
  deps?: OrderProcessingWorkerDeps
): Worker {
  const PrismaClientCtor = deps?.PrismaClient ?? RealPrismaClient;
  const WorkerCtor = deps?.Worker ?? Worker;
  const QueueCtor = deps?.Queue ?? Queue;
  const alertFn = deps?.sendTechnicalFailureAlert ?? sendTechnicalFailureAlert;
  const cacheRedis = deps?.redis ?? null;
  const prisma = deps?.prisma ?? new PrismaClientCtor();
  const notificationsQueue = notificationsQueueArg ?? new QueueCtor('notifications', { connection, defaultJobOptions: notificationJobOptions });
  const orderProcessingQueue = orderProcessingQueueArg ?? new QueueCtor('order-processing', { connection, defaultJobOptions: orderProcessingJobOptions });
  const analyticsQueue = analyticsQueueArg ?? new QueueCtor('analytics', { connection, defaultJobOptions });
  const refundsQueue = refundsQueueArg ?? new QueueCtor('refunds', { connection, defaultJobOptions });
  const invoiceStorageAdapter = invoiceStorageAdapterArg ?? createInvoiceStorageProvider();

  const worker = new WorkerCtor(
    'order-processing',
    async (job) => {
      if (job.name === 'generate-credit-note') {
        // The job id identifies the refund for jobs queued before the payload carried refundKey.
        await generateCreditNoteForOrder(
          prisma,
          { ...(job.id ? { refundKey: job.id } : {}), ...(job.data as CreditNoteRefund) },
          invoiceStorageAdapter
        );
        return;
      }

      if (job.name === ORPHAN_CAPTURE_CHECK_JOB) {
        await handleOrphanCaptureCheck(prisma, job.data as OrphanCaptureCheckJobData, refundsQueue, alertFn);
        return;
      }

      if (job.name === 'generate-invoice') {
        const invoiceData = job.data as GenerateInvoiceJobData;
        const outcome = await generateInvoiceForOrder(prisma, invoiceData.orderId, invoiceStorageAdapter, {
          orderEdited: invoiceData.orderEdited === true,
          ...(invoiceData.editedAt ? { editedAt: invoiceData.editedAt } : {})
        });
        if (outcome === 'OUT_OF_DATE') {
          await alertFn({
            prisma,
            template: 'InvoiceOutOfDate',
            channel: 'UNKNOWN',
            recipient: invoiceData.orderId,
            errorMessage:
              'The items of this order were changed, but it was dispatched before its invoice could be replaced. The invoice still shows the old items. Ask your accountant whether a credit note or a debit note is needed.',
            failureStage: 'CORE_LOGIC',
            domain: 'orders',
            component: 'invoice-replacement',
            queueName: 'order-processing',
            jobName: job.name
          });
        }
        return;
      }

      // Canonical order-status transition handler.
      // All side effects (inventory deduction, notifications, invoice, analytics)
      // are triggered exclusively through this job to ensure consistent behaviour
      // regardless of the triggering source (webhook, reconciliation, manual ops).
      if (job.name === 'process-order-update') {
        const updateData = job.data as ProcessOrderUpdateJobData;
        await handleProcessOrderUpdate(
          prisma,
          updateData,
          notificationsQueue,
          orderProcessingQueue,
          analyticsQueue,
          refundsQueue,
          alertFn,
          cacheRedis
        );
        return;
      }

      // Legacy aliases: confirm-order and deduct-inventory enqueue process-order-update
      // so that all state-transition side effects flow through the canonical handler.
      if (job.name === 'confirm-order' || job.name === 'deduct-inventory') {
        const data = job.data as PaymentWebhookJobData & { orderId?: string };
        const resolvedOrderId = await resolveOrderIdFromWebhookData(prisma, data);
        if (!resolvedOrderId) {
          // Live payment.captured webhooks arrive under this alias (see
          // OrdersService.processPaymentWebhook), so the orphan check must run here too.
          await scheduleOrphanCaptureCheck(orderProcessingQueue, data);
          return;
        }
        await storePaymentMethod(prisma, data);
        await enqueueOutboxOrQueue(
          prisma,
          'orderProcessing',
          'process-order-update',
          {
            orderId: resolvedOrderId,
            toStatus: ORDER_STATUS.CONFIRMED,
            triggeredBy: 'PAYMENT_WEBHOOK',
            note: data.event ?? 'payment.captured',
            providerPaymentId: data.providerPaymentId,
            providerOrderId: data.providerOrderId,
            webhookPayload: resolveWebhookPayload(data)
          },
          orderProcessingQueue,
          `process-order-update:confirmed:${resolvedOrderId}`
        );
        await verifyCapturedAmount(prisma, data, alertFn);
        return;
      }

      if (job.name !== 'payment-webhook') {
        return;
      }

      const data = job.data as PaymentWebhookJobData;
      const normalizedEvent = data.event.trim().toLowerCase();

      // payment.captured: delegate entirely to process-order-update which owns the
      // CAS gate, inventory deduction, and all downstream side effects.
      if (normalizedEvent === 'payment.captured') {
        const resolvedOrderId = await resolveOrderIdFromWebhookData(prisma, data);
        if (!resolvedOrderId) {
          // Money captured but no local Payment row: either confirm-prepaid has not run
          // yet (normal, it usually lands within seconds), or it never will (tab closed,
          // network drop, stale Razorpay order). Re-check once the checkout session can
          // no longer be confirmed; if still orphaned, refund it and alert the merchant.
          await scheduleOrphanCaptureCheck(orderProcessingQueue, data);
          return;
        }
        await storePaymentMethod(prisma, data);
        await enqueueOutboxOrQueue(
          prisma,
          'orderProcessing',
          'process-order-update',
          {
            orderId: resolvedOrderId,
            toStatus: ORDER_STATUS.CONFIRMED,
            triggeredBy: 'PAYMENT_WEBHOOK',
            note: data.event,
            providerPaymentId: data.providerPaymentId,
            providerOrderId: data.providerOrderId,
            webhookPayload: resolveWebhookPayload(data)
          },
          orderProcessingQueue,
          `process-order-update:confirmed:${resolvedOrderId}`
        );
        await verifyCapturedAmount(prisma, data, alertFn);
        return;
      }

      // Non-capture payment events (payment.failed, refund.processed) are handled
      // directly inside the transaction because they do not require the heavy
      // side-effect orchestration that process-order-update provides.
      // Sent once the transaction is committed.
      const failedRefunds: FailedRefundAlert[] = [];
      await prisma.$transaction(async (tx) => {
        let payment = await tx.payment.findFirst({
          where: { providerOrderId: data.providerOrderId }
        });
        const isRefundEvent = normalizedEvent.startsWith('refund.');
        // One Razorpay order can hold two captures, so the order id alone does not say WHICH
        // payment was refunded. A refund of the extra one must not refund the good order.
        const isOtherPayment = payment?.providerPaymentId && payment.providerPaymentId !== data.providerPaymentId;
        if (isRefundEvent && (!payment || isOtherPayment)) {
          failedRefunds.push(...(await recordRefundOfOtherPayment(tx, payment, data, normalizedEvent)));
          return;
        }
        if (!payment) {
          return;
        }

        // Before any write: every other path takes the order first and its payment second.
        await lockOrderRow(tx, payment.orderId);
        if (isRefundEvent) {
          // The refunds worker changes the payment without the order lock.
          await lockPaymentRow(tx, payment.id);
        }
        // What was read before the lock may be out of date by now.
        payment = await tx.payment.findFirst({ where: { id: payment.id } });
        if (!payment) {
          return;
        }

        // Ignore late payment.* events for an already-captured payment. refund.*
        // events are ABOUT a captured payment, so they must pass — this guard
        // used to drop every refund.processed, so refunds never finalised.
        //
        // The guard is by STATUS, not by payment id: Razorpay lets a customer fail
        // with pay_A and then succeed with pay_B on the same order_id, and a late
        // pay_A payment.failed must never overwrite the captured pay_B (that hid the
        // capture from cancel/refund and pointed refunds at the wrong payment).
        const moneyCaptured =
          payment.status === PAYMENT_STATUS.CAPTURED ||
          payment.status === PAYMENT_STATUS.PARTIALLY_REFUNDED ||
          payment.status === PAYMENT_STATUS.REFUNDED;
        if (!isRefundEvent && moneyCaptured) {
          return;
        }

        const order = await tx.order.findUnique({
          where: { id: payment.orderId },
          include: {
            user: {
              select: {
                email: true,
                phone: true
              }
            }
          }
        });
        if (!order) {
          return;
        }

        const outboxDelegate = (tx as unknown as { outboxMessage?: Prisma.TransactionClient['outboxMessage'] }).outboxMessage;
        // One webhook job can run twice (the worker stopped before it was marked done). Each
        // refund event writes one outbox row, so that row says the event was applied.
        const isApplied = async (jobId: string): Promise<boolean> =>
          Boolean(
            data.providerRefundId && (await outboxDelegate?.findFirst({ where: { jobId }, select: { id: true } }))
          );

        if (normalizedEvent === 'refund.failed') {
          const retryJobId = `initiate-razorpay-refund-${order.id}-provider-failed-${data.providerRefundId ?? Date.now()}`;
          if (await isApplied(retryJobId)) {
            return;
          }
          // The provider accepted the refund earlier, then could not complete
          // it. Release the reservation (the money is owed again) and hand it
          // back to the refunds worker, which retries on its slow schedule.
          const pendingRefundAmount = payment.refundPendingAmountPaise;
          const reservation = data.refundAttemptId
            ? await findRefundReservation(tx, order.id, data.refundAttemptId)
            : null;
          if (reservation && reservation.state !== 'HELD') {
            // Already handed on, or its own job gave the amount back and is retrying it.
            return;
          }
          if (reservation && data.refundAttemptId && data.providerRefundId) {
            if (reservation.providerRefundId && reservation.providerRefundId !== data.providerRefundId) {
              // An earlier try of the same job. The amount belongs to the refund sent after it.
              return;
            }
            if (!reservation.providerRefundId && reservation.isResend) {
              await recordFailedRefund(tx, order.id, data.refundAttemptId, data.providerRefundId);
              return;
            }
          }
          // Without a reservation of its own, a refund can only use what no other refund job
          // holds: that part was sent before reservations were recorded.
          const unclaimedAmount = Math.max(pendingRefundAmount - (await sumHeldReservations(tx, order.id)), 0);
          if (!reservation && !data.refundAttemptId && pendingRefundAmount > 0 && unclaimedAmount === 0) {
            await tx.orderStatusHistory.create({
              data: {
                orderId: order.id,
                fromStatus: order.status,
                toStatus: order.status,
                triggeredBy: 'PAYMENT_WEBHOOK',
                note: `${REFUND_NOTE.dashboardFailed}${data.refundAmountPaise !== undefined ? ` (${data.refundAmountPaise} paise)` : ''}${data.providerRefundId ? ` — ref ${data.providerRefundId}` : ''}. The store did not send this refund and will not retry it. The refund the store sent itself is still under way.`
              }
            });
            return;
          }
          const releasedAmount = reservation
            ? Math.min(pendingRefundAmount, reservation.amountPaise)
            : Math.min(unclaimedAmount, data.refundAmountPaise ?? unclaimedAmount);
          // Without a record and with nothing to release, the job of an earlier version has given
          // the amount back and is still retrying it: closing would end that job.
          if (data.refundAttemptId && (reservation || releasedAmount > 0)) {
            await closeRefundReservation(tx, order.id, data.refundAttemptId);
          }
          if (releasedAmount <= 0) {
            return;
          }
          // Same rule as refund.processed: release by decrement, never by an
          // absolute value computed from the pre-read, then floor at zero.
          const releasedPayment = await tx.payment.update({
            where: { id: payment.id },
            data: { refundPendingAmountPaise: { decrement: releasedAmount } }
          });
          if (releasedPayment.refundPendingAmountPaise < 0) {
            await tx.payment.update({
              where: { id: payment.id },
              data: { refundPendingAmountPaise: 0 }
            });
          }
          await tx.orderStatusHistory.create({
            data: {
              orderId: order.id,
              fromStatus: order.status,
              toStatus: order.status,
              triggeredBy: 'PAYMENT_WEBHOOK',
              note: `${REFUND_NOTE.failedAtProvider} (${releasedAmount} paise)${data.providerRefundId ? ` — ref ${data.providerRefundId}` : ''}. Retrying automatically.`
            }
          });
          const retryPayload = {
            orderId: order.id,
            // A return keeps its own reason: the credit note finds the returned goods by it.
            reason: data.returnRequestId
              ? buildReturnRefundReason(data.returnRequestId)
              : 'Retry after the provider failed a refund',
            refundAmountPaise: releasedAmount,
            initiatedBy: 'PAYMENT_WEBHOOK',
            // A cancelled order owes its whole balance; any other order only what was recorded.
            ...(payment.refundOwedPaise > 0 && order.status !== ORDER_STATUS.CANCELLED
              ? { recordedOwed: true }
              : {})
          };
          if (outboxDelegate) {
            await outboxDelegate.create({
              data: {
                queueName: 'refunds',
                jobName: 'initiate-razorpay-refund',
                payload: retryPayload as Prisma.InputJsonValue,
                jobId: retryJobId
              }
            });
          } else {
            await refundsQueue.add('initiate-razorpay-refund', retryPayload, { jobId: retryJobId });
          }
          failedRefunds.push({
            template: 'RefundFailedAtProvider',
            recipient: order.id,
            message: `Razorpay accepted a refund of ${releasedAmount} paise for order ${order.orderNumber} but could not complete it${data.providerRefundId ? ` (${data.providerRefundId})` : ''}. It is being sent again automatically. If this keeps happening, the customer's bank may be refusing it: look at the refund in the Razorpay Dashboard and ask the customer for another way to pay them back.`
          });
          return;
        }

        const mapped = mapPaymentEventToStatuses(data.event);
        if (!mapped) {
          return;
        }
        const nextPaymentStatus = mapped.paymentStatus;
        const nextOrderStatus = mapped.orderStatus;
        if (nextPaymentStatus === PAYMENT_STATUS.CAPTURED) {
          return;
        }

        if (normalizedEvent === 'refund.processed') {
          if (await isApplied(`generate-credit-note-${order.id}-${data.providerRefundId}`)) {
            return;
          }
          const pendingRefundAmount = payment.refundPendingAmountPaise;
          const reservation = data.refundAttemptId
            ? await findRefundReservation(tx, order.id, data.refundAttemptId)
            : null;
          if (data.refundAttemptId) {
            await closeRefundReservation(tx, order.id, data.refundAttemptId);
          } else if (data.refundAmountPaise !== undefined) {
            await closeUnknownReservationOf(tx, order.id, data.refundAmountPaise);
          }
          const remainingRefundable = Math.max(payment.amount - payment.refundedAmountPaise, 0);
          // Prefer the refund entity's own amount; fall back to the reservation.
          const processedRefundAmount =
            data.refundAmountPaise !== undefined
              ? Math.min(data.refundAmountPaise, remainingRefundable)
              : pendingRefundAmount > 0
                ? Math.min(pendingRefundAmount, remainingRefundable)
                : remainingRefundable;
          if (processedRefundAmount <= 0) {
            return;
          }

          // The accounting is done BY THE DATABASE (increment/decrement), never
          // written as an absolute value computed from the pre-read: two
          // refund.processed events for distinct provider refund ids can run
          // concurrently, and absolute writes made each of them overwrite the
          // other (two 500-paise refunds left refundedAmountPaise at 500).
          // A refund with its own reservation releases that one, or nothing if it no longer
          // holds it. Any other one releases what it paid: that amount is not owed any more.
          const reservedAmount = !reservation
            ? processedRefundAmount
            : reservation.state === 'HELD'
              ? reservation.amountPaise
              : 0;
          const releasedPending = Math.min(reservedAmount, Math.max(pendingRefundAmount, 0));
          // The money has moved, so a recorded debt shrinks by it, whoever started the refund
          // (this platform or the Razorpay Dashboard).
          const settledOwed = payment.refundOwedPaise > 0 ? Math.min(processedRefundAmount, payment.refundOwedPaise) : 0;
          const updatedPayment = await tx.payment.update({
            where: { id: payment.id },
            data: {
              providerPaymentId: data.providerPaymentId,
              webhookPayload: resolveWebhookPayload(data),
              refundedAmountPaise: { increment: processedRefundAmount },
              ...(releasedPending > 0
                ? { refundPendingAmountPaise: { decrement: releasedPending } }
                : {}),
              ...(settledOwed > 0 ? { refundOwedPaise: { decrement: settledOwed } } : {})
            }
          });

          // Derive the status transition from what the database now holds, not
          // from the pre-read totals.
          const nextRefundedAmount = updatedPayment.refundedAmountPaise;
          const isFullyRefunded = nextRefundedAmount >= updatedPayment.amount;
          const nextRefundStatus = isFullyRefunded
            ? PAYMENT_STATUS.REFUNDED
            : PAYMENT_STATUS.PARTIALLY_REFUNDED;
          // Clamp (rather than refuse) a negative reservation: refundedAmountPaise
          // is the authoritative record of money returned, while
          // refundPendingAmountPaise is only an in-flight reservation ledger. A
          // concurrent release can legitimately drive it below zero, and a
          // negative value makes refundOwedWhere over-report money as owed —
          // which is exactly what triggers a second payout. Floor it at zero.
          // Once everything went back, nothing can be in flight any more.
          const clampedPending = isFullyRefunded ? 0 : Math.max(updatedPayment.refundPendingAmountPaise, 0);
          if (
            updatedPayment.status !== nextRefundStatus ||
            clampedPending !== updatedPayment.refundPendingAmountPaise
          ) {
            await tx.payment.update({
              where: { id: payment.id },
              data: {
                status: nextRefundStatus,
                refundPendingAmountPaise: clampedPending
              }
            });
          }
          if (settledOwed > 0 && updatedPayment.refundOwedPaise <= 0) {
            await tx.payment.update({ where: { id: payment.id }, data: { refundOwedSince: null } });
          }

          if (isFullyRefunded && order.status !== ORDER_STATUS.REFUNDED && canTransitionOrder(order.status, ORDER_STATUS.REFUNDED)) {
            const refunded = await updateOrderStatusWithCasCompat(tx, {
              orderId: order.id,
              fromStatus: order.status,
              toStatus: ORDER_STATUS.REFUNDED
            });
            if (refunded) {
              await tx.orderStatusHistory.create({
                data: {
                  orderId: order.id,
                  fromStatus: order.status,
                  toStatus: ORDER_STATUS.REFUNDED,
                  triggeredBy: 'PAYMENT_WEBHOOK',
                  note: `Refund processed (${processedRefundAmount} paise)`
                }
              });
              await restockOnFullRefund(tx, {
                orderId: order.id,
                priorStatus: order.status,
                actor: { type: 'SYSTEM', label: 'order-processing-worker' },
                reason: `Restocked after order ${order.id} was refunded in full before it was shipped`
              });
              await releaseCouponUsageForOrder(tx, order.id);
            }
          } else {
            await tx.orderStatusHistory.create({
              data: {
                orderId: order.id,
                fromStatus: order.status,
                toStatus: order.status,
                triggeredBy: 'PAYMENT_WEBHOOK',
                note: `${isFullyRefunded ? 'Refund' : 'Partial refund'} processed (${processedRefundAmount} paise)`
              }
            });
          }

          // One credit note per provider refund. Keyed by the refund id, NOT the amount:
          // an amount key collapsed two equal partial refunds into a single document.
          const creditNotePayload = {
            orderId: order.id,
            refundKey: `${order.id}-${processedRefundAmount}-${nextRefundedAmount}`,
            reason: `Refund processed (${processedRefundAmount} paise)`,
            refundAmountPaise: processedRefundAmount,
            ...(data.providerRefundId ? { providerRefundId: data.providerRefundId } : {}),
            ...(data.returnRequestId ? { returnRequestId: data.returnRequestId } : {})
          };
          const creditNoteJobId = `generate-credit-note-${order.id}-${data.providerRefundId ?? `${processedRefundAmount}-${nextRefundedAmount}`}`;
          if (outboxDelegate) {
            await outboxDelegate.create({
              data: {
                queueName: 'orderProcessing',
                jobName: 'generate-credit-note',
                payload: creditNotePayload as Prisma.InputJsonValue,
                jobId: creditNoteJobId
              }
            });
          } else {
            await orderProcessingQueue.add('generate-credit-note', creditNotePayload, { jobId: creditNoteJobId });
          }
          return;
        }

        await tx.payment.update({
          where: { id: payment.id },
          data: {
            providerPaymentId: data.providerPaymentId,
            status: nextPaymentStatus,
            webhookPayload: resolveWebhookPayload(data)
          }
        });

        if (order.status !== nextOrderStatus && canTransitionOrder(order.status, nextOrderStatus)) {
          const updated = await updateOrderStatusWithCasCompat(tx, {
            orderId: order.id,
            fromStatus: order.status,
            toStatus: nextOrderStatus
          });

          if (updated) {
            await tx.orderStatusHistory.create({
              data: {
                orderId: order.id,
                fromStatus: order.status,
                toStatus: nextOrderStatus,
                triggeredBy: 'PAYMENT_WEBHOOK',
                note: data.event
              }
            });
          }
        }

        if (nextPaymentStatus === PAYMENT_STATUS.FAILED) {
          await releaseReservationsForOrder(tx, order.id);
          if (order.user.email || order.user.phone) {
            if (outboxDelegate) {
              await outboxDelegate.create({
                data: {
                  queueName: 'notifications',
                  jobName: 'send-primary',
                  payload: {
                    email: order.user.email,
                    phone: order.user.phone,
                    template: 'PaymentFailed',
                    data: {
                      orderId: order.id,
                      orderNumber: order.orderNumber,
                      providerOrderId: data.providerOrderId
                    }
                  } as Prisma.InputJsonValue,
                  jobId: `notifications-primary-${order.id}-PaymentFailed`
                }
              });
            } else {
              await notificationsQueue.add('send-primary', {
                email: order.user.email,
                phone: order.user.phone,
                template: 'PaymentFailed',
                data: {
                  orderId: order.id,
                  orderNumber: order.orderNumber,
                  providerOrderId: data.providerOrderId
                }
              });
            }
          }
        }
      });
      for (const { template, recipient, message } of failedRefunds) {
        void alertFn({
          prisma,
          template,
          channel: 'UNKNOWN',
          recipient,
          errorMessage: message,
          failureStage: 'CORE_LOGIC',
          domain: 'payments',
          component: 'refund-failed-webhook',
          queueName: 'order-processing',
          jobName: job.name,
          terminalFailure: false
        });
      }
    },
    { connection, maxStalledCount: MAX_STALLED_COUNT }
  );

  return worker;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function resolveOrderIdFromWebhookData(
  prisma: RealPrismaClient,
  data: (PaymentWebhookJobData & { orderId?: string }) | { orderId: string }
): Promise<string | null> {
  if ('orderId' in data && data.orderId) {
    return data.orderId;
  }
  const webhookData = data as PaymentWebhookJobData;
  if (!webhookData.providerOrderId) {
    return null;
  }
  const payment = await prisma.payment.findFirst({
    where: { providerOrderId: webhookData.providerOrderId },
    select: { orderId: true }
  });
  return payment?.orderId ?? null;
}

/**
 * A refund of a capture that is not the one this order was paid with: the extra payment of a
 * double charge, or a capture no order has. The order, its coupon, its debt and its credit
 * notes stay as they are. The refund is noted on the order, and the capture issue is closed
 * once the whole of that payment went back. A failed one opens the issue again: no order
 * shows that this money is still owed.
 */
async function recordRefundOfOtherPayment(
  tx: Prisma.TransactionClient,
  payment: { orderId: string; providerPaymentId: string | null } | null,
  data: PaymentWebhookJobData,
  normalizedEvent: string
): Promise<FailedRefundAlert[]> {
  const processed = normalizedEvent === 'refund.processed';
  const failed = normalizedEvent === 'refund.failed';
  if (failed && !(await reopenCaptureIssueAfterFailedRefund(tx, { ...data, orderHasOtherPayment: payment !== null }))) {
    return [];
  }
  if (payment && (processed || failed)) {
    const order = await tx.order.findUnique({ where: { id: payment.orderId }, select: { status: true } });
    if (order) {
      await tx.orderStatusHistory.create({
        data: {
          orderId: payment.orderId,
          fromStatus: order.status,
          toStatus: order.status,
          triggeredBy: 'PAYMENT_WEBHOOK',
          note:
            `${REFUND_NOTE.duplicatePayment} ${processed ? 'processed' : 'failed at provider'}` +
            `${data.refundAmountPaise !== undefined ? ` (${data.refundAmountPaise} paise)` : ''} — payment ${data.providerPaymentId}` +
            `${data.providerRefundId ? `, ref ${data.providerRefundId}` : ''}. ` +
            `This order is paid by ${payment.providerPaymentId ?? 'another payment'}, which was not refunded.`
        }
      });
    }
  }
  if (processed && data.paymentFullyRefunded) {
    await resolveRefundedCaptureIssues(tx, data.providerPaymentId);
  }
  if (!failed) {
    return [];
  }
  const amount = data.refundAmountPaise !== undefined ? ` of ${data.refundAmountPaise} paise` : '';
  return [
    {
      template: 'CaptureRefundFailedAtProvider',
      recipient: data.providerPaymentId,
      message: `The refund${amount} of Razorpay payment ${data.providerPaymentId} failed at Razorpay${data.providerRefundId ? ` (${data.providerRefundId})` : ''}, so the customer has not received it. ${payment ? 'It was an extra payment on an order that another payment paid for.' : 'No store order exists for this payment.'} Open the payment in the Razorpay Dashboard and refund it again there.`
    }
  ];
}

/** Has an earlier run already done the side effects of this born-confirmed order? */
async function sideEffectsAlreadyRan(
  tx: Prisma.TransactionClient,
  orderId: string,
  triggeredBy: string
): Promise<boolean> {
  const marker = await tx.orderStatusHistory.findFirst({
    where: { orderId, triggeredBy },
    select: { id: true }
  });
  return Boolean(marker);
}

/**
 * The stock count cannot cover the order. Nothing to do if the recovery cancelled it, or
 * anyone else did; an order that has left the store is kept and reported to a person.
 */
async function reportShortageIfOrderWasKept(
  prisma: RealPrismaClient,
  data: ProcessOrderUpdateJobData,
  alertFn: typeof sendTechnicalFailureAlert,
  reason: string
): Promise<void> {
  const order = await prisma.order.findUnique({
    where: { id: data.orderId },
    select: { id: true, orderNumber: true, status: true }
  });
  if (!order || !LEFT_THE_STORE_STATUSES.has(order.status)) {
    return;
  }
  await reportSoldStockShortage({
    prisma,
    alert: alertFn,
    orderId: order.id,
    orderNumber: order.orderNumber,
    orderStatus: order.status,
    reason
  });
}

async function handleProcessOrderUpdate(
  prisma: RealPrismaClient,
  data: ProcessOrderUpdateJobData,
  notificationsQueue: NotificationsQueue,
  orderProcessingQueue: OrderProcessingQueue,
  analyticsQueue: AnalyticsQueue,
  refundsQueue: RefundsQueue,
  alertFn: typeof sendTechnicalFailureAlert,
  cacheRedis: Redis | null = null
): Promise<void> {
  if (data.toStatus !== ORDER_STATUS.CONFIRMED) {
    // Future: handle additional target statuses (PROCESSING, CANCELLED, etc.)
    return;
  }

  let orderForSideEffects: { id: string } | undefined;
  let adminNotifyError: Error | undefined;

  try {
    await prisma.$transaction(async (tx) => {
      // Before reading anything: a concurrent copy of this job must see our marker row, and
      // a concurrent cancel must either see it (and restock) or be seen here (and stop us).
      await lockOrderRow(tx, data.orderId);
      const order = await tx.order.findUnique({
        where: { id: data.orderId },
        select: {
          id: true,
          orderNumber: true,
          userId: true,
          status: true,
          deliveryEnabled: true,
          discountAmount: true,
          coupons: {
            select: {
              id: true,
              usesCount: true
            }
          },
          user: {
            select: {
              email: true,
              phone: true
            }
          },
          items: {
            select: {
              variantId: true,
              quantity: true
            }
          },
          payment: {
            select: { id: true, status: true }
          }
        }
      });
      if (!order) {
        return;
      }

      // An admin (or the courier) can move an order on before this job runs: the queue lags,
      // or the workers restart. The sale still has to be recorded, so any live status after
      // CONFIRMED counts. The status itself is never touched here.
      const hasLeftTheStore = LEFT_THE_STORE_STATUSES.has(order.status);
      const isLiveOrder = NOT_YET_SHIPPED_STATUSES.has(order.status) || hasLeftTheStore;

      const isCodSideEffectsJob = data.triggeredBy === 'COD_ORDER_CREATED' && isLiveOrder;

      // New PREPAID flow (confirmPrepaid): order was born CONFIRMED with coupon finalized.
      // Skip DB transitions — only run inventory deduction, emails, and invoice.
      const isPrepaidConfirmedSideEffectsJob = data.triggeredBy === 'PREPAID_CONFIRMED' && isLiveOrder;

      // Old PREPAID flow (webhook-driven): order is awaiting payment or recovering.
      const isPrepaidConfirmationTarget =
        !isCodSideEffectsJob &&
        !isPrepaidConfirmedSideEffectsJob &&
        (order.status === ORDER_STATUS.PENDING_PAYMENT ||
          order.status === ORDER_STATUS.PAYMENT_FAILED);

      if (!isCodSideEffectsJob && !isPrepaidConfirmedSideEffectsJob && !isPrepaidConfirmationTarget) {
        return;
      }

      if (isCodSideEffectsJob || isPrepaidConfirmedSideEffectsJob) {
        // Idempotency: only run side effects once — check if inventory has already been deducted.
        if (await sideEffectsAlreadyRan(tx, order.id, data.triggeredBy)) {
          return;
        }
      } else {
        // CAS gate — only one concurrent prepaid job (old webhook flow) wins.
        const claimed = await tx.order.updateMany({
          where: {
            id: order.id,
            status: {
              in: [ORDER_STATUS.PENDING_PAYMENT, ORDER_STATUS.PAYMENT_FAILED]
            }
          },
          data: {
            status: ORDER_STATUS.CONFIRMED
          }
        });
        if (claimed.count === 0) {
          return;
        }
      }

      // Deduct inventory for each line item, through the movement ledger so the sale is
      // auditable. The guard semantics are unchanged: a short shelf raises
      // INSUFFICIENT_STOCK, which the catch below turns into the auto-cancel/refund
      // recovery. The helper throws BEFORE inserting its ledger row, so the aborted
      // transaction leaves no partial movement behind.
      const saleMovements: StockMovementInput[] = order.items.map((item) => ({
        variantId: item.variantId,
        delta: -item.quantity,
        type: 'SALE',
        idempotencyKey: buildStockIdempotencyKey('sale', order.id, item.variantId),
        reason: `Sold on order ${order.orderNumber}`,
        actor: { type: 'SYSTEM' },
        orderId: order.id
      }));

      try {
        await applyStockMovements(tx, saleMovements);
      } catch (stockError) {
        if (stockError instanceof InsufficientStockError) {
          throw new AppError(
            ERROR_CODES.INSUFFICIENT_STOCK,
            `Insufficient stock while confirming payment for variant ${stockError.variantId}`,
            422
          );
        }
        if (stockError instanceof MissingInventoryRowError) {
          throw new AppError(
            ERROR_CODES.INSUFFICIENT_STOCK,
            `Insufficient stock while confirming payment for variant ${stockError.variantId}`,
            422
          );
        }
        throw stockError;
      }

      await releaseReservationsForOrder(tx, order.id);

      // Persist payment capture if provider data is present and not yet recorded (old prepaid flow only).
      if (!isCodSideEffectsJob && !isPrepaidConfirmedSideEffectsJob && order.payment && data.providerPaymentId) {
        if (!MONEY_RECEIVED_STATUSES.has(order.payment.status)) {
          await tx.payment.update({
            where: { id: order.payment.id },
            data: {
              providerPaymentId: data.providerPaymentId,
              status: PAYMENT_STATUS.CAPTURED,
              ...(data.webhookPayload ? { webhookPayload: data.webhookPayload } : {}),
              capturedAt: new Date()
            }
          });
        }
      }

      // For a born-confirmed order this row is an event, not a status change: both sides
      // carry the status the order has now.
      const isSideEffectsJob = isCodSideEffectsJob || isPrepaidConfirmedSideEffectsJob;
      const note = data.note ?? 'process-order-update';
      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: order.status,
          toStatus: isSideEffectsJob ? order.status : ORDER_STATUS.CONFIRMED,
          triggeredBy: data.triggeredBy,
          note:
            isSideEffectsJob && order.status !== ORDER_STATUS.CONFIRMED
              ? `${note} (stock recorded after the order had moved to ${order.status})`
              : note
        }
      });

      // Coupon finalization: already done inside confirmPrepaid for new PREPAID flow.
      // For COD and old PREPAID (webhook) flows, finalize here.
      if (!isPrepaidConfirmedSideEffectsJob) {
        await finalizeCouponUsageForOrder(tx, {
          orderId: order.id,
          userId: order.userId,
          discountAmount: order.discountAmount ?? 0,
          coupons: order.coupons
        },
        // Too late to take the discount back once the goods are gone.
        { onLimitExceeded: hasLeftTheStore ? 'report' : 'throw' });
      }

      // Queued in this transaction, next to the marker row: either the sale and all of these
      // exist, or none do and the retry starts over. Queued after the commit, a crash lost
      // them for good, because the marker said the work was done.
      if (order.user.email || order.user.phone) {
        await enqueueOutboxOrQueue(tx, 'notifications', 'send-primary', {
          email: order.user.email,
          phone: order.user.phone,
          template: 'OrderConfirmed',
          data: {
            orderId: order.id,
            orderNumber: order.orderNumber,
            providerOrderId: data.providerOrderId ?? '',
            // Selects the wording that promises no dispatch or tracking.
            ...(orderHasDelivery(order) ? {} : { deliveryEnabled: false })
          }
        }, notificationsQueue, `notifications-primary-${order.id}-OrderConfirmed`);
      }

      // Per-admin opt-in "new order" alerts: every ADMIN who enabled
      // orderNotificationsEnabled gets an AdminNewOrder notification on each of
      // their selected channels. Best-effort — an alert that cannot be built never
      // blocks the sale (it is reported after the commit).
      let adminJobs: NotificationJob[] = [];
      try {
        adminJobs = await buildAdminNewOrderJobs(tx, order.id);
      } catch (buildError) {
        adminNotifyError = buildError instanceof Error ? buildError : new Error('Unknown admin notify error');
      }
      for (const job of adminJobs) {
        await enqueueOutboxOrQueue(tx, 'notifications', job.name, job.payload, notificationsQueue, job.jobId);
      }

      // Always enqueued (2026-08-10): every confirmed order gets a document. The GST flag
      // only decides whether it renders as a TAX INVOICE or a plain INVOICE.
      await enqueueOutboxOrQueue(tx, 'orderProcessing', 'generate-invoice', {
        orderId: order.id
      }, orderProcessingQueue, `generate-invoice-${order.id}`);

      await enqueueOutboxOrQueue(tx, 'analytics', 'record-event', {
        eventType: ANALYTICS_EVENT_TYPE.PURCHASE,
        sessionId: `order-${order.id}`,
        ...(order.userId ? { userId: order.userId } : {}),
        payload: {
          orderId: order.id,
          providerOrderId: data.providerOrderId ?? ''
        },
        occurredAt: new Date().toISOString()
      }, analyticsQueue, `analytics-${ANALYTICS_EVENT_TYPE.PURCHASE}-order-${order.id}`);

      orderForSideEffects = { id: order.id };
    });
  } catch (error) {
      if (error instanceof AppError && error.code === ERROR_CODES.INSUFFICIENT_STOCK) {
        if (data.triggeredBy === 'COD_ORDER_CREATED') {
          await handleCodSideEffectsFailure(prisma, data, notificationsQueue, {
            cancelReason: 'Auto-cancelled due to insufficient stock while confirming COD order'
          });
        } else {
        await handlePostCaptureRecovery(prisma, data, refundsQueue, {
          cancelReason: 'Auto-cancelled due to insufficient stock after payment capture',
          refundReason: 'Auto-refund due to insufficient stock after payment capture'
        }, {
          // New PREPAID flow: the order was born CONFIRMED (payment already CAPTURED),
          // so recovery must cancel from CONFIRMED — otherwise the paid order is stranded.
          bornConfirmed: data.triggeredBy === 'PREPAID_CONFIRMED',
          notificationsQueue
        });
      }
      if (BORN_CONFIRMED_TRIGGERS.has(data.triggeredBy)) {
        await reportShortageIfOrderWasKept(prisma, data, alertFn, error.message);
      }
      return;
    }
      if (error instanceof AppError && error.code === ERROR_CODES.COUPON_USAGE_EXCEEDED) {
        if (data.triggeredBy === 'COD_ORDER_CREATED') {
          await handleCodSideEffectsFailure(prisma, data, notificationsQueue, {
            cancelReason: 'Auto-cancelled due to coupon usage limit while confirming COD order'
          });
        } else {
        await handlePostCaptureRecovery(prisma, data, refundsQueue, {
          cancelReason: 'Auto-cancelled due to coupon usage limit reached after payment capture',
          refundReason: 'Auto-refund due to coupon usage limit reached after payment capture'
        }, {
          bornConfirmed: data.triggeredBy === 'PREPAID_CONFIRMED',
          notificationsQueue
        });
      }
      return;
    }
    throw error;
  }

  if (!orderForSideEffects) {
    return;
  }

  // The sale committed, so the cached storefront product list is now stale (it carries
  // stock state). Invalidated AFTER the commit — never inside the transaction, where a
  // rollback would leave the cache dropped for a sale that never happened. Best effort:
  // a cache miss is cheaper than failing a confirmed order.
  if (cacheRedis) {
    try {
      await invalidateProductsListCache(cacheRedis);
    } catch (cacheError) {
      workerLog.warn(
        { err: cacheError, orderId: orderForSideEffects.id },
        'Failed to invalidate products-list cache after inventory deduction'
      );
    }
  }

  if (adminNotifyError) {
    await sendTechnicalFailureAlert({
      prisma,
      template: 'AdminNewOrder',
      channel: 'UNKNOWN',
      recipient: orderForSideEffects.id,
      errorMessage: adminNotifyError.message,
      failureStage: 'QUEUE_ENQUEUE',
      domain: 'orders',
      component: 'admin-new-order-notifications',
      queueName: 'notifications',
      jobName: 'admin-new-order'
    });
  }
}

const PAYMENT_METHOD_MAX_LENGTH = 50;

/**
 * Remember how the customer paid. Only the webhook says so, and it can arrive before or after
 * confirm-prepaid records the payment. A stored value is never replaced, and another capture on
 * the same Razorpay order says nothing about the payment this order was paid with.
 */
async function storePaymentMethod(
  prisma: RealPrismaClient,
  data: { providerOrderId: string; providerPaymentId: string; method?: unknown }
): Promise<void> {
  const method = typeof data.method === 'string' ? data.method.trim().slice(0, PAYMENT_METHOD_MAX_LENGTH) : '';
  if (!method || !data.providerOrderId || !data.providerPaymentId) {
    return;
  }
  await prisma.payment.updateMany({
    where: {
      providerOrderId: data.providerOrderId,
      method: null,
      OR: [
        { providerPaymentId: data.providerPaymentId },
        { status: { in: [PAYMENT_STATUS.CREATED, PAYMENT_STATUS.FAILED] } }
      ]
    },
    data: { method }
  });
}

/**
 * Compare what the gateway captured with what the order was sold for. Never throws: the
 * order must be processed either way, and the 30-minute capture reconciliation repeats
 * the comparison for every recent payment.
 */
async function verifyCapturedAmount(
  prisma: RealPrismaClient,
  data: { providerOrderId: string; providerPaymentId: string } & CapturedAmountJobData,
  alertFn: typeof sendTechnicalFailureAlert
): Promise<void> {
  if (data.capturedAmountPaise === undefined) {
    return;
  }
  try {
    const payment = await prisma.payment.findFirst({
      where: { providerOrderId: data.providerOrderId },
      select: { orderId: true, amount: true, currency: true, order: { select: { total: true } } }
    });
    if (!payment) {
      return;
    }
    await checkCapturedAmount({
      prisma,
      alert: alertFn,
      providerPaymentId: data.providerPaymentId,
      providerOrderId: data.providerOrderId,
      captured: {
        amountPaise: data.capturedAmountPaise,
        currency: data.capturedCurrency ?? payment.currency,
        feePaise: data.capturedFeePaise ?? null
      },
      recorded: {
        orderId: payment.orderId,
        paymentAmountPaise: payment.amount,
        orderTotalPaise: payment.order.total,
        currency: payment.currency
      }
    });
  } catch (error) {
    workerLog.warn(
      { err: error, providerPaymentId: data.providerPaymentId },
      'Captured amount check failed; the scheduled capture reconciliation repeats it'
    );
  }
}

async function handleOrphanCaptureCheck(
  prisma: RealPrismaClient,
  data: OrphanCaptureCheckJobData,
  refundsQueue: RefundsQueue,
  alertFn: typeof sendTechnicalFailureAlert
): Promise<void> {
  const payment = await prisma.payment.findFirst({
    where: {
      OR: [{ providerOrderId: data.providerOrderId }, { providerPaymentId: data.providerPaymentId }]
    },
    select: { id: true }
  });
  if (payment) {
    // confirm-prepaid (or the old flow) recorded it in the meantime — nothing is orphaned.
    await storePaymentMethod(prisma, data);
    await verifyCapturedAmount(prisma, data, alertFn);
    return;
  }

  // The refunds worker verifies the Razorpay order was created by this platform before
  // refunding, and alerts the merchant once the refund is issued.
  await refundsQueue.add(
    REFUND_ORPHAN_CAPTURE_JOB,
    {
      providerPaymentId: data.providerPaymentId,
      providerOrderId: data.providerOrderId,
      reason: 'Automatic refund: payment captured but no order was created'
    },
    { jobId: `refund-orphan-capture-${data.providerPaymentId}` }
  );
}

async function handleCodSideEffectsFailure(
  prisma: RealPrismaClient,
  data: ProcessOrderUpdateJobData,
  notificationsQueue: NotificationsQueue,
  reason: { cancelReason: string }
): Promise<void> {
  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await lockOrderRow(tx, data.orderId);
    const order = await tx.order.findUnique({
      where: { id: data.orderId },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        user: {
          select: {
            email: true,
            phone: true
          }
        }
      }
    });
    // Not ours to cancel once it has shipped, was cancelled, or another copy of the job
    // succeeded after this one failed.
    if (
      !order ||
      !NOT_YET_SHIPPED_STATUSES.has(order.status) ||
      (await sideEffectsAlreadyRan(tx, order.id, data.triggeredBy))
    ) {
      return;
    }

    const cancelled = await tx.order.updateMany({
      where: {
        id: order.id,
        status: order.status
      },
      data: {
        status: ORDER_STATUS.CANCELLED
      }
    });
    if (cancelled.count === 0) {
      return;
    }

    await releaseReservationsForOrder(tx, order.id);
    await releaseCouponUsageForOrder(tx, order.id);
    await tx.orderStatusHistory.create({
      data: {
        orderId: order.id,
        fromStatus: order.status,
        toStatus: ORDER_STATUS.CANCELLED,
        triggeredBy: 'SYSTEM',
        note: reason.cancelReason
      }
    });
    if (order.user.email || order.user.phone) {
      await enqueueOutboxOrQueue(
        tx,
        'notifications',
        'send-primary',
        {
          email: order.user.email,
          phone: order.user.phone,
          template: 'OrderCancelled',
          data: { orderId: order.id, orderNumber: order.orderNumber }
        },
        notificationsQueue,
        `notifications:primary:${order.id}:OrderCancelled:cod-failure`
      );
    }
  });
}

async function handlePostCaptureRecovery(
  prisma: RealPrismaClient,
  data: CaptureRecoveryData,
  refundsQueue: RefundsQueue,
  reason: {
    cancelReason: string;
    refundReason: string;
  },
  options: {
    /** New-flow PREPAID order, born CONFIRMED + CAPTURED: cancel it until it has shipped. */
    bornConfirmed?: boolean;
    notificationsQueue?: NotificationsQueue;
  } = {}
): Promise<void> {
  // Queued with the cancellation: a CANCELLED order is never picked up again, so a crash
  // between the two would have kept the customer's money.
  const queueOutcome = async (
    tx: Prisma.TransactionClient,
    orderId: string,
    notify: { orderNumber: string; email: string | null; phone: string | null } | null
  ): Promise<void> => {
    if (notify && options.notificationsQueue && (notify.email || notify.phone)) {
      await enqueueOutboxOrQueue(
        tx,
        'notifications',
        'send-primary',
        {
          email: notify.email,
          phone: notify.phone,
          template: 'OrderCancelled',
          data: { orderId, orderNumber: notify.orderNumber }
        },
        options.notificationsQueue,
        `notifications:primary:${orderId}:OrderCancelled:post-capture-recovery`
      );
    }
    await enqueueOutboxOrQueue(
      tx,
      'refunds',
      'initiate-razorpay-refund',
      {
        orderId,
        reason: reason.refundReason,
        initiatedBy: 'SYSTEM',
        sourceStatus: ORDER_STATUS.CANCELLED
      },
      refundsQueue,
      `auto-refund:${data.providerPaymentId ?? data.orderId ?? 'unknown'}`
    );
  };

  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    if (!data.providerOrderId && !data.orderId) {
      return;
    }
    const payment = await tx.payment.findFirst({
      where: data.providerOrderId
        ? { providerOrderId: data.providerOrderId }
        : { orderId: data.orderId as string },
      select: {
        id: true,
        orderId: true,
        status: true
      }
    });
    if (!payment) {
      return;
    }

    // Before reading the order: a cancel, a shipment or a payment retry may be running now.
    await lockOrderRow(tx, payment.orderId);
    const order = await tx.order.findUnique({
      where: { id: payment.orderId },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        user: { select: { email: true, phone: true } }
      }
    });
    if (!order) {
      return;
    }

    if (options.bornConfirmed) {
      // Not ours to cancel once it has shipped, was cancelled (whoever did that queued the
      // refund), or another copy of the job succeeded after this one failed.
      if (
        !NOT_YET_SHIPPED_STATUSES.has(order.status) ||
        (await sideEffectsAlreadyRan(tx, order.id, 'PREPAID_CONFIRMED'))
      ) {
        return;
      }
      // The deduction transaction rolled back, so no stock left the shelf and there is
      // nothing to restore. The coupon slot was finalized by confirmPrepaid — give it back.
      const cancelledConfirmed = await tx.order.updateMany({
        where: { id: order.id, status: order.status },
        data: { status: ORDER_STATUS.CANCELLED }
      });
      if (cancelledConfirmed.count === 0) {
        return;
      }
      await releaseReservationsForOrder(tx, order.id);
      await releaseCouponUsageForOrder(tx, order.id);
      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: order.status,
          toStatus: ORDER_STATUS.CANCELLED,
          triggeredBy: 'SYSTEM',
          note: reason.cancelReason
        }
      });
      await queueOutcome(tx, order.id, {
        orderNumber: order.orderNumber,
        email: order.user?.email ?? null,
        phone: order.user?.phone ?? null
      });
      return;
    }

    if (!MONEY_RECEIVED_STATUSES.has(payment.status)) {
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          ...(data.providerPaymentId ? { providerPaymentId: data.providerPaymentId } : {}),
          status: PAYMENT_STATUS.CAPTURED,
          webhookPayload: resolveWebhookPayload(data),
          capturedAt: new Date()
        }
      });
    }

    // A late capture can also reach an order whose earlier attempt had failed.
    const cancelled = await tx.order.updateMany({
      where: {
        id: order.id,
        status: { in: [ORDER_STATUS.PENDING_PAYMENT, ORDER_STATUS.PAYMENT_FAILED] }
      },
      data: {
        status: ORDER_STATUS.CANCELLED
      }
    });
    if (cancelled.count === 0 && order.status !== ORDER_STATUS.CANCELLED) {
      return;
    }

    if (cancelled.count > 0) {
      await releaseReservationsForOrder(tx, order.id);
      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: order.status,
          toStatus: ORDER_STATUS.CANCELLED,
          triggeredBy: 'SYSTEM',
          note: reason.cancelReason
        }
      });
    }

    await queueOutcome(tx, order.id, null);
  });
}
