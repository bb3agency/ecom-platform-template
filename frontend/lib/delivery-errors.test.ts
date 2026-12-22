import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api";
import { getAdminOrderErrorMessage, getReturnRequestErrorMessage } from "./delivery-errors";
import { getApiErrorMessage } from "./error-messages";

const refused = new ApiError("DELIVERY_DISABLED", "internal text that must not be shown", 409);

describe("DELIVERY_DISABLED copy", () => {
  it("tells the customer and the merchant different, useful things", () => {
    expect(getReturnRequestErrorMessage(refused)).toContain("contact the store");
    expect(getAdminOrderErrorMessage(refused)).toContain("cancel or refund");
  });

  it("never shows the server text or the generic failure", () => {
    for (const text of [
      getReturnRequestErrorMessage(refused),
      getAdminOrderErrorMessage(refused),
      getApiErrorMessage(refused),
    ]) {
      expect(text).not.toContain("internal text");
      expect(text).not.toContain("Something went wrong");
    }
  });

  it("shows why a return was refused when the merchant has returns turned off", () => {
    const off = "Returns are currently not accepted by this store. Please contact support for help with your order.";
    expect(getReturnRequestErrorMessage(new ApiError("VALIDATION_ERROR", off, 400))).toBe(off);
  });
});
