import { describe, expect, it } from "vitest";
import { planOrderItemEdits } from "@/lib/order-item-edits";

const items = [
  { id: "a", quantity: 2 },
  { id: "b", quantity: 1 },
];

describe("planOrderItemEdits", () => {
  it.each(["", "0", "00"])("reports %j instead of dropping it", (value) => {
    const plan = planOrderItemEdits(items, { a: value, b: "3" });
    expect(Object.keys(plan.errors)).toEqual(["a"]);
  });

  it("rejects more than the API accepts", () => {
    expect(planOrderItemEdits(items, { a: "10001", b: "1" }).errors.a).toBeTruthy();
  });

  it("sends only the lines that changed", () => {
    expect(planOrderItemEdits(items, { a: "5", b: "1" })).toEqual({
      updates: [{ orderItemId: "a", quantity: 5 }],
      errors: {},
    });
  });
});
