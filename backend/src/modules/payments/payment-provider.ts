import { PaymentProviderAdapter } from '@common/interfaces/payment-provider.interface';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { PaymentProviderError, isPaymentProviderRejection } from '@common/errors/payment-provider-error';
import { positiveNumberOr } from '@config/positive-number';
import { CodPaymentAdapter } from './adapters/cod-payment.adapter';
import { NoopPaymentAdapter } from './adapters/noop-payment.adapter';
import { RazorpayAdapter } from './adapters/razorpay.adapter';

/**
 * Exactly one provider serves a deployment, chosen by PAYMENT_PROVIDER. There is no
 * failover: Razorpay is the only real gateway implemented, `cod` has no gateway and
 * `noop` is a local simulation. PAYMENT_PROVIDER_FAILOVER_ENABLED was retired because it
 * was read and never acted on.
 */
export type PaymentProviderRuntime = {
  provider: 'razorpay' | 'noop' | 'cod' | 'unconfigured';
  /** Enforced by CircuitBreakerPaymentAdapter, not informational. */
  capabilities: {
    supportsOrderCreation: boolean;
    supportsRefunds: boolean;
    supportsWebhookVerification: boolean;
  };
  adapter: PaymentProviderAdapter;
};

class MissingConfigPaymentAdapter implements PaymentProviderAdapter {
  constructor(private readonly reason: string) {}

  private fail(): never {
    throw new AppError(ERROR_CODES.CONFIG_NOT_READY, this.reason, 503);
  }

  async createOrder(): Promise<never> {
    this.fail();
  }

  verifyPaymentSignature(): boolean {
    this.fail();
  }

  verifyWebhookSignature(): boolean {
    this.fail();
  }

  async initiateRefund(): Promise<never> {
    this.fail();
  }
}

// IN-PROCESS CIRCUIT BREAKER — REPLICA ISOLATION NOTE:
// `CircuitBreakerPaymentAdapter` holds all state (`failures`, `openUntil`) in instance-local memory.
// Each process/worker replica maintains its own independent CB state; there is no shared Redis or
// database backing for the open/closed decision.
//
// Operational consequence: under a multi-replica deployment a provider outage will open the CB on
// whichever replica first reaches `failureThreshold` consecutive failures, but other replicas will
// continue sending requests until they independently accumulate the same failure count.  The net
// effect is that burst traffic during a provider outage may still reach the provider from replicas
// whose CBs have not yet opened.
//
// This is an accepted trade-off for operational simplicity.  If cross-replica protection is needed,
// replace the in-memory counters with Redis INCR + TTL and a shared `rzp:cb:open_until` key.
class CircuitBreakerPaymentAdapter implements PaymentProviderAdapter {
  private failures = 0;
  private openUntil = 0;

  readonly findRefundByReceipt?: PaymentProviderAdapter['findRefundByReceipt'];

  readonly listCapturedPayments?: PaymentProviderAdapter['listCapturedPayments'];

  private readonly delegate: PaymentProviderAdapter;

  constructor(
    private readonly runtime: PaymentProviderRuntime,
    private readonly failureThreshold = 5,
    private readonly cooldownMs = 30_000
  ) {
    const delegate = runtime.adapter;
    this.delegate = delegate;
    // Only expose the lookup when the wrapped adapter supports it — a missing
    // capability must not masquerade as a definite "no such refund".
    const lookup = delegate.findRefundByReceipt?.bind(delegate);
    if (lookup) {
      this.findRefundByReceipt = async (input) => {
        this.assertClosed();
        return lookup(input);
      };
    }
    // Same rule for the capture listing: absent on adapters without a provider ledger.
    const listCaptured = delegate.listCapturedPayments?.bind(delegate);
    if (listCaptured) {
      this.listCapturedPayments = async (input) => {
        this.assertClosed();
        return listCaptured(input);
      };
    }
  }

  private assertClosed(): void {
    if (Date.now() < this.openUntil) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Payment provider temporarily unavailable', 503);
    }
  }

  /**
   * Refuse an operation the configured provider does not have, as a business refusal: it
   * must not look like an outage (no breaker trip, no fast retries) and must never look
   * like a success. An unconfigured provider is left to its own, more specific error.
   */
  private assertSupported(capability: 'supportsOrderCreation' | 'supportsRefunds', reason: string): void {
    if (this.runtime.provider === 'unconfigured' || this.runtime.capabilities[capability]) {
      return;
    }
    throw new PaymentProviderError({
      provider: this.runtime.provider,
      httpStatus: 400,
      providerCode: 'UNSUPPORTED_OPERATION',
      providerDescription: reason
    });
  }

  private recordSuccess(): void {
    this.failures = 0;
    this.openUntil = 0;
  }

  private recordFailure(): void {
    this.failures += 1;
    if (this.failures >= this.failureThreshold) {
      this.openUntil = Date.now() + this.cooldownMs;
      this.failures = 0;
    }
  }

  async createOrder(input: Parameters<PaymentProviderAdapter['createOrder']>[0]) {
    this.assertSupported(
      'supportsOrderCreation',
      `Online payment is not available: the configured payment provider (${this.runtime.provider}) has no gateway`
    );
    this.assertClosed();
    try {
      const result = await this.delegate.createOrder(input);
      this.recordSuccess();
      return result;
    } catch (error) {
      // A refusal concerns this one order; it must not close online payment for everyone.
      if (!isPaymentProviderRejection(error)) {
        this.recordFailure();
      }
      throw error;
    }
  }

  verifyPaymentSignature(input: Parameters<PaymentProviderAdapter['verifyPaymentSignature']>[0]): boolean {
    return this.delegate.verifyPaymentSignature(input);
  }

  verifyWebhookSignature(input: Parameters<PaymentProviderAdapter['verifyWebhookSignature']>[0]): boolean {
    return this.delegate.verifyWebhookSignature(input);
  }

  async fetchOrderNotes(providerOrderId: string) {
    return this.delegate.fetchOrderNotes ? this.delegate.fetchOrderNotes(providerOrderId) : null;
  }

  async initiateRefund(input: Parameters<PaymentProviderAdapter['initiateRefund']>[0]) {
    this.assertSupported(
      'supportsRefunds',
      `The configured payment provider (${this.runtime.provider}) cannot send refunds; pay the customer back directly`
    );
    this.assertClosed();
    try {
      const result = await this.delegate.initiateRefund(input);
      this.recordSuccess();
      return result;
    } catch (error) {
      // A refusal (e.g. insufficient balance for refunds) is a business answer,
      // not an outage — it must not open the breaker and block checkout.
      if (!isPaymentProviderRejection(error)) {
        this.recordFailure();
      }
      throw error;
    }
  }
}

