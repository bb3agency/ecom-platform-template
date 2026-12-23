import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPaymentProviderRejection } from '@common/errors/payment-provider-error';
import { createPaymentProvider, resolvePaymentProviderRuntime } from './payment-provider';

describe('payment provider runtime', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults to razorpay provider runtime', () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');
    vi.stubEnv('RAZORPAY_KEY_ID', 'rzp_key');
    vi.stubEnv('RAZORPAY_KEY_SECRET', 'rzp_secret');
    vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', 'rzp_webhook');
    const runtime = resolvePaymentProviderRuntime();
    expect(runtime.provider).toBe('razorpay');
    expect(runtime.capabilities.supportsOrderCreation).toBe(true);
  });

  it('returns unconfigured runtime when razorpay key id is missing', async () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');
    vi.stubEnv('RAZORPAY_KEY_ID', '');
    vi.stubEnv('RAZORPAY_KEY_SECRET', 'rzp_secret');
    vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', 'rzp_webhook');

    const runtime = resolvePaymentProviderRuntime();
    expect(runtime.provider).toBe('unconfigured');
    await expect(
      runtime.adapter.createOrder({ amount: 100, currency: 'INR', receipt: 'x' })
    ).rejects.toThrow('Payment provider config missing');
  });

  it('returns unconfigured runtime when razorpay key secret is missing', async () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');
    vi.stubEnv('RAZORPAY_KEY_ID', 'rzp_key');
    vi.stubEnv('RAZORPAY_KEY_SECRET', '');
    vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', 'rzp_webhook');

    const runtime = resolvePaymentProviderRuntime();
    expect(runtime.provider).toBe('unconfigured');
    await expect(
      runtime.adapter.createOrder({ amount: 100, currency: 'INR', receipt: 'x' })
    ).rejects.toThrow('Payment provider config missing');
  });

  it('returns unconfigured runtime when razorpay webhook secret is missing', async () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');
    vi.stubEnv('RAZORPAY_KEY_ID', 'rzp_key');
    vi.stubEnv('RAZORPAY_KEY_SECRET', 'rzp_secret');
    vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', '');

    const runtime = resolvePaymentProviderRuntime();
    expect(runtime.provider).toBe('unconfigured');
    await expect(
      runtime.adapter.createOrder({ amount: 100, currency: 'INR', receipt: 'x' })
    ).rejects.toThrow('Payment provider config missing');
  });

  it('supports noop provider selection for local simulation', () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'noop');
    const runtime = resolvePaymentProviderRuntime();
    expect(runtime.provider).toBe('noop');
    expect(runtime.capabilities.supportsWebhookVerification).toBe(false);
  });

  it('returns unconfigured runtime when PAYMENT_PROVIDER is missing', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PAYMENT_PROVIDER', '');
    const runtime = resolvePaymentProviderRuntime();
    expect(runtime.provider).toBe('unconfigured');
    await expect(
      runtime.adapter.createOrder({ amount: 100, currency: 'INR', receipt: 'x' })
    ).rejects.toThrow('Payment provider is not configured');
  });

  it('resolves COD provider with correct capabilities', () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'cod');
    const runtime = resolvePaymentProviderRuntime();
    expect(runtime.provider).toBe('cod');
    expect(runtime.capabilities.supportsOrderCreation).toBe(false);
    expect(runtime.capabilities.supportsWebhookVerification).toBe(false);
    expect(runtime.capabilities.supportsRefunds).toBe(false);
  });
});

describe('capability flags gate behaviour', () => {
  const order = { amount: 100, currency: 'INR', receipt: 'x' };
  const refund = { providerPaymentId: 'pay_1', amount: 100 };

  it('cod: refuses online orders and refunds as rejections, however often they are tried', async () => {
    const provider = createPaymentProvider({
      PAYMENT_PROVIDER: 'cod',
      PAYMENT_CB_FAILURE_THRESHOLD: '1'
    } as NodeJS.ProcessEnv);
    for (let i = 0; i < 3; i += 1) {
      // Still a rejection on the third try: the breaker never opened (that would be a 503).
      expect(isPaymentProviderRejection(await provider.createOrder(order).catch((e: unknown) => e))).toBe(true);
      expect(isPaymentProviderRejection(await provider.initiateRefund(refund).catch((e: unknown) => e))).toBe(true);
    }
  });

  it('noop: simulates an order but refuses the refund because supportsRefunds is false', async () => {
    const provider = createPaymentProvider({ PAYMENT_PROVIDER: 'noop' } as NodeJS.ProcessEnv);
    await expect(provider.createOrder(order)).resolves.toMatchObject({ amount: 100 });
    expect(isPaymentProviderRejection(await provider.initiateRefund(refund).catch((e: unknown) => e))).toBe(true);
  });

  it('unconfigured: keeps its own "configure it in Ops" error, which is retryable', async () => {
    const provider = createPaymentProvider({ NODE_ENV: 'production' } as NodeJS.ProcessEnv);
    await expect(provider.initiateRefund(refund)).rejects.toMatchObject({ statusCode: 503 });
  });
});

