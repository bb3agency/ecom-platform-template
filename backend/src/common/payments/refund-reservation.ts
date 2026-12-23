import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * Which refund job holds which part of `Payment.refundPendingAmountPaise`.
 *
 * The payment has one number for everything in flight, so on its own it cannot say whether a
 * reservation belongs to the job that is asking. One IdempotencyRecord per refund job says it.
 * The record and the number always change in the same transaction, payment row first.
 *
 *   HELD (PROCESSING)   the job's amount is part of the pending amount
 *   RELEASED (FAILED)   the job gave it back; the same job may reserve again
 *   CLOSED (COMPLETED)  the provider settled or failed the refund: the job has nothing more to do
 *
 * A job keeps its amount HELD for as long as nobody knows whether the provider has the refund.
 *
 * The key is the refund receipt, which every retry of one job shares. The record outlives the
 * refund, so a job that runs again after its refund has settled can tell.
 */
export type RefundReservation = {
  state: 'HELD' | 'RELEASED' | 'CLOSED';
  amountPaise: number;
  paymentId: string;
  providerPaymentId: string;
  /** The provider refund it stands for. Missing until the provider has answered, and on records from before it was kept. */
  providerRefundId?: string;
  /** The job may have sent a refund under this receipt before this one. */
  isResend?: boolean;
  changedAt: Date;
};

/** Well past the 3-day retry window and any late answer from the provider. */
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

const STATE_BY_STATUS = { PROCESSING: 'HELD', FAILED: 'RELEASED', COMPLETED: 'CLOSED' } as const;

type RecordStore = Pick<Prisma.TransactionClient, 'idempotencyRecord'>;

const scopeKeyOf = (orderId: string): string => `refund-reservation:${orderId}`;

const recordKey = (orderId: string, receipt: string) => ({
  scopeKey: scopeKeyOf(orderId),
  route: 'initiate-razorpay-refund',
  method: 'RESERVE',
  idempotencyKey: receipt
});

type Reserved = { paymentId: string; providerPaymentId: string; amountPaise: number; isResend?: boolean };
type RecordedRefund = Reserved & { providerRefundId?: string; failedRefundIds?: string[] };

/** Written by holdRefundReservation only. A record that was closed without ever being held has none. */
function readReserved(payload: Prisma.JsonValue | null): RecordedRefund {
  return (payload as RecordedRefund | null) ?? { paymentId: '', providerPaymentId: '', amountPaise: 0 };
}

