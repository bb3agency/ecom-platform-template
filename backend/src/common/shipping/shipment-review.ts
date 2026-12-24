import type { OrderStatus, ShipmentStatus } from '@prisma/client';

/**
 * Courier reports that say something went wrong but do not settle who owes whom what.
 * None of them may move money or stock on its own. They are written to the order timeline
 * (merchant only) and, for the ones that need action, emailed to the store contact.
 */
export type ShipmentReviewKind =
  | 'PARTIAL_DELIVERY'
  | 'LOST_OR_DAMAGED'
  | 'RETURNED_TO_SELLER'
  | 'RETURN_STARTED'
  | 'PICKUP_PROBLEM'
  | 'CANCELLATION_REQUESTED'
  | 'CANCELLED_WHILE_OUT'
  | 'DELIVERED_AFTER_CANCEL'
  | 'CANCEL_REFUSED'
  | 'SHARED_PARCEL_KEPT'
  | 'SECOND_BOOKING';

export type ShipmentReview = {
  kind: ShipmentReviewKind;
  /** Short title for the email subject. */
  headline: string;
  /** What happened, what the store did NOT do, and what the merchant should do. */
  detail: string;
  /** Text of the order-timeline row. Stable per AWB + kind, so it can be used to deduplicate. */
  note: string;
  email: boolean;
};

const NOTE_PREFIX = 'Courier report, needs your decision';

const REVIEW_TEXT: Record<ShipmentReviewKind, { headline: string; detail: string; email: boolean }> = {
  PARTIAL_DELIVERY: {
    headline: 'Only part of the parcel was delivered',
    detail:
      'The courier reports a partial delivery. The order was not marked delivered and no cash was recorded as collected. ' +
      'Ask the courier what was handed over and how much was collected, then settle the order.',
    email: true
  },
  LOST_OR_DAMAGED: {
    headline: 'Parcel lost or damaged',
    detail:
      'The courier reports the parcel as lost, damaged or destroyed. Nothing was refunded or restocked. ' +
      'Raise a claim with the courier and contact the customer, then cancel the order to refund it. ' +
      'If the order still shows "Out for delivery", press "Check courier" first.',
    email: true
  },
  RETURNED_TO_SELLER: {
    headline: 'Parcel returned to you',
    detail:
      'The courier reports the parcel is back with you. Nothing was refunded or restocked. ' +
      'Check the goods, then cancel the order to refund the customer and restock. ' +
      'If the order still shows "Out for delivery", press "Check courier" first.',
    email: true
  },
  RETURN_STARTED: {
    headline: 'Parcel is being returned to you',
    detail:
      'The courier could not deliver the parcel and is sending it back. Nothing was refunded or restocked. ' +
      'Contact the customer, or wait for the parcel to arrive.',
    email: true
  },
  PICKUP_PROBLEM: {
    headline: 'The courier did not pick the parcel up',
    detail:
      'The courier reports a problem with the pickup. The booking was not cancelled here and nothing was refunded. ' +
      'Schedule the pickup again, or cancel the order.',
    email: true
  },
  CANCELLATION_REQUESTED: {
    headline: 'Cancellation requested at the courier',
    detail:
      'The courier has received a cancellation request but has not confirmed it. Nothing was refunded or restocked. ' +
      'If the courier confirms it, the order is cancelled automatically.',
    email: false
  },
  CANCELLED_WHILE_OUT: {
    headline: 'The courier cancelled a parcel that was out for delivery',
    detail:
      'The order still shows "Out for delivery". Nothing was refunded or restocked. ' +
      'Press "Check courier" to bring the order back to "Shipped", then ship it again, or cancel it to refund and restock.',
    email: true
  },
  DELIVERED_AFTER_CANCEL: {
    headline: 'A cancelled order was delivered',
    detail:
      'The courier reports this parcel as delivered although the order is cancelled or refunded here. ' +
      'No cash was recorded as collected. Check with the customer and the courier.',
    email: true
  },
  CANCEL_REFUSED: {
    headline: 'The courier did not cancel the parcel',
    detail:
      'We asked the courier several times to cancel this parcel and it did not confirm it, so the parcel may still reach the customer. ' +
      'Ask the courier to stop it or send it back, or cancel it in the courier dashboard.',
    email: true
  },
  SHARED_PARCEL_KEPT: {
    headline: 'The parcel was not cancelled, because another order is in it',
    detail:
      'Take the goods of this order out if the parcel has not left yet. Otherwise they arrive with the other order. ' +
      'The parcel is cancelled at the courier when the last order in it is cancelled.',
    email: true
  },
  SECOND_BOOKING: {
    headline: 'The courier holds a second booking for this order',
    detail:
      'Nothing was cancelled at the courier. Check which parcel you are sending, and cancel the other one in the courier dashboard.',
    email: true
  }
};