describe('circuit breaker and order creation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const razorpayAnswering = (status: number, breaker: Record<string, string | undefined> = {}) => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 'BAD_REQUEST_ERROR', description: 'refused' } }), { status })
    );
    vi.stubGlobal('fetch', fetchMock);
    const provider = createPaymentProvider({
      PAYMENT_PROVIDER: 'razorpay',
      RAZORPAY_KEY_ID: 'rzp_key',
      RAZORPAY_KEY_SECRET: 'rzp_secret',
      RAZORPAY_WEBHOOK_SECRET: 'rzp_webhook',
      PAYMENT_CB_FAILURE_THRESHOLD: '2',
      PAYMENT_CB_COOLDOWN_MS: '60000',
      ...breaker
    } as NodeJS.ProcessEnv);
    const tryOrder = () => provider.createOrder({ amount: 50, currency: 'INR', receipt: 'r' }).catch(() => undefined);
    return { fetchMock, tryOrder };
  };

  it('a refused order leaves online payment open for other customers', async () => {
    const { fetchMock, tryOrder } = razorpayAnswering(400);
    for (let i = 0; i < 4; i += 1) await tryOrder();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each(['', ' ', '3 times', undefined])('with PAYMENT_CB_FAILURE_THRESHOLD=%j one failure does not close online payment', async (threshold) => {
    const { fetchMock, tryOrder } = razorpayAnswering(500, { PAYMENT_CB_FAILURE_THRESHOLD: threshold, PAYMENT_CB_COOLDOWN_MS: '' });
    await tryOrder();
    const callsOfOneTry = fetchMock.mock.calls.length;
    await tryOrder();
    expect(fetchMock).toHaveBeenCalledTimes(callsOfOneTry * 2);
    // The default of 5 failures applies, and the default pause with it.
    for (let i = 0; i < 5; i += 1) await tryOrder();
    expect(fetchMock).toHaveBeenCalledTimes(callsOfOneTry * 5);
  });

  it('a provider outage still opens the breaker', async () => {
    const { fetchMock, tryOrder } = razorpayAnswering(500);
    await tryOrder();
    await tryOrder();
    const callsBeforeOpen = fetchMock.mock.calls.length;
    await tryOrder();
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeOpen);
  });
});

describe('circuit breaker capture listing pass-through', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('exposes listCapturedPayments for Razorpay and forwards to the adapter', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [] }) });
    vi.stubGlobal('fetch', fetchMock);
    const provider = createPaymentProvider({
      PAYMENT_PROVIDER: 'razorpay',
      RAZORPAY_KEY_ID: 'rzp_key',
      RAZORPAY_KEY_SECRET: 'rzp_secret',
      RAZORPAY_WEBHOOK_SECRET: 'rzp_webhook'
    } as NodeJS.ProcessEnv);

    expect(provider.listCapturedPayments).toBeTypeOf('function');
    await expect(
      provider.listCapturedPayments?.({ from: new Date(0), to: new Date(1000), count: 100, skip: 0 })
    ).resolves.toEqual({ items: [], hasMore: false });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/payments?');
  });

  it('refuses to list while the breaker is open', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    const provider = createPaymentProvider({
      PAYMENT_PROVIDER: 'razorpay',
      RAZORPAY_KEY_ID: 'rzp_key',
      RAZORPAY_KEY_SECRET: 'rzp_secret',
      RAZORPAY_WEBHOOK_SECRET: 'rzp_webhook',
      PAYMENT_CB_FAILURE_THRESHOLD: '1',
      PAYMENT_CB_COOLDOWN_MS: '60000'
    } as NodeJS.ProcessEnv);
    // One failed createOrder opens the breaker (threshold 1).
    await expect(provider.createOrder({ amount: 100, currency: 'INR', receipt: 'r' })).rejects.toThrow();

    await expect(
      provider.listCapturedPayments?.({ from: new Date(0), to: new Date(1000), count: 100, skip: 0 })
    ).rejects.toThrow('Payment provider temporarily unavailable');
  });

  it('does not expose listCapturedPayments for providers without a ledger', () => {
    const provider = createPaymentProvider({ PAYMENT_PROVIDER: 'cod' } as NodeJS.ProcessEnv);
    expect(provider.listCapturedPayments).toBeUndefined();
  });
});