/** Before any change to the pending amount and its records, so concurrent changes queue up. */
export async function lockPaymentRow(tx: Prisma.TransactionClient, paymentId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${paymentId} FOR NO KEY UPDATE`;
}

export async function findRefundReservation(
  db: RecordStore,
  orderId: string,
  receipt: string
): Promise<RefundReservation | null> {
  const record = await db.idempotencyRecord.findUnique({
    where: { scopeKey_route_method_idempotencyKey: recordKey(orderId, receipt) }
  });
  if (!record) {
    return null;
  }
  return {
    ...readReserved(record.responsePayload),
    state: STATE_BY_STATUS[record.status],
    changedAt: record.updatedAt
  };
}

/**
 * Call it in the transaction that has just raised the pending amount.
 *
 * @returns false when another run of the same job holds the reservation or the refund is
 *   closed: abort the transaction.
 */
export async function holdRefundReservation(
  tx: Prisma.TransactionClient,
  input: Reserved & { orderId: string; receipt: string }
): Promise<boolean> {
  const { orderId, receipt, ...reserved } = input;
  const hold = {
    status: 'PROCESSING' as const,
    requestHash: `${reserved.paymentId}:${reserved.amountPaise}`,
    responsePayload: reserved,
    expiresAt: new Date(Date.now() + RETENTION_MS)
  };
  const created = await tx.idempotencyRecord.createMany({
    data: [{ ...recordKey(orderId, receipt), ...hold }],
    skipDuplicates: true
  });
  if (created.count === 1) {
    return true;
  }
  const again = await tx.idempotencyRecord.updateMany({
    where: { ...recordKey(orderId, receipt), status: 'FAILED' },
    data: hold
  });
  return again.count === 1;
}

/**
 * The provider has the refund: remember which one the reservation stands for.
 *
 * @returns false when the provider has already failed that very refund.
 */
export async function recordProviderRefund(
  prisma: Pick<PrismaClient, '$transaction'>,
  input: { orderId: string; paymentId: string; receipt: string; providerRefundId: string }
): Promise<boolean> {
  const where = recordKey(input.orderId, input.receipt);
  return prisma.$transaction(async (tx) => {
    await lockPaymentRow(tx, input.paymentId);
    const record = await tx.idempotencyRecord.findUnique({ where: { scopeKey_route_method_idempotencyKey: where } });
    if (record?.status !== 'PROCESSING') {
      return true;
    }
    const reserved = readReserved(record.responsePayload);
    if (reserved.failedRefundIds?.includes(input.providerRefundId)) {
      return false;
    }
    await tx.idempotencyRecord.updateMany({
      where,
      data: { responsePayload: { ...reserved, providerRefundId: input.providerRefundId } }
    });
    return true;
  });
}

/**
 * A refund under this receipt failed, but it is not known whether the reservation stands for it
 * or for a later one. The job that holds it asks the provider. Lock the payment first.
 */
export async function recordFailedRefund(
  tx: Prisma.TransactionClient,
  orderId: string,
  receipt: string,
  failedRefundId: string
): Promise<void> {
  const where = recordKey(orderId, receipt);
  const record = await tx.idempotencyRecord.findUnique({ where: { scopeKey_route_method_idempotencyKey: where } });
  const reserved = readReserved(record?.responsePayload ?? null);
  await tx.idempotencyRecord.updateMany({
    where: { ...where, status: 'PROCESSING' },
    data: { responsePayload: { ...reserved, failedRefundIds: [...(reserved.failedRefundIds ?? []), failedRefundId] } }
  });
}

/**
 * Give the reservation of one refund job back.
 *
 * @returns false when the job no longer holds it: the provider's answer arrived meanwhile and
 *   has already been applied.
 */
export async function releaseRefundReservation(
  prisma: Pick<PrismaClient, '$transaction'>,
  input: { orderId: string; paymentId: string; receipt: string; amountPaise: number }
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockPaymentRow(tx, input.paymentId);
    const released = await tx.idempotencyRecord.updateMany({
      where: { ...recordKey(input.orderId, input.receipt), status: 'PROCESSING' },
      data: { status: 'FAILED' }
    });
    if (released.count === 0) {
      return false;
    }
    const lowered = await tx.payment.updateMany({
      where: { id: input.paymentId, refundPendingAmountPaise: { gte: input.amountPaise } },
      data: { refundPendingAmountPaise: { decrement: input.amountPaise } }
    });
    if (lowered.count === 0) {
      // A refund made in the Razorpay Dashboard has used up part of it.
      await tx.payment.updateMany({ where: { id: input.paymentId }, data: { refundPendingAmountPaise: 0 } });
    }
    return true;
  });
}

/**
 * The provider settled or failed the refund with this receipt, so its job must never send again.
 * Lock the payment first; the caller lowers the pending amount.
 */
export async function closeRefundReservation(
  tx: Prisma.TransactionClient,
  orderId: string,
  receipt: string
): Promise<void> {
  const created = await tx.idempotencyRecord.createMany({
    data: [
      {
        ...recordKey(orderId, receipt),
        status: 'COMPLETED',
        requestHash: 'closed',
        expiresAt: new Date(Date.now() + RETENTION_MS)
      }
    ],
    skipDuplicates: true
  });
  if (created.count === 0) {
    await tx.idempotencyRecord.updateMany({
      where: recordKey(orderId, receipt),
      data: { status: 'COMPLETED' }
    });
  }
}

/**
 * A refund the store did not send (staff made it in the Razorpay Dashboard) was processed. When it is
 * exactly as large as a reservation nobody knows the provider's refund of, it stands for that one:
 * close it, so that its job does not send the money again. Lock the payment first; the caller lowers
 * the pending amount.
 */
export async function closeUnknownReservationOf(
  tx: Prisma.TransactionClient,
  orderId: string,
  amountPaise: number
): Promise<void> {
  const held = await tx.idempotencyRecord.findMany({
    where: { scopeKey: scopeKeyOf(orderId), status: 'PROCESSING' },
    orderBy: { createdAt: 'asc' }
  });
  const covered = held.find(({ responsePayload }) => {
    const reserved = readReserved(responsePayload);
    return !reserved.providerRefundId && reserved.amountPaise === amountPaise;
  });
  if (covered) {
    await tx.idempotencyRecord.updateMany({
      where: { id: covered.id, status: 'PROCESSING' },
      data: { status: 'COMPLETED' }
    });
  }
}

/** The part of the pending amount that refund jobs hold a record for. */
export async function sumHeldReservations(tx: Prisma.TransactionClient, orderId: string): Promise<number> {
  const held = await tx.idempotencyRecord.findMany({
    where: { scopeKey: scopeKeyOf(orderId), status: 'PROCESSING' },
    select: { responsePayload: true }
  });
  return held.reduce((sum, { responsePayload }) => sum + readReserved(responsePayload).amountPaise, 0);
}
