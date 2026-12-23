import type {
  GenerateLabelResult,
  SchedulePickupOptions,
  SchedulePickupResult,
  ShipmentLookupResult,
  ShippingProviderAdapter
} from '@common/interfaces/shipping-provider.interface';
import { AppError } from '@common/errors/app-error';
import { isCourierAnswer } from '@common/shipping/courier-refusal';
import { ERROR_CODES } from '@common/errors/error-codes';
import DelhiveryAdapter from './adapters/delhivery.adapter';
import ShiprocketAdapter from './adapters/shiprocket.adapter';
import { NoopShippingAdapter } from './adapters/noop-shipping.adapter';

export type ShippingProviderRuntime = {
  provider: 'delhivery' | 'shiprocket' | 'noop' | 'unconfigured';
  capabilities: {
    supportsCreateShipment: boolean;
    supportsTracking: boolean;
    supportsRateCalculation: boolean;
    supportsSchedulePickup: boolean;
    supportsGenerateLabel: boolean;
  };
  adapter: ShippingProviderAdapter | null;
};

class MissingConfigShippingAdapter implements ShippingProviderAdapter {
  constructor(private readonly reason: string) {}

  private fail(): never {
    throw new AppError(ERROR_CODES.CONFIG_NOT_READY, this.reason, 503);
  }

  async createShipment(): Promise<never> {
    this.fail();
  }

  async trackShipment(): Promise<never> {
    this.fail();
  }

  async cancelShipment(): Promise<never> {
    this.fail();
  }

  async checkServiceability(): Promise<never> {
    this.fail();
  }

  async calculateDeliveryRate(): Promise<never> {
    this.fail();
  }

  async schedulePickup(): Promise<never> {
    this.fail();
  }

  async generateLabel(): Promise<never> {
    this.fail();
  }

  async findShipmentByAwb(): Promise<never> {
    this.fail();
  }

  async findShipmentByReference(): Promise<never> {
    this.fail();
  }
}

class CircuitBreakerShippingAdapter implements ShippingProviderAdapter {
  private failures = 0;
  private openUntil = 0;

  constructor(
    private readonly delegate: ShippingProviderAdapter,
    private readonly failureThreshold = 5,
    private readonly cooldownMs = 30_000
  ) {
    const lookup = delegate.findShipmentByReference?.bind(delegate);
    if (lookup) {
      this.findShipmentByReference = async (clientReference: string) => {
        this.assertClosed();
        try {
          const result = await lookup(clientReference);
          this.recordSuccess();
          return result;
        } catch (error) {
          this.recordFailure(error);
          throw error;
        }
      };
    }

    // Every optional adapter method has to be forwarded explicitly here. Adding one to an
    // adapter without doing so leaves it undefined on the wrapper that callers actually
    // receive, and feature detection then reads a fully configured provider as one that
    // cannot do the job — which is exactly how a working Shiprocket account came to
    // report "Shiprocket is not configured on this server".
    const lookupByAwb = delegate.findShipmentByAwb?.bind(delegate);
    if (lookupByAwb) {
      this.findShipmentByAwb = async (awbNumber: string) => {
        this.assertClosed();
        try {
          const result = await lookupByAwb(awbNumber);
          this.recordSuccess();
          return result;
        } catch (error) {
          this.recordFailure(error);
          throw error;
        }
      };
    }

    const schedulePickup = delegate.schedulePickup?.bind(delegate);
    if (schedulePickup) {
      this.schedulePickup = (shipmentId, options) => this.guarded(() => schedulePickup(shipmentId, options));
    }
    const generateLabel = delegate.generateLabel?.bind(delegate);
    if (generateLabel) {
      this.generateLabel = (shipmentId) => this.guarded(() => generateLabel(shipmentId));
    }
  }

  private async guarded<T>(call: () => Promise<T>): Promise<T> {
    this.assertClosed();
    try {
      const result = await call();
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
  }

  private assertClosed(): void {
    if (Date.now() < this.openUntil) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Shipping provider temporarily unavailable', 503);
    }
  }

