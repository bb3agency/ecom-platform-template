import { describe, expect, it } from "vitest";

import { resolveOrderFulfilment, type FulfilmentOrder } from "./order-fulfilment";

const order = (patch: Partial<FulfilmentOrder> = {}): FulfilmentOrder => ({
  status: "CONFIRMED",
  canShipNow: true,
  shipment: null,
  ...patch,
});

describe("resolveOrderFulfilment", () => {
  it("offers shipping and cancel on a confirmed courier order", () => {
    expect(resolveOrderFulfilment(order())).toMatchObject({
      deliveryOff: false,
      fulfilmentActive: true,
      canShip: true,
      canCancel: true,
    });
  });

  it("offers only cancel on an order placed while delivery was off, whatever else it carries", () => {
    const result = resolveOrderFulfilment(
      order({
        deliveryEnabled: false,
        isLocalDelivery: true,
        shipmentBookingError: "stale",
      }),
    );
    expect(result).toMatchObject({
      deliveryOff: true,
      isLocal: false,
      fulfilmentActive: false,
      canRebookCancelled: false,
      canShip: false,
      canSync: false,
      bookingFailed: false,
      shippedWithoutAwb: false,
      canCancel: true,
    });
  });

  it("offers nothing on a cancelled delivery-off order", () => {
    expect(resolveOrderFulfilment(order({ deliveryEnabled: false, status: "CANCELLED" }))).toMatchObject({
      orderTerminal: true,
      canCancel: false,
      canShip: false,
    });
  });

  it("lets a courier-cancelled booking be shipped again", () => {
    expect(
      resolveOrderFulfilment(order({ status: "PROCESSING", shipment: { status: "CANCELLED", awb: "A1" } })),
    ).toMatchObject({ fulfilmentActive: false, canRebookCancelled: true, canShip: true, canSync: false });
  });

  it("treats a delivered shipment as delivered while the order still lags, but keeps sync", () => {
    expect(
      resolveOrderFulfilment(order({ status: "SHIPPED", shipment: { status: "DELIVERED", awb: "A1" } })),
    ).toMatchObject({ delivered: true, canCancel: false, canShip: false, canSync: true });
  });

  it("offers nothing before the order has loaded", () => {
    expect(resolveOrderFulfilment(null)).toMatchObject({ deliveryOff: false, canShip: false, canCancel: false });
  });
});
