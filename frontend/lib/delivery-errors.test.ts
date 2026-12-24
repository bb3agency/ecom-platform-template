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

describe("the reason behind a failed order action (K6-2)", () => {
  const SORRY = "Something went wrong";

  it("tells the merchant why the courier refused", () => {
    const text = "Shiprocket rejected the request (HTTP 404): AWB not found";
    expect(getAdminOrderErrorMessage(new ApiError("INTERNAL_ERROR", text, 422))).toBe(text);
    expect(getAdminOrderErrorMessage(new ApiError("INTERNAL_ERROR", "Delhivery adapter is not configured", 501))).toBe(
      "Delhivery adapter is not configured",
    );
  });

  it("names a missing courier set-up and a refused status change", () => {
    const setup = "No shipping provider configured";
    expect(getAdminOrderErrorMessage(new ApiError("CONFIG_NOT_READY", setup, 503))).toBe(setup);
    const cancelled = "Cannot attach an AWB to a cancelled order.";
    expect(getAdminOrderErrorMessage(new ApiError("INVALID_STATUS_TRANSITION", cancelled, 409))).toBe(cancelled);
    expect(getAdminOrderErrorMessage(new ApiError("INVALID_STATUS_TRANSITION", "", 409))).toBe(
      "This status change is not allowed right now.",
    );
  });

  it("says that the courier cannot be reached for the moment, but not what a busy database answered (F7)", () => {
    const answer = (text: string, hintKey: string) =>
      getAdminOrderErrorMessage(new ApiError("INTERNAL_ERROR", text, 503, { kind: "x", hintKey }));
    const unavailable = "Shipping provider temporarily unavailable";
    expect(answer(unavailable, "request_failed")).toBe(unavailable);
    expect(answer("Too many requests at the same moment. Please try again.", "database_busy")).toContain(SORRY);
  });

  it("keeps a server fault general, and courier details away from customers", () => {
    expect(getAdminOrderErrorMessage(new ApiError("INTERNAL_ERROR", "relation x does not exist", 500))).toContain(SORRY);
    expect(getApiErrorMessage(new ApiError("INTERNAL_ERROR", "Shiprocket: AWB not found", 422))).toContain(SORRY);
  });
});
