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
 * "Every pincode, free" is only useful in development and tests. On a live store this adapter
 * means there are no courier credentials (lost, or never set because the store only delivers
 * locally), and that answer would sell orders nobody can ship. Local delivery is resolved
 * before any adapter is asked, so both kinds of store get the correct "not deliverable here".
 */
const isLive = () => isProductionLikeEnv(process.env.NODE_ENV);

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
    if (isLive()) {
      return { pincode, serviceable: false, providerPayload: { reason: 'courier-not-configured' } };
    }
    return { pincode, serviceable: true, providerPayload: { reason: 'noop-mock' } };
  }

  async calculateDeliveryRate(_input: DeliveryRateInput): Promise<DeliveryRateResult> {
    if (isLive()) {
      throw new AppError(
        ERROR_CODES.PINCODE_NOT_SERVICEABLE,
        'Delivery is unavailable for this pincode: no courier is configured on this server',
        422
      );
    }
    return { shippingChargePaise: 0, estimatedDays: 3, providerPayload: { reason: 'noop-mock' } };
  }
}