export function resolvePaymentProviderRuntime(runtimeConfig: NodeJS.ProcessEnv = process.env): PaymentProviderRuntime {
  const isTest = runtimeConfig.NODE_ENV === 'test';
  const explicitProvider = runtimeConfig.PAYMENT_PROVIDER?.trim().toLowerCase();
  const testDefault = isTest && !runtimeConfig.RAZORPAY_WEBHOOK_SECRET ? 'noop' : 'razorpay';
  const primary = explicitProvider && explicitProvider.length > 0 ? explicitProvider : testDefault;
  const testImplicitRazorpay = isTest && !explicitProvider;

  if (!explicitProvider && !isTest) {
    return {
      provider: 'unconfigured',
      capabilities: {
        supportsOrderCreation: false,
        supportsRefunds: false,
        supportsWebhookVerification: false
      },
      adapter: new MissingConfigPaymentAdapter(
        'Payment provider is not configured. Set PAYMENT_PROVIDER in Ops config and restart.'
      )
    };
  }

  if (primary === 'noop') {
    return {
      provider: 'noop',
      capabilities: {
        // Simulated locally so a dev checkout can start.
        supportsOrderCreation: true,
        supportsRefunds: false,
        supportsWebhookVerification: false
      },
      adapter: new NoopPaymentAdapter()
    };
  }
  if (primary === 'cod') {
    return {
      provider: 'cod',
      capabilities: {
        supportsOrderCreation: false,
        supportsRefunds: false,
        supportsWebhookVerification: false
      },
      adapter: new CodPaymentAdapter()
    };
  }
  if (primary !== 'razorpay') {
    return {
      provider: 'unconfigured',
      capabilities: {
        supportsOrderCreation: false,
        supportsRefunds: false,
        supportsWebhookVerification: false
      },
      adapter: new MissingConfigPaymentAdapter(
        `Unsupported PAYMENT_PROVIDER: ${primary}. Configure PAYMENT_PROVIDER via Ops config.`
      )
    };
  }

  const keyId = (runtimeConfig.RAZORPAY_KEY_ID ?? '').trim();
  const keySecret = (runtimeConfig.RAZORPAY_KEY_SECRET ?? '').trim();
  const webhookSecret = (runtimeConfig.RAZORPAY_WEBHOOK_SECRET ?? '').trim();
  if ((!keyId || !keySecret || !webhookSecret) && !testImplicitRazorpay) {
    const missing: string[] = [];
    if (!keyId) missing.push('RAZORPAY_KEY_ID');
    if (!keySecret) missing.push('RAZORPAY_KEY_SECRET');
    if (!webhookSecret) missing.push('RAZORPAY_WEBHOOK_SECRET');
    return {
      provider: 'unconfigured',
      capabilities: {
        supportsOrderCreation: false,
        supportsRefunds: false,
        supportsWebhookVerification: false
      },
      adapter: new MissingConfigPaymentAdapter(
        `Payment provider config missing: ${missing.join(', ')}. Configure via Ops UI and restart.`
      )
    };
  }

  return {
    provider: 'razorpay',
    capabilities: {
      supportsOrderCreation: true,
      supportsRefunds: true,
      supportsWebhookVerification: true
    },
    adapter: new RazorpayAdapter(
      keyId,
      keySecret,
      webhookSecret,
      runtimeConfig.RAZORPAY_WEBHOOK_SECRET_OLD ?? undefined
    )
  };
}

export function createPaymentProvider(runtimeConfig: NodeJS.ProcessEnv = process.env): PaymentProviderAdapter {
  const failureThreshold = positiveNumberOr(runtimeConfig.PAYMENT_CB_FAILURE_THRESHOLD, 5);
  const cooldownMs = positiveNumberOr(runtimeConfig.PAYMENT_CB_COOLDOWN_MS, 30_000, { zeroAllowed: true });
  return new CircuitBreakerPaymentAdapter(resolvePaymentProviderRuntime(runtimeConfig), failureThreshold, cooldownMs);
}
