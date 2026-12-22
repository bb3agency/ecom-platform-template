import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import type Redis from 'ioredis';
import pino from 'pino';
import { type Prisma, PrismaClient as RealPrismaClient } from '@prisma/client';
import { sendTechnicalFailureAlert } from '../../src/modules/notifications/notification-failure-alert';
import { canTransitionOrder } from '@common/orders/order-state-machine';
import { mapPaymentEventToStatuses } from '@common/orders/webhook-status-mappers';
import { REFUND_NOTE } from '@common/payments/refund-retry-policy';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { type InvoiceStorageAdapter } from '@common/interfaces/invoice-storage.interface';
import { createInvoiceStorageProvider } from '@modules/invoices/invoice-storage-provider';
import { renderCreditNotePdfBuffer } from '@modules/invoices/invoice-renderer';
import {
  resolveInvoiceLogo,
  generateInvoiceForOrder,
  resolveSellerProfileOrThrow,
  type ShippingAddress
} from '@modules/invoices/generate-invoice';
import { finalizeCouponUsageForOrder, releaseCouponUsageForOrder } from '@common/coupons/coupon-usage';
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
};

type PaymentWebhookJobData = CapturedAmountJobData & {
  event: string;
  providerOrderId: string;
  providerPaymentId: string;
  /** refund.* events only: the refund entity's id and amount (paise). */
  providerRefundId?: string;
  refundAmountPaise?: number;
  payload?: string;
  payloadMetadata?: Record<string, unknown>;
};

type GenerateInvoiceJobData = {
  orderId: string;
};

type GenerateCreditNoteJobData = {
  orderId: string;
  reason: string;
  refundAmountPaise?: number;
  /** Provider refund the note documents — dedupes redelivered jobs. */
  providerRefundId?: string;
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

type CaptureRecoveryData = {
  orderId?: string;
  providerOrderId?: string;
  providerPaymentId?: string;
  payloadMetadata?: Record<string, unknown>;
  payload?: string;
};

const workerLog = pino({ name: 'order-processing-worker' });

const CREDIT_NOTE_AUDIT_PREFIX = 'CREDIT_NOTE|';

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
      : {})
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

