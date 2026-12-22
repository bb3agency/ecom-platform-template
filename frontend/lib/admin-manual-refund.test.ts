import { describe, expect, it } from "vitest";

import { buildManualRefund } from "./admin-manual-refund";

const owed = { amountPaise: 9000, label: "₹90" };
const form = { amount: "90", method: "UPI" as const, reference: " UTR1 " };

describe("buildManualRefund", () => {
  it("sends paise and a trimmed reference", () => {
    expect(buildManualRefund(form, owed)).toEqual({
      ok: true,
      payload: { amountPaise: 9000, method: "UPI", reference: "UTR1" },
    });
    expect(buildManualRefund({ ...form, amount: "49.99" }, owed)).toMatchObject({ payload: { amountPaise: 4999 } });
  });

  it("refuses more than is owed, nothing, and a missing reference", () => {
    expect(buildManualRefund({ ...form, amount: "90.01" }, owed)).toMatchObject({
      ok: false,
      errors: { amount: "Only ₹90 is owed on this order." },
    });
    for (const amount of ["", "0", "abc", "-5"]) {
      expect(buildManualRefund({ ...form, amount }, owed).ok).toBe(false);
    }
    expect(buildManualRefund({ ...form, reference: "  " }, owed)).toMatchObject({
      ok: false,
      errors: { reference: expect.any(String) },
    });
  });
});
