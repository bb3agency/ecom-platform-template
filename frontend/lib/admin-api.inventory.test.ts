import { describe, expect, it } from "vitest";
import { buildInventoryUpdate } from "@/lib/admin-api";

describe("buildInventoryUpdate", () => {
  it("leaves the quantity out when the operator did not change it", () => {
    expect(buildInventoryUpdate({ loadedQuantity: 10, quantity: 10, lowStockThreshold: 3 })).toEqual({
      lowStockThreshold: 3,
    });
  });

  it("sends a changed quantity with the quantity that was on screen", () => {
    expect(buildInventoryUpdate({ loadedQuantity: 10, quantity: 15 })).toEqual({
      quantity: 15,
      expectedQuantity: 10,
    });
  });

  it("sends a change to or from zero", () => {
    expect(buildInventoryUpdate({ loadedQuantity: 0, quantity: 4 })).toEqual({
      quantity: 4,
      expectedQuantity: 0,
    });
    expect(buildInventoryUpdate({ loadedQuantity: 4, quantity: 0 })).toEqual({
      quantity: 0,
      expectedQuantity: 4,
    });
  });

  it("is empty when nothing was entered", () => {
    expect(buildInventoryUpdate({ loadedQuantity: 10 })).toEqual({});
  });
});