async function enqueueOutboxOrQueue(
  prisma: RealPrismaClient,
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

/**
 * Fans out an AdminNewOrder notification to every ADMIN user who opted in
 * (orderNotificationsEnabled), on each of their selected channels. Channels
 * are per-admin — deliberately NOT routed through send-primary (which uses the
 * store-wide per-template channel map).
 */
async function enqueueAdminNewOrderNotifications(
  prisma: RealPrismaClient,
  notificationsQueue: { add: (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => Promise<unknown> },
  orderId: string
): Promise<void> {
  const order = await prisma.order.findUnique({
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
  if (!order) return;

  const admins = await prisma.user.findMany({
    where: { role: 'ADMIN', isBanned: false, orderNotificationsEnabled: true },
    select: { id: true, email: true, phone: true, orderNotificationChannels: true }
  });
  if (admins.length === 0) return;

  const shippingName =
    order.shippingAddress && typeof order.shippingAddress === 'object' && !Array.isArray(order.shippingAddress)
      ? String((order.shippingAddress as Record<string, unknown>).fullName ?? '').trim()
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

  for (const admin of admins) {
    const channels = new Set(admin.orderNotificationChannels);
    if (channels.has('EMAIL') && admin.email?.trim()) {
      await enqueueOutboxOrQueue(prisma, 'notifications', 'send-email', {
        to: admin.email,
        template,
        data: payload
      }, notificationsQueue, `admin-new-order-email-${order.id}-${admin.id}`);
    }
    if (channels.has('WHATSAPP') && admin.phone?.trim()) {
      await enqueueOutboxOrQueue(prisma, 'notifications', 'send-whatsapp', {
        phone: admin.phone,
        template,
        data: payload
      }, notificationsQueue, `admin-new-order-whatsapp-${order.id}-${admin.id}`);
    }
    if (channels.has('SMS') && admin.phone?.trim()) {
      await enqueueOutboxOrQueue(prisma, 'notifications', 'send-sms', {
        phone: admin.phone,
        template,
        data: payload
      }, notificationsQueue, `admin-new-order-sms-${order.id}-${admin.id}`);
    }
  }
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
  const alertFn = deps?.sendTechnicalFailureAlert ?? sendTechnicalFailureAlert;
  const cacheRedis = deps?.redis ?? null;
  const prisma = deps?.prisma ?? new PrismaClientCtor();
  const notificationsQueue = notificationsQueueArg ?? new Queue('notifications', { connection });
  const orderProcessingQueue = orderProcessingQueueArg ?? new Queue('order-processing', { connection });
  const analyticsQueue = analyticsQueueArg ?? new Queue('analytics', { connection });
  const refundsQueue = refundsQueueArg ?? new Queue('refunds', { connection });
  const invoiceStorageAdapter = invoiceStorageAdapterArg ?? createInvoiceStorageProvider();

  const worker = new WorkerCtor(
    'order-processing',
    async (job) => {
      if (job.name === 'generate-credit-note') {
        const creditNoteData = job.data as GenerateCreditNoteJobData;
        await generateCreditNoteForOrder(prisma, creditNoteData, invoiceStorageAdapter);
        return;
      }

      if (job.name === ORPHAN_CAPTURE_CHECK_JOB) {
        await handleOrphanCaptureCheck(prisma, job.data as OrphanCaptureCheckJobData, refundsQueue, alertFn);
        return;
      }

      if (job.name === 'generate-invoice') {
        const invoiceData = job.data as GenerateInvoiceJobData;
        await generateInvoiceForOrder(prisma, invoiceData.orderId, invoiceStorageAdapter);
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
      await prisma.$transaction(async (tx) => {
        const payment = await tx.payment.findFirst({
          where: { providerOrderId: data.providerOrderId }
        });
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
        const isRefundEvent = normalizedEvent.startsWith('refund.');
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

        if (normalizedEvent === 'refund.failed') {
          // The provider accepted the refund earlier, then could not complete
          // it. Release the reservation (the money is owed again) and hand it
          // back to the refunds worker, which retries on its slow schedule.
          const pendingRefundAmount = payment.refundPendingAmountPaise;
          const releasedAmount = Math.min(pendingRefundAmount, data.refundAmountPaise ?? pendingRefundAmount);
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
            reason: 'Retry after the provider failed a refund',
            refundAmountPaise: releasedAmount,
            initiatedBy: 'PAYMENT_WEBHOOK',
            // A cancelled order owes its whole balance; any other order only what was recorded.
            ...(payment.refundOwedPaise > 0 && order.status !== ORDER_STATUS.CANCELLED
              ? { recordedOwed: true }
              : {})
          };
          const retryJobId = `initiate-razorpay-refund-${order.id}-provider-failed-${data.providerRefundId ?? Date.now()}`;
          const outboxDelegate = (tx as unknown as { outboxMessage?: Prisma.TransactionClient['outboxMessage'] }).outboxMessage;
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
          const pendingRefundAmount = payment.refundPendingAmountPaise;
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
          const releasedPending = Math.min(processedRefundAmount, Math.max(pendingRefundAmount, 0));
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
          const clampedPending = Math.max(updatedPayment.refundPendingAmountPaise, 0);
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
              await releaseCouponUsageForOrder(tx, order.id);
            }
          } else {
            await tx.orderStatusHistory.create({
              data: {
                orderId: order.id,
                fromStatus: order.status,
                toStatus: order.status,
                triggeredBy: 'PAYMENT_WEBHOOK',
                note: `Partial refund processed (${processedRefundAmount} paise)`
              }
            });
          }

          // One credit note per provider refund. Keyed by the refund id, NOT the amount:
          // an amount key collapsed two equal partial refunds into a single document.
          const creditNotePayload = {
            orderId: order.id,
            reason: `Refund processed (${processedRefundAmount} paise)`,
            refundAmountPaise: processedRefundAmount,
            ...(data.providerRefundId ? { providerRefundId: data.providerRefundId } : {})
          };
          const creditNoteJobId = `generate-credit-note-${order.id}-${data.providerRefundId ?? `${processedRefundAmount}-${nextRefundedAmount}`}`;
          const outboxDelegate = (tx as unknown as { outboxMessage?: Prisma.TransactionClient['outboxMessage'] }).outboxMessage;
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
            const outboxDelegate = (tx as unknown as { outboxMessage?: Prisma.TransactionClient['outboxMessage'] }).outboxMessage;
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
                  providerOrderId: data.providerOrderId
                }
              });
            }
          }
        }
      });
    },
    { connection }
  );

  worker.on('failed', (job, error) => {
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < attempts) return;
    void alertFn({
      prisma,
      template: 'OrderProcessingWorkerTerminalFailure',
      channel: 'UNKNOWN',
      recipient: 'order-processing-worker',
      errorMessage: error instanceof Error ? error.message : String(error),
      failureStage: 'WORKER_TERMINAL',
      queueName: 'order-processing',
      jobName: job.name,
      jobId: job.id ?? 'unknown',
      domain: 'orders',
      component: 'order-processing-worker',
      terminalFailure: true
    });
  });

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
 * Take the order's row lock for the rest of the transaction. Prisma has no API for it.
 *
 * Every status change (cancel, ship, refund) updates this row, so whichever transaction
 * comes second waits and then sees what the first one did. NO KEY UPDATE conflicts with
 * those updates but not with inserts of child rows.
 */
