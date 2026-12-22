import { describe, expect, it } from 'vitest';
import { isPaymentProviderRejection } from '@common/errors/payment-provider-error';
import { CodPaymentAdapter } from './cod-payment.adapter';

describe('CodPaymentAdapter', () => {
  const adapter = new CodPaymentAdapter();

  it('refuses to create an online payment order', async () => {
    const error = await adapter
      .createOrder({ amount: 25000, currency: 'INR', receipt: 'ORD-2026-00042' })
      .catch((e: unknown) => e);
    expect(isPaymentProviderRejection(error)).toBe(true);
  });

  it('never verifies a payment signature, so an online checkout cannot be confirmed without paying', () => {
    expect(
      adapter.verifyPaymentSignature({
        providerOrderId: 'COD-ORD-2026-00001',
        providerPaymentId: 'pay_forged',
        signature: 'anything'
      })
    ).toBe(false);
  });

  it('verifyWebhookSignature always returns false for COD (no webhooks)', () => {
    expect(adapter.verifyWebhookSignature({ payload: Buffer.from('{}'), signature: 'anything' })).toBe(false);
  });

  it('refuses a refund instead of fabricating a successful one', async () => {
    const error = await adapter
      .initiateRefund({ providerPaymentId: 'COD-ORD-2026-00001', amount: 25000 })
      .catch((e: unknown) => e);
    expect(isPaymentProviderRejection(error)).toBe(true);
  });
});
