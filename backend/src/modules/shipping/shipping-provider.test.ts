import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveShippingProviderRuntime, resolveDualShippingRuntime, createShippingAdapterForProvider, withCircuitBreaker } from './shipping-provider';

describe('shipping provider runtime', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns unconfigured adapter when delhivery key is missing', () => {
    vi.stubEnv('SHIPPING_PROVIDER', 'delhivery');
    vi.stubEnv('DELHIVERY_API_KEY', '');
    const runtime = resolveShippingProviderRuntime();
    expect(runtime.provider).toBe('unconfigured');
    expect(runtime.adapter).not.toBeNull();
    expect(runtime.capabilities.supportsCreateShipment).toBe(false);
  });

  it('supports noop shipping provider selection', () => {
    vi.stubEnv('SHIPPING_PROVIDER', 'noop');
    const runtime = resolveShippingProviderRuntime();
    expect(runtime.provider).toBe('noop');
    expect(runtime.adapter).not.toBeNull();
    expect(runtime.capabilities.supportsTracking).toBe(false);
  });

  it('returns unconfigured adapter when shiprocket credentials are missing', () => {
    vi.stubEnv('SHIPPING_PROVIDER', 'shiprocket');
    vi.stubEnv('SHIPROCKET_EMAIL', '');
    vi.stubEnv('SHIPROCKET_PASSWORD', '');
    const runtime = resolveShippingProviderRuntime();
    expect(runtime.provider).toBe('unconfigured');
    expect(runtime.adapter).not.toBeNull();
    expect(runtime.capabilities.supportsCreateShipment).toBe(false);
  });

  it('creates shiprocket adapter when credentials are present', () => {
    vi.stubEnv('SHIPPING_PROVIDER', 'shiprocket');
    vi.stubEnv('SHIPROCKET_EMAIL', 'test@example.com');
    vi.stubEnv('SHIPROCKET_PASSWORD', 'secret123');
    const runtime = resolveShippingProviderRuntime();
    expect(runtime.provider).toBe('shiprocket');
    expect(runtime.adapter).not.toBeNull();
    expect(runtime.capabilities.supportsCreateShipment).toBe(true);
    expect(runtime.capabilities.supportsTracking).toBe(true);
    expect(runtime.capabilities.supportsRateCalculation).toBe(true);
    expect(runtime.capabilities.supportsSchedulePickup).toBe(true);
    expect(runtime.capabilities.supportsGenerateLabel).toBe(true);
  });

  it('returns unconfigured adapter for unknown SHIPPING_PROVIDER value', () => {
    vi.stubEnv('SHIPPING_PROVIDER', 'unknown-courier');
    const runtime = resolveShippingProviderRuntime();
    expect(runtime.provider).toBe('unconfigured');
    expect(runtime.adapter).not.toBeNull();
  });

  it('returns noop adapter when SHIPPING_PROVIDER is missing', () => {
    vi.stubEnv('SHIPPING_PROVIDER', '');
    const runtime = resolveShippingProviderRuntime();
    expect(runtime.provider).toBe('noop');
    expect(runtime.adapter).not.toBeNull();
  });

  it('delhivery adapter reports schedulePickup and generateLabel as supported', () => {
    vi.stubEnv('SHIPPING_PROVIDER', 'delhivery');
    vi.stubEnv('DELHIVERY_API_KEY', 'test-key');
    const runtime = resolveShippingProviderRuntime();
    expect(runtime.capabilities.supportsSchedulePickup).toBe(true);
    expect(runtime.capabilities.supportsGenerateLabel).toBe(true);
  });
});

