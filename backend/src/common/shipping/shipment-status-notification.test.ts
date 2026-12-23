import { describe, expect, it } from 'vitest';
import type { ShipmentStatus } from '@prisma/client';
import { buildShipmentStatusNotification } from './shipment-status-notification';

const order = {
  id: 'o1',
  orderNumber: 'ORD-1',
  status: 'SHIPPED' as const,
  previousStatus: 'SHIPPED' as const,
  email: 'c@example.com',
  phone: null,
  estimatedDelivery: null,
  trackingUrl: null
};
const inTransitAfter = (previous?: ShipmentStatus, alreadyAnnounced?: boolean) =>
  buildShipmentStatusNotification(order, 'IN_TRANSIT', 'AWB-1', 'In Transit', previous, alreadyAnnounced);

describe('buildShipmentStatusNotification', () => {
  it.each(['BOOKED', 'PICKED_UP'] as const)('says nothing about a parcel that was announced at booking (from %s)', (previous) => {
    expect(inTransitAfter(previous, true)).toBeNull();
  });

  it.each(['BOOKED', 'PICKED_UP'] as const)(
    'announces a parcel nobody announced yet (from %s), under the id the booking uses',
    (previous) => {
      const message = inTransitAfter(previous, false);
      expect(message?.payload.template).toBe('OrderShipped');
      expect(message?.jobId).toBe('shipping:primary:o1:AWB-1:shipped');
    }
  );

  it.each([
    ['yesterday', -1, undefined, ''],
    ['two days from now', 2, 2, 'Estimated delivery in 2 days. ']
  ])('gives the estimate only while it lies ahead: %s (N6-4)', (_label, days, estimatedDays, estimatedDeliveryText) => {
    const estimatedDelivery = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const message = buildShipmentStatusNotification({ ...order, estimatedDelivery }, 'IN_TRANSIT', 'AWB-1', 'In Transit', 'BOOKED', false);
    expect(message?.payload.data).toMatchObject({ estimatedDeliveryText });
    expect(message?.payload.data.estimatedDays).toBe(estimatedDays);
  });

  it('announces it when the caller does not know the previous status', () => {
    expect(inTransitAfter()?.payload.template).toBe('OrderShipped');
  });

  it.each(['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'FAILED_DELIVERY', 'RTO_INITIATED'] as const)(
    'does not announce it a second time when the parcel goes back in transit from %s',
    (previous) => {
      expect(inTransitAfter(previous)).toBeNull();
    }
  );

  it.each(['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const)(
    'sends no %s message for an order that was already delivered before the scan',
    (next) => {
      const tell = (previousStatus: 'SHIPPED' | 'DELIVERED') =>
        buildShipmentStatusNotification({ ...order, status: 'DELIVERED', previousStatus }, next, 'AWB-1', next, 'BOOKED');
      expect(tell('DELIVERED')).toBeNull();
      expect(tell('SHIPPED')).not.toBeNull();
    }
  );
});
