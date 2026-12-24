import { describe, expect, it } from "vitest";

import {
  buildCancelReason,
  CANCEL_NOTE_MAX_LENGTH,
  CANCEL_REASONS,
  hasNewAwb,
  resolveOrderFulfilment,
  type FulfilmentOrder,
} from "./order-fulfilment";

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
    ).toMatchObject({
      showCourierSteps: true,
      fulfilmentActive: false,
      canRebookCancelled: true,
      canShip: true,
      canSync: false,
    });
  });

  it("tells why booking again failed while the cancelled parcel is still on the order (S7-4)", () => {
    const refused = { shipmentBookingError: "No weight is saved for Honey", shipment: { status: "CANCELLED", awb: "A1" } };
    const failed = (patch: Partial<FulfilmentOrder>) => resolveOrderFulfilment(order({ ...refused, ...patch })).bookingFailed;
    expect(failed({ status: "SHIPPED" })).toBe(true);
    expect(failed({ status: "SHIPPED", canShipNow: false })).toBe(true);
    expect(failed({ status: "SHIPPED", shipment: { status: "BOOKED", awb: "A2" } })).toBe(false);
    expect(failed({ status: "CANCELLED" })).toBe(false); // Nothing left to ship.
    expect(failed({ status: "SHIPPED", shipmentBookingError: null })).toBe(false);
  });

  it("does not offer to ship a cancelled booking again when the backend would refuse it", () => {
    expect(
      resolveOrderFulfilment(
        order({ status: "PROCESSING", canShipNow: false, shipment: { status: "CANCELLED", awb: "A1" } }),
      ),
    ).toMatchObject({ showCourierSteps: false, canRebookCancelled: false, canShip: false });
  });

  it("shows the courier steps on a normal order and not on a finished one", () => {
    expect(resolveOrderFulfilment(order()).showCourierSteps).toBe(true);
    expect(resolveOrderFulfilment(order({ status: "DELIVERED", canShipNow: false })).showCourierSteps).toBe(false);
    expect(resolveOrderFulfilment(order({ deliveryEnabled: false })).showCourierSteps).toBe(false);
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

describe("hasNewAwb", () => {
  it("is not satisfied by the cancelled booking that is being replaced", () => {
    expect(hasNewAwb(order({ status: "SHIPPED", shipment: { status: "CANCELLED", awb: "OLD" } }), "OLD")).toBe(false);
    expect(hasNewAwb(order({ status: "SHIPPED", shipment: { status: "BOOKED", awb: "OLD" } }), "OLD")).toBe(false);
    expect(hasNewAwb(order({ status: "SHIPPED", shipment: { status: "BOOKED", awb: "NEW" } }), "OLD")).toBe(true);
  });

  it("needs an AWB, not just the SHIPPED status", () => {
    expect(hasNewAwb(order({ status: "SHIPPED", shipment: null }), null)).toBe(false);
    expect(hasNewAwb(order({ status: "SHIPPED", shipment: { status: "PENDING", awb: null } }), null)).toBe(false);
    expect(hasNewAwb(order({ status: "PROCESSING", shipment: { status: "BOOKED", awb: "NEW" } }), null)).toBe(true);
  });
});

describe("buildCancelReason", () => {
  it("joins the reason and the note, and the longest pair fits the backend's 500 characters", () => {
    expect(buildCancelReason("Other", "  ")).toBe("Other");
    expect(buildCancelReason("Other", " Called twice ")).toBe("Other \u2014 Called twice");
    for (const reason of CANCEL_REASONS) {
      expect(buildCancelReason(reason, "x".repeat(CANCEL_NOTE_MAX_LENGTH)).length).toBeLessThanOrEqual(500);
    }
  });
});
