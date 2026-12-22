import { describe, expect, it } from 'vitest';

import { REFUND_OWED_GRACE_MS, buildRefundOwed, refundOwedWhere } from './refund-owed';

const NOW = new Date('2026-10-21T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

function order(overrides: Record<string, unknown> = {}) {
  return {
    status: 'CANCELLED',
    updatedAt: ago(60 * 60_000),
    payment: {
      providerPaymentId: 'pay_1',
      status: 'CAPTURED',
      amount: 108572,
      refundedAmountPaise: 0,
      refundPendingAmountPaise: 0,
      refundOwedPaise: 0,
      refundOwedSince: null as Date | null
    },
    statusHistory: [] as Array<{ note: string | null; createdAt: Date; toStatus: string }>,
    ...overrides
  };
}

describe('buildRefundOwed', () => {
  it('flags a cancelled, captured order with nothing refunded or in flight', () => {
    expect(buildRefundOwed(order(), NOW)).toEqual({
      amountPaise: 108572,
      channel: 'GATEWAY',
      autoRetrying: false,
      lastError: null,
      lastFailedAt: null
    });
  });

  it('is null while a refund is with the provider, once refunded, for COD and for live orders', () => {
    const base = order();
    expect(buildRefundOwed(order({ payment: { ...base.payment, refundPendingAmountPaise: 108572 } }), NOW)).toBeNull();
    expect(buildRefundOwed(order({ payment: { ...base.payment, status: 'REFUNDED' } }), NOW)).toBeNull();
    expect(buildRefundOwed(order({ payment: { ...base.payment, providerPaymentId: null } }), NOW)).toBeNull();
    expect(buildRefundOwed(order({ status: 'SHIPPED' }), NOW)).toBeNull();
  });

  it('owes only the remainder of a partially refunded payment', () => {
    const base = order();
    expect(
      buildRefundOwed(order({ payment: { ...base.payment, status: 'PARTIALLY_REFUNDED', refundedAmountPaise: 8572 } }), NOW)
        ?.amountPaise
    ).toBe(100000);
  });

  it('gives a just-cancelled order a grace period (its refund job runs within seconds)', () => {
    expect(buildRefundOwed(order({ updatedAt: ago(REFUND_OWED_GRACE_MS - 1000) }), NOW)).toBeNull();
    expect(
      buildRefundOwed(order({ updatedAt: ago(1000) }), NOW, { ignoreGracePeriod: true })?.amountPaise
    ).toBe(108572);
  });

  it('reports the latest failure reason and whether automatic retries are still running', () => {
    const failed = {
      toStatus: 'CANCELLED',
      createdAt: ago(2 * 60 * 60_000),
      note: 'Refund failed (108572 paise): Your account does not have enough balance. Retrying automatically for up to 3 days.'
    };
    expect(buildRefundOwed(order({ updatedAt: ago(1000), statusHistory: [failed] }), NOW)).toEqual({
      amountPaise: 108572,
      channel: 'GATEWAY',
      autoRetrying: true,
      lastError: 'Your account does not have enough balance',
      lastFailedAt: failed.createdAt.toISOString()
    });

    const gaveUp = {
      toStatus: 'CANCELLED',
      createdAt: ago(60_000),
      note: 'Refund still owed (108572 paise) — automatic retries stopped after 3 days. Last error: Low balance. Retry from the order page.'
    };
    const result = buildRefundOwed(order({ statusHistory: [failed, gaveUp] }), NOW);
    expect(result?.autoRetrying).toBe(false);
    expect(result?.lastError).toBe('Low balance');
  });
});

describe('recorded debt on an order that was not cancelled', () => {
  const live = (payment: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    order({ status: 'DELIVERED', payment: { ...order().payment, ...payment }, ...over });

  it('owes exactly the recorded amount, never the rest of the balance', () => {
    expect(buildRefundOwed(live({ refundOwedPaise: 9000, refundOwedSince: ago(60 * 60_000) }), NOW)).toMatchObject({
      amountPaise: 9000,
      channel: 'GATEWAY'
    });
    expect(buildRefundOwed(live({ refundOwedPaise: 0 }), NOW)).toBeNull();
  });

  it('waits while a gateway refund is new or in flight', () => {
    expect(buildRefundOwed(live({ refundOwedPaise: 9000, refundOwedSince: ago(1000) }), NOW)).toBeNull();
    expect(
      buildRefundOwed(
        live({ refundOwedPaise: 9000, refundOwedSince: ago(60 * 60_000), refundPendingAmountPaise: 9000 }),
        NOW
      )
    ).toBeNull();
  });

  it('shows a COD debt at once, as one the merchant pays by hand', () => {
    expect(
      buildRefundOwed(live({ providerPaymentId: null, refundOwedPaise: 9000, refundOwedSince: NOW }), NOW)
    ).toEqual({ amountPaise: 9000, channel: 'MANUAL', autoRetrying: false, lastError: null, lastFailedAt: null });
  });

  it('ignores the failure of an earlier refund that is already settled', () => {
    const oldFailure = { toStatus: 'DELIVERED', createdAt: ago(5 * 60 * 60_000), note: 'Refund failed (1 paise): Old. Retrying automatically for up to 3 days.' };
    expect(
      buildRefundOwed(live({ refundOwedPaise: 9000, refundOwedSince: ago(60 * 60_000) }, { statusHistory: [oldFailure] }), NOW)
        ?.lastError
    ).toBeNull();
  });
});

describe('refundOwedWhere', () => {
  it('matches the same rules as buildRefundOwed', () => {
    const cutoff = new Date(NOW.getTime() - REFUND_OWED_GRACE_MS);
    const gateway = {
      providerPaymentId: { not: null },
      status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] },
      refundPendingAmountPaise: 0
    };
    expect(refundOwedWhere(NOW)).toEqual({
      OR: [
        { status: 'CANCELLED', updatedAt: { lt: cutoff }, payment: { is: gateway } },
        {
          status: { not: 'CANCELLED' },
          payment: { is: { ...gateway, refundOwedPaise: { gt: 0 }, refundOwedSince: { lt: cutoff } } }
        },
        { payment: { is: { providerPaymentId: null, refundOwedPaise: { gt: 0 } } } }
      ]
    });
  });
});