describe('dual shipping runtime', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns isDual=true when both providers are configured', () => {
    vi.stubEnv('DELHIVERY_API_KEY', 'delhivery-key');
    vi.stubEnv('SHIPROCKET_EMAIL', 'test@example.com');
    vi.stubEnv('SHIPROCKET_PASSWORD', 'secret');
    const dual = resolveDualShippingRuntime();
    expect(dual.isDual).toBe(true);
    expect(dual.delhivery).not.toBeNull();
    expect(dual.shiprocket).not.toBeNull();
    expect(dual.delhivery?.provider).toBe('delhivery');
    expect(dual.shiprocket?.provider).toBe('shiprocket');
  });

  it('returns isDual=false when only delhivery is configured', () => {
    vi.stubEnv('DELHIVERY_API_KEY', 'delhivery-key');
    vi.stubEnv('SHIPROCKET_EMAIL', '');
    vi.stubEnv('SHIPROCKET_PASSWORD', '');
    const dual = resolveDualShippingRuntime();
    expect(dual.isDual).toBe(false);
    expect(dual.delhivery).not.toBeNull();
    expect(dual.shiprocket).toBeNull();
  });

  it('returns isDual=false when only shiprocket is configured', () => {
    vi.stubEnv('DELHIVERY_API_KEY', '');
    vi.stubEnv('SHIPROCKET_EMAIL', 'sr@example.com');
    vi.stubEnv('SHIPROCKET_PASSWORD', 'pass');
    const dual = resolveDualShippingRuntime();
    expect(dual.isDual).toBe(false);
    expect(dual.delhivery).toBeNull();
    expect(dual.shiprocket).not.toBeNull();
  });

  it('returns isDual=false when neither provider is configured', () => {
    vi.stubEnv('DELHIVERY_API_KEY', '');
    vi.stubEnv('SHIPROCKET_EMAIL', '');
    vi.stubEnv('SHIPROCKET_PASSWORD', '');
    const dual = resolveDualShippingRuntime();
    expect(dual.isDual).toBe(false);
    expect(dual.delhivery).toBeNull();
    expect(dual.shiprocket).toBeNull();
  });

  it('createShippingAdapterForProvider returns adapter when credentials present', () => {
    vi.stubEnv('DELHIVERY_API_KEY', 'delhivery-key');
    const adapter = createShippingAdapterForProvider('delhivery');
    expect(adapter).not.toBeNull();
  });

  it('createShippingAdapterForProvider returns null when credentials missing', () => {
    vi.stubEnv('DELHIVERY_API_KEY', '');
    const adapter = createShippingAdapterForProvider('delhivery');
    expect(adapter).toBeNull();
  });

  it('exposes the booking lookup through the circuit breaker for configured couriers', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ Error: 'No such waybill or Order Id found' })
    });
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createShippingAdapterForProvider('delhivery', { DELHIVERY_API_KEY: 'key' });

    expect(typeof adapter?.findShipmentByReference).toBe('function');
    await expect(adapter?.findShipmentByReference?.('ORD-1')).resolves.toMatchObject({ state: 'not_found' });
    vi.unstubAllGlobals();
  });

  it('unconfigured adapters reject the booking lookup instead of answering not_found', async () => {
    const runtime = resolveShippingProviderRuntime({ SHIPPING_PROVIDER: 'delhivery', DELHIVERY_API_KEY: '' });
    await expect(runtime.adapter?.findShipmentByReference?.('ORD-1')).rejects.toMatchObject({ statusCode: 503 });
  });

  // Regression: findShipmentByAwb was added to the Shiprocket adapter but not forwarded
  // through the circuit breaker, which is what callers actually receive. It read as
  // undefined, feature detection took a fully configured Shiprocket account for an
  // unconfigured one, and the admin UI reported "Shiprocket is not configured on this
  // server" while every other Shiprocket call was working.
  it('exposes the AWB lookup through the circuit breaker for configured couriers', () => {
    const adapter = createShippingAdapterForProvider('shiprocket', {
      SHIPROCKET_EMAIL: 'a@b.c',
      SHIPROCKET_PASSWORD: 'pw'
    });

    expect(typeof adapter?.findShipmentByAwb).toBe('function');
  });

  it('unconfigured adapters reject the AWB lookup instead of answering not_found', async () => {
    const runtime = resolveShippingProviderRuntime({
      SHIPPING_PROVIDER: 'shiprocket',
      SHIPROCKET_EMAIL: '',
      SHIPROCKET_PASSWORD: ''
    });
    await expect(runtime.adapter?.findShipmentByAwb?.('AWB-1')).rejects.toMatchObject({
      statusCode: 503
    });
  });

});