function classify(
  statusText: string,
  mappedStatus: ShipmentStatus | null,
  orderStatus: OrderStatus
): ShipmentReviewKind | null {
  if (orderStatus === 'CANCELLED' || orderStatus === 'REFUNDED') {
    // The merchant already decided. Only an unexpected delivery is news.
    return mappedStatus === 'DELIVERED' ? 'DELIVERED_AFTER_CANCEL' : null;
  }
  const key = statusText.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (key === 'PARTIAL_DELIVERED' || key === 'PARTIALLY_DELIVERED') return 'PARTIAL_DELIVERY';
  if (['LOST', 'DAMAGED', 'DESTROYED', 'DISPOSED_OFF', 'UNTRACEABLE'].includes(key)) return 'LOST_OR_DAMAGED';
  if (key === 'CANCELLATION_REQUESTED' || key === 'AWB_CANCELLATION_REQUESTED') return 'CANCELLATION_REQUESTED';
  if (['PICKUP_ERROR', 'PICKUP_CANCELLED', 'PICKUP_CANCELED', 'EXP'].includes(key)) return 'PICKUP_PROBLEM';
  // From OUT_FOR_DELIVERY an order cannot become CANCELLED, so nothing else would happen.
  if (mappedStatus === 'CANCELLED' && orderStatus === 'OUT_FOR_DELIVERY') return 'CANCELLED_WHILE_OUT';
  if (mappedStatus === 'RTO_DELIVERED') return 'RETURNED_TO_SELLER';
  if (mappedStatus === 'RTO_INITIATED') return 'RETURN_STARTED';
  return null;
}

/** `lead`: a sentence with the numbers of this case, put before the fixed text. */
function buildReview(kind: ShipmentReviewKind, awb: string, lead = ''): ShipmentReview {
  const text = REVIEW_TEXT[kind];
  const detail = `${lead}${text.detail}`;
  return { ...text, kind, detail, note: `${NOTE_PREFIX} (AWB ${awb}): ${text.headline}. ${detail}` };
}

/** The review a courier status calls for, or null when it is an ordinary status. */
export function resolveShipmentReview(input: {
  statusText: string;
  mappedStatus: ShipmentStatus | null;
  orderStatus: OrderStatus;
  awb: string;
}): ShipmentReview | null {
  const kind = classify(input.statusText, input.mappedStatus, input.orderStatus);
  if (!kind) {
    return null;
  }
  return buildReview(kind, input.awb);
}

/** Our own cancellation request was refused, or not answered, on every attempt. */
export function cancelRefusedReview(awb: string): ShipmentReview {
  return buildReview('CANCEL_REFUSED', awb);
}

/** The order will not ship, but its parcel also carries other orders that do. */
export function sharedParcelKeptReview(awb: string, otherOrderNumbers: readonly string[]): ShipmentReview {
  const others = otherOrderNumbers.join(', ');
  return buildReview(
    'SHARED_PARCEL_KEPT',
    awb,
    `AWB ${awb} is also on order${otherOrderNumbers.length === 1 ? '' : 's'} ${others}. `
  );
}

/** A courier booking arrived for an order that already has another live AWB, which it keeps. */
export function secondBookingReview(secondAwb: string, keptAwb: string): ShipmentReview {
  return buildReview('SECOND_BOOKING', secondAwb, `This order keeps AWB ${keptAwb}. The courier also booked AWB ${secondAwb} for it. `);
}

/**
 * True when the report proves the parcel is no longer on its way to the customer. An order
 * still at OUT_FOR_DELIVERY cannot be cancelled, so "Check courier" uses this to bring it
 * back to SHIPPED, where the merchant can decide. Never used by webhooks.
 */
export function isParcelOffRoute(review: ShipmentReview | null): boolean {
  return (
    review?.kind === 'LOST_OR_DAMAGED' ||
    review?.kind === 'CANCELLED_WHILE_OUT' ||
    review?.kind === 'RETURNED_TO_SELLER' ||
    review?.kind === 'RETURN_STARTED'
  );
}

/** Review notes talk to the merchant and must never reach the customer's order page. */
export function isMerchantOnlyShipmentNote(note: string | null): boolean {
  return Boolean(note?.startsWith(NOTE_PREFIX));
}

/** Queue id of the merchant email: one per parcel and kind. */
export function shipmentReviewJobId(orderId: string, awb: string, kind: ShipmentReviewKind): string {
  return `shipping:merchant-review:${orderId}:${awb}:${kind}`;
}

/**
 * True once this parcel was reported as cancelled by the courier while it was out for delivery.
 * The merchant was then told to ship the order again or cancel it, so the same "Cancelled" status
 * coming in again must not cancel (and refund) the order for them.
 */
export function isCourierCancellationLeftToMerchant(
  statusHistory: ReadonlyArray<{ note: string | null }>,
  awb: string
): boolean {
  const note = `${NOTE_PREFIX} (AWB ${awb}): ${REVIEW_TEXT.CANCELLED_WHILE_OUT.headline}. ${REVIEW_TEXT.CANCELLED_WHILE_OUT.detail}`;
  return statusHistory.some((entry) => entry.note === note);
}