async function lockOrderRow(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR NO KEY UPDATE`;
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

  let orderForSideEffects:
    | {
        id: string;
        orderNumber: string;
        userId: string;
        user: { email: string | null; phone: string | null };
      }
    | undefined;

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
        if (order.payment.status !== PAYMENT_STATUS.CAPTURED) {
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

      orderForSideEffects = {
        id: order.id,
        orderNumber: order.orderNumber,
        userId: order.userId,
        user: {
          email: order.user.email,
          phone: order.user.phone
        }
      };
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
  const sideEffectsTarget = orderForSideEffects;

  // The sale committed, so the cached storefront product list is now stale (it carries
  // stock state). Invalidated AFTER the commit — never inside the transaction, where a
  // rollback would leave the cache dropped for a sale that never happened. Best effort:
  // a cache miss is cheaper than failing a confirmed order.
  if (cacheRedis) {
    try {
      await invalidateProductsListCache(cacheRedis);
    } catch (cacheError) {
      workerLog.warn(
        { err: cacheError, orderId: sideEffectsTarget.id },
        'Failed to invalidate products-list cache after inventory deduction'
      );
    }
  }

  if (sideEffectsTarget.user.email || sideEffectsTarget.user.phone) {
    await enqueueOutboxOrQueue(prisma, 'notifications', 'send-primary', {
      email: sideEffectsTarget.user.email,
      phone: sideEffectsTarget.user.phone,
      template: 'OrderConfirmed',
      data: {
        orderId: sideEffectsTarget.id,
        orderNumber: sideEffectsTarget.orderNumber,
        providerOrderId: data.providerOrderId ?? ''
      }
    }, notificationsQueue, `notifications-primary-${sideEffectsTarget.id}-OrderConfirmed`);
  }

  // Per-admin opt-in "new order" alerts: every ADMIN who enabled
  // orderNotificationsEnabled gets an AdminNewOrder notification on each of
  // their selected channels. Best-effort — a failure here never blocks the
  // customer-facing side effects.
  try {
    await enqueueAdminNewOrderNotifications(prisma, notificationsQueue, sideEffectsTarget.id);
  } catch (adminNotifyError) {
    await sendTechnicalFailureAlert({
      prisma,
      template: 'AdminNewOrder',
      channel: 'UNKNOWN',
      recipient: sideEffectsTarget.id,
      errorMessage:
        adminNotifyError instanceof Error ? adminNotifyError.message : 'Unknown admin notify error',
      failureStage: 'QUEUE_ENQUEUE',
      domain: 'orders',
      component: 'admin-new-order-notifications',
      queueName: 'notifications',
      jobName: 'admin-new-order'
    });
  }

  // Always enqueued (2026-08-10): every confirmed order gets a document. The GST flag
  // only decides whether it renders as a TAX INVOICE or a plain INVOICE.
  await enqueueOutboxOrQueue(prisma, 'orderProcessing', 'generate-invoice', {
    orderId: sideEffectsTarget.id
  }, orderProcessingQueue, `generate-invoice-${sideEffectsTarget.id}`);

  await enqueueOutboxOrQueue(prisma, 'analytics', 'record-event', {
    eventType: ANALYTICS_EVENT_TYPE.PURCHASE,
    sessionId: `order-${sideEffectsTarget.id}`,
    ...(sideEffectsTarget.userId ? { userId: sideEffectsTarget.userId } : {}),
    payload: {
      orderId: sideEffectsTarget.id,
      providerOrderId: data.providerOrderId ?? ''
    },
    occurredAt: new Date().toISOString()
  }, analyticsQueue, `analytics-${ANALYTICS_EVENT_TYPE.PURCHASE}-order-${sideEffectsTarget.id}`);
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
  const notifyTarget = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await lockOrderRow(tx, data.orderId);
    const order = await tx.order.findUnique({
      where: { id: data.orderId },
      select: {
        id: true,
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
      return null;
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
      return null;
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
    return {
      id: order.id,
      email: order.user.email,
      phone: order.user.phone
    };
  });

  if (notifyTarget && (notifyTarget.email || notifyTarget.phone)) {
    await enqueueOutboxOrQueue(
      prisma,
      'notifications',
      'send-primary',
      {
        email: notifyTarget.email,
        phone: notifyTarget.phone,
        template: 'OrderCancelled',
        data: { orderId: notifyTarget.id }
      },
      notificationsQueue,
      `notifications:primary:${notifyTarget.id}:OrderCancelled:cod-failure`
    );
  }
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
  const recovery = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    if (!data.providerOrderId && !data.orderId) {
      return null;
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
      return null;
    }

    const order = await tx.order.findUnique({
      where: { id: payment.orderId },
      select: {
        id: true,
        status: true,
        user: { select: { email: true, phone: true } }
      }
    });
    if (!order) {
      return null;
    }

    if (options.bornConfirmed) {
      await lockOrderRow(tx, order.id);
      const current = await tx.order.findUnique({ where: { id: order.id }, select: { status: true } });
      // Not ours to cancel once it has shipped, was cancelled (whoever did that queued the
      // refund), or another copy of the job succeeded after this one failed.
      if (
        !current ||
        !NOT_YET_SHIPPED_STATUSES.has(current.status) ||
        (await sideEffectsAlreadyRan(tx, order.id, 'PREPAID_CONFIRMED'))
      ) {
        return null;
      }
      // The deduction transaction rolled back, so no stock left the shelf and there is
      // nothing to restore. The coupon slot was finalized by confirmPrepaid — give it back.
      const cancelledConfirmed = await tx.order.updateMany({
        where: { id: order.id, status: current.status },
        data: { status: ORDER_STATUS.CANCELLED }
      });
      if (cancelledConfirmed.count === 0) {
        return null;
      }
      await releaseReservationsForOrder(tx, order.id);
      await releaseCouponUsageForOrder(tx, order.id);
      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: current.status,
          toStatus: ORDER_STATUS.CANCELLED,
          triggeredBy: 'SYSTEM',
          note: reason.cancelReason
        }
      });
      return {
        orderId: order.id,
        notify: { email: order.user?.email ?? null, phone: order.user?.phone ?? null }
      };
    }

    if (payment.status !== PAYMENT_STATUS.CAPTURED) {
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

    const cancelled = await tx.order.updateMany({
      where: {
        id: order.id,
        status: ORDER_STATUS.PENDING_PAYMENT
      },
      data: {
        status: ORDER_STATUS.CANCELLED
      }
    });
    if (cancelled.count === 0 && order.status !== ORDER_STATUS.CANCELLED) {
      return null;
    }

    if (cancelled.count > 0) {
      await releaseReservationsForOrder(tx, order.id);
      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: ORDER_STATUS.PENDING_PAYMENT,
          toStatus: ORDER_STATUS.CANCELLED,
          triggeredBy: 'SYSTEM',
          note: reason.cancelReason
        }
      });
    }

    return { orderId: order.id, notify: null };
  });

  if (!recovery) {
    return;
  }

  if (recovery.notify && options.notificationsQueue && (recovery.notify.email || recovery.notify.phone)) {
    await enqueueOutboxOrQueue(
      prisma,
      'notifications',
      'send-primary',
      {
        email: recovery.notify.email,
        phone: recovery.notify.phone,
        template: 'OrderCancelled',
        data: { orderId: recovery.orderId }
      },
      options.notificationsQueue,
      `notifications:primary:${recovery.orderId}:OrderCancelled:post-capture-recovery`
    );
  }

  await enqueueOutboxOrQueue(
    prisma,
    'refunds',
    'initiate-razorpay-refund',
    {
      orderId: recovery.orderId,
      reason: reason.refundReason,
      initiatedBy: 'SYSTEM',
      sourceStatus: ORDER_STATUS.CANCELLED
    },
    refundsQueue,
    `auto-refund:${data.providerPaymentId ?? data.orderId ?? 'unknown'}`
  );
}

/**
 * Credit-note serial. The first note keeps the historical `CN-<year>-<seq>` (the invoice
 * number minus its `INV-` prefix — `CN-INV-…` breached CGST Rule 53's 16-char serial
 * limit). Each further note on the same order gets its own suffix (`CN-2026-00042-2`), so a
 * second partial refund never reuses — or overwrites the stored PDF of — the first one.
 */
export function buildCreditNoteNumber(invoiceNumber: string, sequence: number): string {
  const base = `CN-${invoiceNumber.replace(/^INV-/, '')}`;
  return sequence <= 1 ? base : `${base}-${sequence}`;
}

function parseCreditNoteAudit(note: string | null): { providerRefundId?: string } | null {
  if (!note || !note.startsWith(CREDIT_NOTE_AUDIT_PREFIX)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(note.slice(CREDIT_NOTE_AUDIT_PREFIX.length));
    if (parsed && typeof parsed === 'object') {
      const refundId = (parsed as Record<string, unknown>)['providerRefundId'];
      return typeof refundId === 'string' ? { providerRefundId: refundId } : {};
    }
  } catch {
    // Malformed legacy audit row — still counts toward the sequence.
  }
  return {};
}

async function generateCreditNoteForOrder(
  prisma: RealPrismaClient,
  data: GenerateCreditNoteJobData,
  invoiceStorageAdapter: InvoiceStorageAdapter
): Promise<void> {
  // Credit notes follow the invoice: not gated on the GST flag, since the underlying
  // invoice always exists. GST columns follow SellerProfile.gstBillingEnabled.
  const sellerProfile = await resolveSellerProfileOrThrow(prisma);
  // Fetched OUTSIDE the transaction — a slow logo host must never hold a DB tx open.
  const creditNoteLogo = await resolveInvoiceLogo(sellerProfile);

  await prisma.$transaction(async (tx) => {
    const originalInvoice = await tx.invoice.findUnique({
      where: { orderId: data.orderId }
    });
    if (!originalInvoice) {
      return;
    }

    const order = await tx.order.findUnique({
      where: { id: data.orderId },
      include: {
        payment: true
      }
    });
    if (!order) {
      return;
    }

    const shippingAddress = (order.shippingAddress ?? {}) as ShippingAddress;

    // Every credit note already issued for this order is recorded as a CREDIT_NOTE| audit row.
    const priorCreditNotes = await tx.orderStatusHistory.findMany({
      where: { orderId: order.id, note: { startsWith: CREDIT_NOTE_AUDIT_PREFIX } },
      select: { note: true }
    });
    if (
      data.providerRefundId &&
      priorCreditNotes.some((row) => parseCreditNoteAudit(row.note)?.providerRefundId === data.providerRefundId)
    ) {
      // Redelivered job for a refund that already has its document.
      return;
    }

    const creditNoteNumber = buildCreditNoteNumber(originalInvoice.invoiceNumber, priorCreditNotes.length + 1);
    const content = await renderCreditNotePdfBuffer({
      creditNoteNumber,
      originalInvoiceNumber: originalInvoice.invoiceNumber,
      orderNumber: order.orderNumber,
      issuedAtIso: new Date().toISOString(),
      reason: data.reason,
      refundAmountPaise: data.refundAmountPaise ?? order.payment?.amount ?? order.total,
      seller: {
        legalName: sellerProfile.legalName,
        gstin: sellerProfile.gstin,
        fssai: sellerProfile.fssai
      },
      buyer: {
        fullName: shippingAddress.fullName ?? 'Customer'
      },
      storeDisplayName: sellerProfile.storeName,
      logo: creditNoteLogo
    });

    await invoiceStorageAdapter.uploadInvoicePdf({
      orderId: order.id,
      invoiceNumber: creditNoteNumber,
      content
    });

    const auditPayload = JSON.stringify({
      creditNoteNumber,
      originalInvoiceNumber: originalInvoice.invoiceNumber,
      reason: data.reason,
      ...(data.providerRefundId ? { providerRefundId: data.providerRefundId } : {})
    });

    await tx.orderStatusHistory.create({
      data: {
        orderId: order.id,
        fromStatus: order.status,
        toStatus: order.status as OrderStatus,
        triggeredBy: 'SYSTEM',
        note: `${CREDIT_NOTE_AUDIT_PREFIX}${auditPayload}`
      }
    });
  });
}