describe('Shiprocket sign-in', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const loginsFor = async (accounts: Array<Record<string, string>>) => {
    const fetchMock = vi.fn(async (url: string) => {
      const body = url.endsWith('/auth/login')
        ? { token: 'tok' }
        : { data: { available_courier_companies: [{ courier_company_id: 1, courier_name: 'X', rate: 50 }] } };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    });
    vi.stubGlobal('fetch', fetchMock);
    for (const account of accounts) {
      await createShippingAdapterForProvider('shiprocket', account as NodeJS.ProcessEnv)!.checkServiceability(
        '500001',
        '560001'
      );
    }
    return fetchMock.mock.calls.filter(([url]) => url.endsWith('/auth/login')).length;
  };
  const account = { SHIPROCKET_EMAIL: 'once@example.com', SHIPROCKET_PASSWORD: 'pw' };

  it('happens once for all calls that use the same account', async () => {
    expect(await loginsFor([account, account, account])).toBe(1);
  });

  it('happens again when the saved account changes', async () => {
    const changed = { ...account, SHIPROCKET_EMAIL: 'other@example.com' };
    expect(await loginsFor([changed, { ...changed, SHIPROCKET_PASSWORD: 'new' }])).toBe(2);
  });
});

describe('no-op provider on a live store', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const noop = () => {
    vi.stubEnv('SHIPPING_PROVIDER', '');
    return resolveShippingProviderRuntime().adapter!;
  };
  const rate = { destinationPincode: '500001', originPincode: '560001', totalWeightGrams: 500 };

  it.each(['production', 'staging'])('refuses to quote free delivery in %s', async (env) => {
    vi.stubEnv('NODE_ENV', env);
    await expect(noop().checkServiceability('500001')).resolves.toMatchObject({ serviceable: false });
    await expect(noop().calculateDeliveryRate(rate)).rejects.toMatchObject({
      code: 'PINCODE_NOT_SERVICEABLE',
      message: expect.stringContaining('no courier is configured')
    });
  });

  it.each(['development', 'test'])('still answers in %s', async (env) => {
    vi.stubEnv('NODE_ENV', env);
    await expect(noop().checkServiceability('500001')).resolves.toMatchObject({ serviceable: true });
    await expect(noop().calculateDeliveryRate(rate)).resolves.toMatchObject({ shippingChargePaise: 0 });
  });
});

describe('circuit breaker', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const delhivery = (extra: Record<string, string>) =>
    createShippingAdapterForProvider('delhivery', { DELHIVERY_API_KEY: 'k', ...extra } as NodeJS.ProcessEnv)!;
  const failCalls = async (adapter: ReturnType<typeof delhivery>, times: number) => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => '{}' });
    vi.stubGlobal('fetch', fetchMock);
    for (let i = 0; i < times; i++) {
      await adapter.checkServiceability('500001').catch(() => undefined);
    }
    return fetchMock.mock.calls.length;
  };

  it.each(['', 'abc', '0', '-1'])('falls back to 5 failures / 30 s for the setting "%s"', async (raw) => {
    const adapter = delhivery({ SHIPPING_CB_FAILURE_THRESHOLD: raw, SHIPPING_CB_COOLDOWN_MS: raw });
    expect(await failCalls(adapter, 8)).toBe(5);
  });

  it('keeps asking a courier that refuses single requests: it is not down', async () => {
    const answers = [404, 404, 404, 404, 404, 404, 200].map((status) => ({
      ok: status === 200,
      status,
      text: async () => (status === 200 ? '{"ShipmentData":[{"Shipment":{"Status":{"Status":"In Transit"}}}]}' : '{"error":"no such waybill"}')
    }));
    const fetchMock = vi.fn(async () => answers.shift());
    vi.stubGlobal('fetch', fetchMock);
    const adapter = delhivery({});
    for (let i = 0; i < 6; i++) await expect(adapter.trackShipment(`X${i}`)).rejects.toThrow('404');
    await expect(adapter.trackShipment('AWB-1')).resolves.toMatchObject({ status: expect.stringMatching(/transit/i) });
  });

  it('offers an optional action only when the courier adapter has it', async () => {
    const { NoopShippingAdapter } = await import('./adapters/noop-shipping.adapter');
    const raw = new NoopShippingAdapter() as unknown as Parameters<typeof withCircuitBreaker>[0];
    const wrapped = withCircuitBreaker(raw, {} as NodeJS.ProcessEnv);
    expect(wrapped.schedulePickup).toBeUndefined();
    expect(wrapped.generateLabel).toBeUndefined();
    expect(delhivery({}).schedulePickup).toBeTypeOf('function');
  });

  it('honours a valid setting', async () => {
    expect(await failCalls(delhivery({ SHIPPING_CB_FAILURE_THRESHOLD: '2' }), 5)).toBe(2);
  });
});
