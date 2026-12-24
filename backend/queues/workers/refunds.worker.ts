import { createHash } from 'crypto';
import { DelayedError, Worker, type ConnectionOptions, type Job } from 'bullmq';
import { OrderStatus, PaymentStatus, PrismaClient as RealPrismaClient } from '@prisma/client';
import { createPaymentProvider } from '@modules/payments/payment-provider';
import type { InitiateRefundResult } from '../../src/common/interfaces/payment-provider.interface';
import { sendTechnicalFailureAlert } from '../../src/modules/notifications/notification-failure-alert';
import {
  PaymentProviderError,
  describePaymentProviderFailure,
  isPaymentProviderRejection
} from '../../src/common/errors/payment-provider-error';
import {
  REFUND_AUTO_RETRY_DELAYS_MS,
  REFUND_AUTO_RETRY_WINDOW_LABEL,
  REFUND_NOTE,
  nextRefundRetryDelayMs
} from '../../src/common/payments/refund-retry-policy';
import {
  findRefundReservation,
  holdRefundReservation,
  recordProviderRefund,
  releaseRefundReservation
} from '../../src/common/payments/refund-reservation';
import { MAX_STALLED_COUNT } from '../queue-registry';

type InitiateRazorpayRefundJobData = {
  orderId: string;
  reason: string;
  refundAmountPaise?: number;
  initiatedBy?: 'ADMIN' | 'CUSTOMER' | 'SYSTEM' | 'SHIPPING_WEBHOOK' | 'PAYMENT_WEBHOOK';
  /** Kept for job-id uniqueness by callers; history rows always use the order's CURRENT status. */
  sourceStatus?: string;
  /** Slow auto-retry round (0 = first run). See refund-retry-policy.ts. */
  autoRetryRound?: number;
  /**
   * Pays a debt recorded in Payment.refundOwedPaise (return / admin refund on an order that
   * was not cancelled). The gate then never reserves more than is still owed: part of the
   * balance is NOT owed, so the balance alone cannot stop a late retry paying twice.
   * A job for such an order WITHOUT this flag was queued before debts were recorded; the
   * gate decides from the payment row what it may still pay.
   */
  recordedOwed?: boolean;
  /** Since when the database or Redis has kept this job from being processed (ms). */
  internalErrorSince?: number;
};

type RefundsWorkerDeps = {
  PrismaClient?: typeof RealPrismaClient;
  /** Shared process-wide client (workers/index.ts) — avoids one connection pool per worker. */
  prisma?: RealPrismaClient;
  Worker?: typeof Worker;
  createPaymentProvider?: typeof createPaymentProvider;
  sendTechnicalFailureAlert?: typeof sendTechnicalFailureAlert;
  now?: () => number;
};

type RefundOrphanCaptureJobData = {
  providerPaymentId: string;
  providerOrderId: string;
  reason: string;
  /** Slow auto-retry round (0 = first run), as for an order refund. */
  autoRetryRound?: number;
};

/** A refund whose amount this job has reserved. */
type HeldRefund = { orderId: string; paymentId: string; providerPaymentId: string; refundAmountPaise: number };

const DEFAULT_FAST_ATTEMPTS = 3;

/**
 * How long after a reservation another run of the same job may act on it. A job can be handed
 * over while its first run is still alive, and the provider cannot find a refund that is only
 * on its way. One refund call plus one lookup take at most 20 seconds.
 */
const INTERRUPTED_CALL_MS = 60_000;
const INTERNAL_ERROR_RETRY_MS = 5 * 60_000;
const AUTO_RETRY_WINDOW_MS = REFUND_AUTO_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);
/** Mirrors REFUND_ORPHAN_CAPTURE_JOB in order-processing.worker.ts. */
const REFUND_ORPHAN_CAPTURE_JOB = 'refund-orphan-capture';

/**
 * Thrown when the conditional reservation lost the race to a concurrent writer.
 * It is NOT a provider rejection: the job is retried by BullMQ, and the retry
 * re-reads the balance before deciding whether anything is still owed.
 */
export class RefundReservationConflictError extends Error {
  constructor(paymentId: string) {
    super(`Refund reservation for payment ${paymentId} lost a concurrent update; retrying.`);
    this.name = 'RefundReservationConflictError';
  }
}

