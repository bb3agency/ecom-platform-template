/**
 * The reason sent to the payment provider (as a refund note) when a refund pays for an approved
 * return. The provider hands the notes back with `refund.processed`, which is how the credit
 * note knows which goods came back.
 */
export function buildReturnRefundReason(returnRequestId: string): string {
  return `Refund for approved return request ${returnRequestId}`;
}

/** The return request a refund pays for, from the notes on the provider's refund entity. */
export function readReturnRequestIdFromRefundNotes(notes: unknown): string | null {
  if (!notes || typeof notes !== 'object' || Array.isArray(notes)) {
    return null;
  }
  const { reason } = notes as { reason?: unknown };
  return typeof reason === 'string'
    ? (/^Refund for approved return request ([0-9a-f-]{36})$/i.exec(reason)?.[1] ?? null)
    : null;
}
