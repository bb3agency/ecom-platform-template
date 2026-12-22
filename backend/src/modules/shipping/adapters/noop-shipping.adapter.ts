import {
  CreateShipmentInput,
  CreateShipmentResult,
  DeliveryRateInput,
  DeliveryRateResult,
  ServiceabilityResult,
  ShippingProviderAdapter,
  TrackShipmentResult
} from '@common/interfaces/shipping-provider.interface';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { isProductionLikeEnv } from '@common/security/webhook-allowlist';

const NOOP_MSG = 'No-op shipping provider is enabled; live shipping actions are disabled';

/**
 * Quoting "every pincode, free" is only useful in development and tests. On a live store the
 * no-op adapter means the courier credentials are missing, and the same answer would sell
 * orders nobody can ship at zero delivery charge. Local delivery and "delivery switched off"
 * are resolved before any adapter is asked, so they are not affected.
 */
function assertNotLive(): void {
  if (isProductionLikeEnv(process.env.NODE_ENV)) {
    throw new AppError(
      ERROR_CODES.CONFIG_NOT_READY,
      'Courier delivery is not configured on this server. Add the courier credentials in Ops config and restart.',
      503
    );
  }
}

export class NoopShippingAdapter implements ShippingProviderAdapter {
  async createShipment(_input: CreateShipmentInput): Promise<CreateShipmentResult> {
    throw new AppError(ERROR_CODES.INTERNAL_ERROR, NOOP_MSG, 503);
  }

  async trackShipment(_awbNumber: string): Promise<TrackShipmentResult> {
    throw new AppError(ERROR_CODES.INTERNAL_ERROR, NOOP_MSG, 503);
  }

  async cancelShipment(_awbNumber: string): Promise<{ cancelled: boolean; providerPayload: Record<string, unknown> }> {
    throw new AppError(ERROR_CODES.INTERNAL_ERROR, NOOP_MSG, 503);
  }

  async checkServiceability(pincode: string, _originPincode?: string): Promise<ServiceabilityResult> {
    assertNotLive();
    return { pincode, serviceable: true, providerPayload: { reason: 'noop-mock' } };
  }

  async calculateDeliveryRate(_input: DeliveryRateInput): Promise<DeliveryRateResult> {
    assertNotLive();
    return { shippingChargePaise: 0, estimatedDays: 3, providerPayload: { reason: 'noop-mock' } };
  }
}