function isRetryAttempt(job: Pick<Job, 'attemptsMade' | 'attemptsStarted'>, round: number): boolean {
  // attemptsStarted also counts a run that was cut off; attemptsMade does not.
  return (job.attemptsMade ?? 0) > 0 || (job.attemptsStarted ?? 0) > 1 || round > 0;
}

function hasFastAttemptsLeft(job: Pick<Job, 'attemptsMade' | 'opts'>): boolean {
  return (job.attemptsMade ?? 0) + 1 < (job.opts?.attempts ?? DEFAULT_FAST_ATTEMPTS);
}

/**
 * Stable identifier for ONE refund job, shared by every retry (fast and slow) of
 * that job. Sent to Razorpay as the refund `receipt` (max 40 chars; also mirrored
 * into notes.refundAttemptId) so an attempt whose outcome is unknown can be found
 * again with findRefundByReceipt instead of being paid out twice. Every refund job
 * carries an explicit jobId (cancel, admin "Retry refund", refund.failed re-queue,
 * refund-orphan-capture), so a NEW job is a new receipt while its retries share one.
 * `fallbackSubject` (order id / provider payment id) is used only if a job has no id.
 */
export function buildRefundReceipt(job: Pick<Job, 'id'>, fallbackSubject: string): string {
  const identity = job.id ?? `subject:${fallbackSubject}`;
  return `rf_${createHash('sha256').update(identity).digest('hex').slice(0, 32)}`;
}

