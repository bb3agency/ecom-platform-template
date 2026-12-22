import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { ORDER_STATUS_TRANSITIONS, manualNextStatuses } from "./order-state-machine";

const BACKEND_FILE = resolve(__dirname, "../../backend/src/common/orders/order-state-machine.ts");

/** Parse `STATUS: ['A', 'B'],` lines out of the backend transition table. */
function parseBackendTransitions(source: string): Record<string, string[]> {
  const table = source.slice(source.indexOf("ORDER_STATUS_TRANSITIONS"));
  const body = table.slice(table.indexOf("{") + 1, table.indexOf("};"));
  const result: Record<string, string[]> = {};
  for (const match of body.matchAll(/([A-Z_]+):\s*\[([^\]]*)\]/g)) {
    result[match[1]] = [...match[2].matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);
  }
  return result;
}

describe("order state machine mirror", () => {
  it.skipIf(!existsSync(BACKEND_FILE))("matches the backend transition table exactly", () => {
    const backend = parseBackendTransitions(readFileSync(BACKEND_FILE, "utf8"));
    expect(Object.keys(backend).length).toBe(9);
    const frontend = Object.fromEntries(
      Object.entries(ORDER_STATUS_TRANSITIONS).map(([k, v]) => [k, [...v]]),
    );
    expect(frontend).toEqual(backend);
  });
});

describe("manualNextStatuses", () => {
  it("never offers cancel (it has its own dialog) or a payment-less confirm", () => {
    expect(manualNextStatuses("CONFIRMED")).not.toContain("CANCELLED");
    expect(manualNextStatuses("PENDING_PAYMENT")).toEqual(["PAYMENT_FAILED"]);
  });

  it("offers refund only with the refund permission", () => {
    expect(manualNextStatuses("DELIVERED")).toEqual([]);
    expect(manualNextStatuses("DELIVERED", { canRefund: true })).toEqual(["REFUNDED"]);
  });

  it("skips the courier 'shipped' hop for local delivery", () => {
    expect(manualNextStatuses("PROCESSING", { isLocalDelivery: true })).toEqual(["OUT_FOR_DELIVERY"]);
  });

  // On a courier order these stages are facts only the courier knows: SHIPPED comes from
  // booking the shipment, OUT_FOR_DELIVERY and DELIVERED from the courier's webhook or
  // the sync. Offering them as manual moves let an order be marked out for delivery while
  // the parcel was still with the merchant, notifying the customer falsely.
  it("offers no manual fulfilment moves on a courier order", () => {
    expect(manualNextStatuses("PROCESSING")).toEqual([]);
    expect(manualNextStatuses("SHIPPED")).toEqual([]);
    expect(manualNextStatuses("OUT_FOR_DELIVERY")).toEqual([]);
  });

  // ...but local delivery keeps its whole manual path, since nothing else drives it.
  it("keeps the full manual path for local delivery", () => {
    expect(manualNextStatuses("OUT_FOR_DELIVERY", { isLocalDelivery: true })).toEqual(["DELIVERED"]);
  });

  it("returns nothing for terminal or unknown statuses", () => {
    expect(manualNextStatuses("REFUNDED", { canRefund: true })).toEqual([]);
    expect(manualNextStatuses("NOT_A_STATUS")).toEqual([]);
  });

  it("offers only a refund on an order placed while delivery was off", () => {
    expect(manualNextStatuses("CONFIRMED", { deliveryEnabled: false })).toEqual([]);
    expect(manualNextStatuses("CONFIRMED", { deliveryEnabled: false, isLocalDelivery: true })).toEqual([]);
    expect(manualNextStatuses("CONFIRMED", { deliveryEnabled: false, canRefund: true })).toEqual(["REFUNDED"]);
  });
});