  private recordSuccess(): void {
    this.failures = 0;
    this.openUntil = 0;
  }

  private recordFailure(error: unknown): void {
    if (isCourierAnswer(error)) {
      this.recordSuccess();
      return;
    }
    this.failures += 1;
    if (this.failures >= this.failureThreshold) {
      this.openUntil = Date.now() + this.cooldownMs;
      this.failures = 0;
    }
  }

  async createShipment(input: Parameters<ShippingProviderAdapter['createShipment']>[0]) {
    this.assertClosed();
    try {
      const result = await this.delegate.createShipment(input);
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
  }

  async trackShipment(awbNumber: string) {
    this.assertClosed();
    try {
      const result = await this.delegate.trackShipment(awbNumber);
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
  }

  async cancelShipment(awbNumber: string) {
    this.assertClosed();
    try {
      const result = await this.delegate.cancelShipment(awbNumber);
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
  }

  async checkServiceability(...args: Parameters<ShippingProviderAdapter['checkServiceability']>) {
    this.assertClosed();
    try {
      const result = await this.delegate.checkServiceability(...args);
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
  }

  async calculateDeliveryRate(input: Parameters<ShippingProviderAdapter['calculateDeliveryRate']>[0]) {
    this.assertClosed();
    try {
      const result = await this.delegate.calculateDeliveryRate(input);
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
  }

  /**
   * Only defined when the delegate supports lookups, so callers can feature-detect
   * with `adapter.findShipmentByReference` exactly as on the raw adapter.
   */
  findShipmentByReference?: (clientReference: string) => Promise<ShipmentLookupResult>;

  /** Same contract as `findShipmentByReference`: present only when the delegate supports it. */
  findShipmentByAwb?: (awbNumber: string) => Promise<ShipmentLookupResult>;

  schedulePickup?: (shipmentId: string, options?: SchedulePickupOptions) => Promise<SchedulePickupResult>;

  generateLabel?: (shipmentId: string) => Promise<GenerateLabelResult>;
}

let shiprocketAdapter: { account: string; adapter: ShiprocketAdapter } | null = null;

/**
 * One Shiprocket adapter per process for the saved account: it holds the sign-in token, so
 * parcels, rate requests and polls share one sign-in. A changed setting gets a new adapter.
 */
function sharedShiprocketAdapter(options: ConstructorParameters<typeof ShiprocketAdapter>[0]): ShiprocketAdapter {
  const account = JSON.stringify(options);
  if (shiprocketAdapter?.account !== account) {
    shiprocketAdapter = { account, adapter: new ShiprocketAdapter(options) };
  }
  return shiprocketAdapter.adapter;
}

export function resolveShippingProviderRuntime(runtimeConfig: NodeJS.ProcessEnv = process.env): ShippingProviderRuntime {
  const explicitProvider = runtimeConfig.SHIPPING_PROVIDER?.trim().toLowerCase();
  const hasExplicitProvider = Boolean(explicitProvider && explicitProvider.length > 0);

  const noopRuntime = (): ShippingProviderRuntime => ({
    provider: 'noop',
    capabilities: {
      supportsCreateShipment: false,
      supportsTracking: false,
      supportsRateCalculation: false,
      supportsSchedulePickup: false,
      supportsGenerateLabel: false
    },
    adapter: new NoopShippingAdapter()
  });

  if (!hasExplicitProvider) {
    return noopRuntime();
  }

  const primary = explicitProvider as string;

  if (primary === 'noop') {
    return noopRuntime();
  }

  if (primary === 'shiprocket') {
    const email = runtimeConfig.SHIPROCKET_EMAIL?.trim();
    const password = runtimeConfig.SHIPROCKET_PASSWORD?.trim();
    if (!email || !password) {
      return {
        provider: 'unconfigured',
        capabilities: {
          supportsCreateShipment: false,
          supportsTracking: false,
          supportsRateCalculation: false,
          supportsSchedulePickup: false,
          supportsGenerateLabel: false
        },
        adapter: new MissingConfigShippingAdapter(
          'Shipping provider config missing: SHIPROCKET_EMAIL/SHIPROCKET_PASSWORD. Configure via Ops UI and restart.'
        )
      };
    }
    const baseUrl = runtimeConfig.SHIPROCKET_BASE_URL?.trim();
    const pickupLocation = runtimeConfig.SHIPROCKET_PICKUP_LOCATION?.trim();
    const adapterOptions = {
      email,
      password,
      ...(baseUrl ? { baseUrl } : {}),
      ...(pickupLocation ? { pickupLocation } : {})
    };
    const adapter = sharedShiprocketAdapter(adapterOptions);
    return {
      provider: 'shiprocket',
      capabilities: {
        supportsCreateShipment: true,
        supportsTracking: true,
        supportsRateCalculation: true,
        supportsSchedulePickup: true,
        supportsGenerateLabel: true
      },
      adapter
    };
  }

  if (primary !== 'delhivery') {
    return {
      provider: 'unconfigured',
      capabilities: {
        supportsCreateShipment: false,
        supportsTracking: false,
        supportsRateCalculation: false,
        supportsSchedulePickup: false,
        supportsGenerateLabel: false
      },
      adapter: new MissingConfigShippingAdapter(
        `Unsupported SHIPPING_PROVIDER: ${primary}. Configure SHIPPING_PROVIDER via Ops config.`
      )
    };
  }

  const apiKey = runtimeConfig.DELHIVERY_API_KEY;
  if (!apiKey) {
    return {
      provider: 'unconfigured',
      capabilities: {
        supportsCreateShipment: false,
        supportsTracking: false,
        supportsRateCalculation: false,
        supportsSchedulePickup: false,
        supportsGenerateLabel: false
      },
      adapter: new MissingConfigShippingAdapter(
        'Shipping provider config missing: DELHIVERY_API_KEY. Configure via Ops UI and restart.'
      )
    };
  }

  const baseUrl = runtimeConfig.DELHIVERY_BASE_URL?.trim();
  const pickupLocationName = runtimeConfig.DELHIVERY_PICKUP_LOCATION?.trim();
  const pickupPincode = runtimeConfig.DELHIVERY_PICKUP_PINCODE?.trim();
  const sellerName = runtimeConfig.DELHIVERY_SELLER_NAME?.trim();
  const sellerAddress = runtimeConfig.DELHIVERY_SELLER_ADDRESS?.trim();
  const sellerPhone = runtimeConfig.DELHIVERY_SELLER_PHONE?.trim();
  const sellerCity = runtimeConfig.DELHIVERY_SELLER_CITY?.trim();
  const sellerState = runtimeConfig.DELHIVERY_SELLER_STATE?.trim();

  const adapter = new DelhiveryAdapter({
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
    ...(pickupLocationName ? { pickupLocationName } : {}),
    ...(pickupPincode ? { pickupPincode } : {}),
    ...(sellerName ? { sellerName } : {}),
    ...(sellerAddress ? { sellerAddress } : {}),
    ...(sellerPhone ? { sellerPhone } : {}),
    ...(sellerCity ? { sellerCity } : {}),
    ...(sellerState ? { sellerState } : {})
  });
  return {
    provider: 'delhivery',
    capabilities: {
      supportsCreateShipment: true,
      supportsTracking: true,
      supportsRateCalculation: true,
      // Delhivery implements schedulePickup via /fm/request/new/ (warehouse-level
      // pickup). Keep this in sync with the adapter so capability reporting is honest.
      supportsSchedulePickup: true,
      supportsGenerateLabel: true
    },
    adapter
  };
}

/** An empty or malformed value falls back: `Number('')` is 0, which would open the breaker at once. */
function positiveNumberOr(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw?.trim());
  return raw?.trim() && Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function withCircuitBreaker(
  adapter: ShippingProviderAdapter,
  runtimeConfig: NodeJS.ProcessEnv
): ShippingProviderAdapter {
  return new CircuitBreakerShippingAdapter(
    adapter,
    positiveNumberOr(runtimeConfig.SHIPPING_CB_FAILURE_THRESHOLD, 5),
    positiveNumberOr(runtimeConfig.SHIPPING_CB_COOLDOWN_MS, 30_000)
  );
}

export function createShippingProvider(runtimeConfig: NodeJS.ProcessEnv = process.env): ShippingProviderAdapter | null {
  const runtime = resolveShippingProviderRuntime(runtimeConfig);
  // noop and unconfigured adapters throw deterministically — wrapping them in a circuit breaker
  // would trip the breaker on config errors, causing misleading "temporarily unavailable" errors.
  if (runtime.provider === 'noop' || runtime.provider === 'unconfigured') {
    return runtime.adapter as ShippingProviderAdapter;
  }
  return withCircuitBreaker(runtime.adapter as ShippingProviderAdapter, runtimeConfig);
}

export type DualShippingRuntime = {
  delhivery: ShippingProviderRuntime | null;
  shiprocket: ShippingProviderRuntime | null;
  /** True when both providers are fully configured. */
  isDual: boolean;
  /** True when at least one provider is configured. */
  hasAny: boolean;
};

export function resolveDualShippingRuntime(runtimeConfig: NodeJS.ProcessEnv = process.env): DualShippingRuntime {
  const hasDelhivery = Boolean(runtimeConfig.DELHIVERY_API_KEY?.trim());
  const hasShiprocket =
    Boolean(runtimeConfig.SHIPROCKET_EMAIL?.trim()) &&
    Boolean(runtimeConfig.SHIPROCKET_PASSWORD?.trim());

  if (!hasDelhivery && !hasShiprocket) {
    return { delhivery: null, shiprocket: null, isDual: false, hasAny: false };
  }

  if (hasDelhivery && hasShiprocket) {
    const delhiveryRuntime = resolveShippingProviderRuntime({ ...runtimeConfig, SHIPPING_PROVIDER: 'delhivery' });
    const shiprocketRuntime = resolveShippingProviderRuntime({ ...runtimeConfig, SHIPPING_PROVIDER: 'shiprocket' });
    const delhivery = delhiveryRuntime.provider === 'unconfigured' ? null : delhiveryRuntime;
    const shiprocket = shiprocketRuntime.provider === 'unconfigured' ? null : shiprocketRuntime;
    const isDual = delhivery !== null && shiprocket !== null;
    return { delhivery, shiprocket, isDual, hasAny: isDual || delhivery !== null || shiprocket !== null };
  }

  const providerKey: 'delhivery' | 'shiprocket' = hasDelhivery ? 'delhivery' : 'shiprocket';
  const single = resolveShippingProviderRuntime({ ...runtimeConfig, SHIPPING_PROVIDER: providerKey });
  const isConfigured = single.provider !== 'unconfigured' && single.provider !== 'noop';
  return {
    delhivery: hasDelhivery && isConfigured ? single : null,
    shiprocket: !hasDelhivery && isConfigured ? single : null,
    isDual: false,
    hasAny: isConfigured
  };
}

export function createShippingAdapterForProvider(
  providerKey: 'delhivery' | 'shiprocket',
  runtimeConfig: NodeJS.ProcessEnv = process.env
): ShippingProviderAdapter | null {
  const runtime = resolveShippingProviderRuntime({ ...runtimeConfig, SHIPPING_PROVIDER: providerKey });
  if (runtime.provider === 'unconfigured' || runtime.provider === 'noop') {
    return null;
  }
  return withCircuitBreaker(runtime.adapter as ShippingProviderAdapter, runtimeConfig);
}