export function createRefundsWorker(
  connection: ConnectionOptions,
  deps?: RefundsWorkerDeps
): Worker {
  const PrismaClientCtor = deps?.PrismaClient ?? RealPrismaClient;
  const WorkerCtor = deps?.Worker ?? Worker;
  const resolvePaymentProvider = deps?.createPaymentProvider ?? createPaymentProvider;
  const alertFn = deps?.sendTechnicalFailureAlert ?? sendTechnicalFailureAlert;
  const now = deps?.now ?? Date.now;
  const prisma = deps?.prisma ?? new PrismaClientCtor();
  const paymentProvider = resolvePaymentProvider();

  async function writeRefundNote(orderId: string, actor: string, note: string): Promise<void> {
    // A refund event is not a status change: from == to == the order's status
    // NOW (a courier-cancelled order reads "Cancelled", never its old "Shipped").
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
    if (!order) return;
    await prisma.orderStatusHistory.create({
      data: { orderId, fromStatus: order.status, toStatus: order.status, triggeredBy: actor, note }
    });
  }

  /** Once per provider refund, also when an interrupted run had already written it. */
  async function writeSentNote(
    orderId: string,
    actor: string,
    amountPaise: number,
    providerRefundId: string
  ): Promise<void> {
    const note = `${REFUND_NOTE.sent} (${amountPaise} paise) — ref ${providerRefundId}`;
    const known = await prisma.orderStatusHistory.findFirst({ where: { orderId, note }, select: { id: true } });
    if (!known) {
      await writeRefundNote(orderId, actor, note);
    }
  }

  function alert(job: Job, data: InitiateRazorpayRefundJobData, message: string, terminal: boolean): void {
    void alertFn({
      prisma,
      template: 'RefundsWorkerTerminalFailure',
      channel: 'UNKNOWN',
      recipient: data.orderId,
      errorMessage: message,
      failureStage: 'WORKER_TERMINAL',
      queueName: 'refunds',
      jobName: job.name,
      jobId: job.id ?? 'unknown',
      domain: 'payments',
      component: 'refunds-worker',
      terminalFailure: terminal
    });
  }

  /** Full refund of a capture that never became a store order (no Payment row exists). */
  async function refundOrphanCapture(job: Job): Promise<void> {
    const data = job.data as RefundOrphanCaptureJobData;
    // Re-check: a late confirm-prepaid may have materialised the order after all.
    const recorded = await prisma.payment.findFirst({
      where: {
        OR: [{ providerOrderId: data.providerOrderId }, { providerPaymentId: data.providerPaymentId }]
      },
      select: { id: true }
    });
    if (recorded) {
      return;
    }
    // Provenance: only ever refund a capture on a Razorpay order this platform created
    // (prepare-checkout stamps notes.userId, initiate-payment notes.orderId). Payments
    // from links, POS or other tools on the same merchant account are left alone.
    const orderNotes = paymentProvider.fetchOrderNotes
      ? await paymentProvider.fetchOrderNotes(data.providerOrderId)
      : null;
    if (!orderNotes || (!orderNotes['userId'] && !orderNotes['orderId'])) {
      return;
    }
    // Same dedupe as the order refund path: a retry after an ambiguous attempt asks the
    // provider by receipt first (a failed lookup throws → BullMQ retries; never send blind).
    const receipt = buildRefundReceipt(job, data.providerPaymentId);
    if (isRetryAttempt(job, data.autoRetryRound ?? 0) && paymentProvider.findRefundByReceipt) {
      const existing = await paymentProvider.findRefundByReceipt({
        providerPaymentId: data.providerPaymentId,
        receipt
      });
      if (existing) {
        return;
      }
    }
    // Amount omitted → the provider refunds the full captured amount.
    const result = await paymentProvider.initiateRefund({
      providerPaymentId: data.providerPaymentId,
      receipt,
      notes: {
        providerOrderId: data.providerOrderId,
        reason: data.reason
      }
    });
    void alertFn({
      prisma,
      template: 'OrphanPaymentCapture',
      channel: 'UNKNOWN',
      recipient: data.providerPaymentId,
      errorMessage: `Razorpay payment ${data.providerPaymentId} (order ${data.providerOrderId}) was captured but the checkout never created a store order. It has been refunded in full automatically (refund ${result.providerRefundId}).`,
      failureStage: 'WORKER_TERMINAL',
      queueName: 'refunds',
      jobName: job.name,
      jobId: job.id ?? 'unknown',
      domain: 'payments',
      component: 'refunds-worker',
      terminalFailure: false
    });
  }

  /**
   * Same retry rules as an order refund: fast attempts for an unknown outcome, then the slow
   * schedule. No order exists to write a note on, so the alerts and the open reconciliation
   * issue are what tell the merchant.
   */
  async function retryOrphanRefundLater(job: Job, token: string | undefined, err: unknown): Promise<void> {
    const data = job.data as RefundOrphanCaptureJobData;
    if (!isPaymentProviderRejection(err) && hasFastAttemptsLeft(job)) {
      throw err;
    }
    const round = data.autoRetryRound ?? 0;
    const delay = nextRefundRetryDelayMs(round);
    const reason = describePaymentProviderFailure(err);
    const subject = { orderId: data.providerPaymentId, reason: data.reason };
    if (delay === null) {
      alert(
        job,
        subject,
        `The refund of Razorpay payment ${data.providerPaymentId} (order ${data.providerOrderId}) is still owed after ${REFUND_AUTO_RETRY_WINDOW_LABEL} of automatic retries. The checkout never created a store order for it. Last error: ${reason}. Open the payment in the Razorpay Dashboard and refund it there if it has not been refunded yet.`,
        true
      );
      return;
    }
    if (round === 0) {
      alert(
        job,
        subject,
        `The refund of Razorpay payment ${data.providerPaymentId} (order ${data.providerOrderId}) failed: ${reason}. The checkout never created a store order for it. It will be retried automatically for up to ${REFUND_AUTO_RETRY_WINDOW_LABEL}. If the Razorpay balance is too low, new payments or adding funds in the Razorpay dashboard will let it go through.`,
        false
      );
    }
    await job.updateData({ ...data, autoRetryRound: round + 1 });
    await job.moveToDelayed(now() + delay, token);
    throw new DelayedError();
  }

  async function refundOrder(job: Job, token: string | undefined): Promise<void> {
    let data = job.data as InitiateRazorpayRefundJobData;
    const actor = data.initiatedBy ?? 'SYSTEM';
    const round = data.autoRetryRound ?? 0;

    const receipt = buildRefundReceipt(job, data.orderId);
    const lookupRefund = paymentProvider.findRefundByReceipt?.bind(paymentProvider);
    const findExisting = lookupRefund
      ? (providerPaymentId: string) => lookupRefund({ providerPaymentId, receipt })
      : null;

    /** @returns false when the provider has already failed that refund: the money is owed again. */
    const markSent = async (held: HeldRefund, providerRefundId: string): Promise<boolean> => {
      const { orderId, paymentId } = held;
      const booked = await prisma.outboxMessage.findFirst({
        where: { jobId: `generate-credit-note-${orderId}-${providerRefundId}` },
        select: { id: true }
      });
      // Core 0.10.0 booked a refund without closing its record. What this job holds is then the money
      // of another refund. When the webhook was merely faster, the record is closed: nothing to give back.
      if (booked && (await releaseRefundReservation(prisma, { ...held, receipt, amountPaise: held.refundAmountPaise }))) {
        return true;
      }
      if (!(await recordProviderRefund(prisma, { orderId, paymentId, receipt, providerRefundId }))) {
        return false;
      }
      await writeSentNote(orderId, actor, held.refundAmountPaise, providerRefundId);
      return true;
    };

    const handleFailedCall = async (gate: HeldRefund, err: unknown, failed: 'send' | 'lookup'): Promise<void> => {
      // be-rel-03: a timeout / network error / 5xx is an UNKNOWN outcome — the
      // provider may have accepted the refund. Ask: if it exists, this attempt actually
      // succeeded. A failed lookup says nothing about the refund either, whatever its status code.
      const isRefused = failed === 'send' && (isPaymentProviderRejection(err) || !findExisting);
      if (!isRefused && findExisting) {
        const existing = await findExisting(gate.providerPaymentId).catch(() => null);
        if (existing && (await markSent(gate, existing.providerRefundId))) {
          return;
        }
      }

      // Refused: release the reservation. The money is still owed, so the balance must
      // be refundable again for the next (automatic or admin) attempt.
      // Not known: keep it. Even "no such refund" is no proof this soon after the call, and any
      // other refund job would send the same money under a new receipt. The next run of this
      // job asks again (Phase 0).
      const isStillOurs = isRefused
        ? await releaseRefundReservation(prisma, { ...gate, receipt, amountPaise: gate.refundAmountPaise })
        : (await findRefundReservation(prisma, gate.orderId, receipt))?.state === 'HELD';
      if (!isStillOurs) {
        // The provider's webhook was faster: the refund settled, or its failure was handed
        // to a new job. Either way this one is done.
        return;
      }

      // Transient failure (timeout / 5xx / breaker open) with fast attempts
      // left → let BullMQ retry in seconds. A provider REFUSAL (4xx, e.g. low
      // balance) skips straight to the slow schedule: seconds won't fix it.
      if (!isPaymentProviderRejection(err) && hasFastAttemptsLeft(job)) {
        throw err;
      }

      const reason = describePaymentProviderFailure(err);
      const delay = nextRefundRetryDelayMs(round);

      if (delay === null && !isRefused) {
        // Paying again could be a second payout and releasing would offer exactly that. The amount
        // stays reserved, so a person has to look (refund-pending-check.ts reminds them).
        await writeRefundNote(
          gate.orderId,
          actor,
          `${REFUND_NOTE.stillOwed} (${gate.refundAmountPaise} paise) — automatic retries stopped after ${REFUND_AUTO_RETRY_WINDOW_LABEL}. Razorpay has not said whether it has this refund, so the amount stays reserved. Last error: ${reason}. Check the payment in the Razorpay Dashboard.`
        );
        alert(
          job,
          data,
          `Refund for order ${gate.orderId}: Razorpay has not said whether it has this refund, and automatic retries stopped after ${REFUND_AUTO_RETRY_WINDOW_LABEL}. Last error: ${reason}. The ${gate.refundAmountPaise} paise stay reserved so that they cannot be sent twice. Open payment ${gate.providerPaymentId} in the Razorpay Dashboard. If a refund is there and processed, resend its refund.processed webhook. If there is none, refund the customer there; the webhook then clears the reserved amount.`,
          true
        );
        return;
      }

      if (delay === null) {
        await writeRefundNote(
          gate.orderId,
          actor,
          `${REFUND_NOTE.stillOwed} (${gate.refundAmountPaise} paise) — automatic retries stopped after ${REFUND_AUTO_RETRY_WINDOW_LABEL}. Last error: ${reason}. Retry from the order page.`
        );
        alert(
          job,
          data,
          `Refund for order ${gate.orderId} is still owed after ${REFUND_AUTO_RETRY_WINDOW_LABEL} of automatic retries. Last error: ${reason}. Check the Razorpay balance, then use "Retry refund" on the order page.`,
          true
        );
        return;
      }

      if (round === 0) {
        // One note + one alert when the refund first fails; the retries after
        // it are silent until it succeeds or the window runs out.
        await writeRefundNote(
          gate.orderId,
          actor,
          `${REFUND_NOTE.failedRetrying} (${gate.refundAmountPaise} paise): ${reason}. Retrying automatically for up to ${REFUND_AUTO_RETRY_WINDOW_LABEL}.`
        );
        alert(
          job,
          data,
          `Refund for order ${gate.orderId} failed: ${reason}. It will be retried automatically for up to ${REFUND_AUTO_RETRY_WINDOW_LABEL}. ${
            isRefused
              ? 'If the Razorpay balance is too low, new payments or adding funds in the Razorpay dashboard will let it go through.'
              : 'Razorpay has not said whether it has the refund, so the amount stays reserved and "Retry refund" is not offered until that is known.'
          }`,
          false
        );
      }

      await job.updateData({ ...data, autoRetryRound: round + 1, internalErrorSince: undefined });
      await job.moveToDelayed(now() + delay, token);
      throw new DelayedError();
    };

    // --- Phase 0: what an earlier run of this same job left behind ---
    const earlier = await findRefundReservation(prisma, data.orderId, receipt);
    if (earlier?.state === 'CLOSED') {
      return;
    }
    if (earlier?.state === 'HELD') {
      // It reserved the amount and then stopped, before or after the provider got the refund.
      const heldForMs = now() - earlier.changedAt.getTime();
      if (heldForMs < INTERRUPTED_CALL_MS) {
        await job.moveToDelayed(now() + INTERRUPTED_CALL_MS, token);
        throw new DelayedError();
      }
      const held: HeldRefund = {
        orderId: data.orderId,
        paymentId: earlier.paymentId,
        providerPaymentId: earlier.providerPaymentId,
        refundAmountPaise: earlier.amountPaise
      };
      let accepted: InitiateRefundResult | null;
      try {
        if (!findExisting) {
          throw new Error('The configured payment provider cannot be asked for a refund');
        }
        accepted = await findExisting(held.providerPaymentId);
      } catch (err) {
        return handleFailedCall(held, err, 'lookup');
      }
      if (accepted && (await markSent(held, accepted.providerRefundId))) {
        return;
      }
      // It never arrived. Give the amount back and reserve afresh below: what is owed may
      // have changed since.
      if (!(await releaseRefundReservation(prisma, { ...held, receipt, amountPaise: held.refundAmountPaise }))) {
        return;
      }
    }

    // --- Phase 1: atomic CAS gate ---
    // Reserve the refund amount (refundPendingAmountPaise) conditioned on the
    // payment still being refundable. Only the worker whose updateMany wins
    // calls the provider — no double refund from concurrent/duplicate jobs,
    // an admin "Retry refund" racing an automatic retry, or a refund that has
    // since succeeded (balance 0 → gate returns null and the job ends).
    const isRetry = isRetryAttempt(job, round) || earlier !== null;
    const gate = await prisma.$transaction(async (tx) => {
      const existing = await tx.order.findUnique({
        where: { id: data.orderId },
        include: { payment: true }
      });

      if (!existing?.payment) {
        return null;
      }
      if (existing.payment.status !== PaymentStatus.CAPTURED && existing.payment.status !== PaymentStatus.PARTIALLY_REFUNDED) {
        return null;
      }
      if (!existing.payment.providerPaymentId) {
        throw new Error('Missing provider payment id for refund');
      }

      const requestedAmount = data.refundAmountPaise ?? existing.payment.amount;
      const refundableBalance = Math.max(
        existing.payment.amount - existing.payment.refundedAmountPaise - existing.payment.refundPendingAmountPaise,
        0
      );
      const normalizedRequestedAmount =
        requestedAmount > 0 && requestedAmount <= existing.payment.amount
          ? requestedAmount
          : existing.payment.amount;
      const requestedBalance = Math.min(normalizedRequestedAmount, refundableBalance);
      // Queued by a version that did not record debts (jobs can wait days between retries).
      // Its amount may since have been paid another way, and nothing on the job says so.
      // An earlier run that reserved the amount has recorded the debt with it.
      // A cancelled order owes its whole balance, also to a job from before the cancellation.
      const recordedOwed =
        existing.status !== OrderStatus.CANCELLED && (data.recordedOwed === true || earlier !== null);
      const isUnrecordedRequest = !recordedOwed && existing.status !== OrderStatus.CANCELLED;
      if (isUnrecordedRequest && requestedBalance > 0) {
        const isFirstRefund =
          existing.payment.refundedAmountPaise === 0 &&
          existing.payment.refundPendingAmountPaise === 0 &&
          !(existing.payment.refundOwedPaise > 0);
        if (!isFirstRefund) {
          return { unrecordedPaise: requestedBalance };
        }
      }
      const owedBalance = recordedOwed
        ? existing.payment.refundOwedPaise - existing.payment.refundPendingAmountPaise
        : refundableBalance;
      const refundAmountPaise = Math.min(requestedBalance, owedBalance);
      if (refundAmountPaise <= 0) {
        return null;
      }

      // True conditional update: the amounts the decision above was computed
      // from are part of the predicate, so a concurrent reserver (which has
      // already incremented refundPendingAmountPaise, or a webhook that moved
      // refundedAmountPaise) makes this match zero rows. Status alone is not
      // enough — two jobs both reading `pending: 0` would both have won.
      const paymentResult = await tx.payment.updateMany({
        where: {
          id: existing.payment.id,
          status: { in: [PaymentStatus.CAPTURED, PaymentStatus.PARTIALLY_REFUNDED] },
          refundPendingAmountPaise: existing.payment.refundPendingAmountPaise,
          refundedAmountPaise: existing.payment.refundedAmountPaise,
          ...(recordedOwed || isUnrecordedRequest
            ? { refundOwedPaise: existing.payment.refundOwedPaise }
            : {})
        },
        data: {
          refundPendingAmountPaise: {
            increment: refundAmountPaise
          },
          // Nothing was refunded, in flight or owed, so this request is the only debt.
          // Record it with the reservation: from here on it is capped like any other.
          ...(isUnrecordedRequest
            ? { refundOwedPaise: { increment: refundAmountPaise }, refundOwedSince: new Date(now()) }
            : {})
        }
      });

      if (paymentResult.count === 0) {
        // Someone else reserved against the same balance. Do NOT refund here:
        // refuse and let BullMQ retry the whole job, which re-reads the fresh
        // balance (and ends quietly if nothing is owed any more). Looping
        // inside the handler would hold the gate transaction open against a
        // row another writer is still mutating.
        throw new RefundReservationConflictError(existing.payment.id);
      }
      // Whose reservation it is, committed with it (see refund-reservation.ts).
      const isHeld = await holdRefundReservation(tx, {
        orderId: existing.id,
        paymentId: existing.payment.id,
        providerPaymentId: existing.payment.providerPaymentId,
        receipt,
        amountPaise: refundAmountPaise,
        isResend: isRetry
      });
      if (!isHeld) {
        throw new RefundReservationConflictError(existing.payment.id);
      }

      return {
        paymentId: existing.payment.id,
        providerPaymentId: existing.payment.providerPaymentId,
        orderId: existing.id,
        refundAmountPaise,
        isUnrecordedRequest
      };
    });

    if (!gate) {
      return;
    }
    if ('unrecordedPaise' in gate) {
      // Paying could be a second payout and dropping it could lose a real one: a person decides.
      await writeRefundNote(
        data.orderId,
        actor,
        `${REFUND_NOTE.notSent} (${gate.unrecordedPaise} paise). It was requested before the last platform update, and another refund was made or requested on this order since. Check the payment in the Razorpay Dashboard. If the customer is still owed this money, refund it from the order page.`
      );
      alert(
        job,
        data,
        `A refund of ${gate.unrecordedPaise} paise for order ${data.orderId}, requested before the last platform update (${data.reason}), was NOT sent: another refund was made or requested on this order since. Check the payment in the Razorpay Dashboard. If the customer is still owed this money, refund it from the order page.`,
        true
      );
      return;
    }
    if (gate.isUnrecordedRequest) {
      data = { ...data, recordedOwed: true };
      // Best effort: the reservation is committed, so a Redis error must not stop the payout.
      // Without the flag a retry sends nothing, and the debt stays listed as owed.
      await job.updateData(data).catch(() => undefined);
    }

    // --- Phase 2: external provider call (after the reservation is committed) ---
    // be-rel-03: on a retry a previous attempt may have been accepted by the
    // provider even though we never saw the answer (timeout / dropped
    // connection). Ask first; only send a new refund when there is none. If
    // one exists, adopt it: the reservation stays held and is finalised by the
    // refund.processed webhook as usual. Failed provider refunds are never
    // adopted (findRefundByReceipt skips them). We never send blind on a retry.
    let result: InitiateRefundResult | null = null;
    if (isRetry && findExisting) {
      try {
        result = await findExisting(gate.providerPaymentId);
      } catch (err) {
        return handleFailedCall(gate, err, 'lookup');
      }
    }
    if (!result) {
      try {
        result = await paymentProvider.initiateRefund({
          providerPaymentId: gate.providerPaymentId,
          amount: gate.refundAmountPaise,
          receipt,
          notes: {
            orderId: gate.orderId,
            reason: data.reason
          }
        });
      } catch (err) {
        return handleFailedCall(gate, err, 'send');
      }
    }
    // Recorded only once the provider has accepted the refund — never per attempt. The
    // refund.processed webhook later finalises it.
    if (!(await markSent(gate, result.providerRefundId))) {
      const providerDescription = 'Razorpay accepted the refund but could not complete it';
      await handleFailedCall(
        gate,
        new PaymentProviderError({ provider: 'Razorpay', httpStatus: 400, providerDescription }),
        'send'
      );
    }
  }

  /**
   * An error of the store's own systems (database, Redis), not an answer of the provider. The
   * fast attempts are over in seconds, a restart takes longer: keep the job and try again.
   */
  async function postponeAfterInternalError(job: Job, token: string | undefined, err: unknown): Promise<void> {
    if (err instanceof DelayedError || hasFastAttemptsLeft(job)) {
      throw err;
    }
    const data = job.data as InitiateRazorpayRefundJobData;
    const since = data.internalErrorSince ?? now();
    if (now() - since >= AUTO_RETRY_WINDOW_MS) {
      throw err;
    }
    if (data.internalErrorSince === undefined) {
      await job.updateData({ ...data, internalErrorSince: since });
      alert(
        job,
        data,
        `The refund for order ${data.orderId} could not be processed because of an error in the store's own system: ${err instanceof Error ? err.message : String(err)}. It is tried again every few minutes for up to ${REFUND_AUTO_RETRY_WINDOW_LABEL}. Nothing needs to be done unless other alerts say that the database or Redis is down.`,
        false
      );
    }
    await job.moveToDelayed(now() + INTERNAL_ERROR_RETRY_MS, token);
    throw new DelayedError();
  }

  const worker = new WorkerCtor(
    'refunds',
    async (job: Job, token?: string) => {
      if (job.name === REFUND_ORPHAN_CAPTURE_JOB) {
        try {
          await refundOrphanCapture(job);
        } catch (err) {
          await retryOrphanRefundLater(job, token, err);
        }
        return;
      }
      if (job.name !== 'initiate-razorpay-refund') {
        return;
      }

      try {
        await refundOrder(job, token);
      } catch (err) {
        await postponeAfterInternalError(job, token, err);
      }
    },
    { connection, maxStalledCount: MAX_STALLED_COUNT }
  );

  worker.on('failed', (job, error) => {
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < attempts) return;
    const failedData = job.data as Partial<InitiateRazorpayRefundJobData & RefundOrphanCaptureJobData>;
    alert(
      job,
      { orderId: failedData.orderId ?? failedData.providerPaymentId ?? 'unknown', reason: failedData.reason ?? '' },
      error instanceof Error ? error.message : String(error),
      true
    );
  });

  return worker;
}
