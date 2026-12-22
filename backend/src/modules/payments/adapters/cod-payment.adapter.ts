import {
  CreatePaymentOrderInput,
  CreatePaymentOrderResult,
  InitiateRefundInput,
  InitiateRefundResult,
  PaymentProviderAdapter
} from '@common/interfaces/payment-provider.interface';
import { PaymentProviderError } from '@common/errors/payment-provider-error';

/**
 * PAYMENT_PROVIDER=cod: a store with no payment gateway at all.
 *
 * COD orders never pass through this adapter (OrdersService creates them directly), so
 * every call that reaches it is an online-payment or refund attempt that cannot work. It
 * refuses each one. It used to pretend instead: any payment signature verified, so an
 * online checkout could be confirmed as paid without paying, and a refund returned a
 * made-up reference, so the refund looked sent while the customer got nothing.
 *
 * Money collected at the door is paid back by the merchant and recorded through
 * POST /admin/orders/:id/refund/manual.
 */
export class CodPaymentAdapter implements PaymentProviderAdapter {
  private refuse(reason: string): never {
    throw new PaymentProviderError({
      provider: 'cod',
      httpStatus: 400,
      providerCode: 'UNSUPPORTED_OPERATION',
      providerDescription: reason
    });
  }

  async createOrder(_input: CreatePaymentOrderInput): Promise<CreatePaymentOrderResult> {
    return this.refuse('Cash on delivery has no online payment order');
  }

  verifyPaymentSignature(_input: { providerOrderId: string; providerPaymentId: string; signature: string }): boolean {
    return false;
  }

  verifyWebhookSignature(_input: { payload: Buffer; signature: string; previousSecret?: string }): boolean {
    return false;
  }

  async initiateRefund(_input: InitiateRefundInput): Promise<InitiateRefundResult> {
    return this.refuse('Cash on delivery refunds are paid directly to the customer, not through a gateway');
  }
}
