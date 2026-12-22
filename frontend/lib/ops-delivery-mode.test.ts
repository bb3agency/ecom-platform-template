import { describe, expect, it } from "vitest";

import { OPS_NAV_ITEMS } from "@/components/ops/ops-nav-config";
import { OPS_AUDIT_ACTION_TYPES } from "@/lib/ops-client-api";
import { auditActionLabel } from "@/lib/ops-status-maps";
import { deliverySwitchEffects, openDeliveryOrdersNote, resolveShippingModeNotice, wasSwitchApplied } from "./ops-delivery-mode";

const none = { hasDelhivery: false, hasShiprocket: false };

describe("resolveShippingModeNotice", () => {
  it("warns about a missing courier only when the store delivers", () => {
    expect(resolveShippingModeNotice(none, true)).toMatchObject({ tone: "danger", title: "No courier is set up" });
    expect(resolveShippingModeNotice(none, false).tone).toBe("info");
  });

  it("explains leftover courier credentials while delivery is off", () => {
    expect(resolveShippingModeNotice({ ...none, hasDelhivery: true }, false).body).toContain("before the switch");
  });

  it("keeps the courier wording while delivery is on", () => {
    expect(resolveShippingModeNotice({ hasDelhivery: true, hasShiprocket: true }, true).tone).toBe("success");
    expect(resolveShippingModeNotice({ ...none, hasShiprocket: true }, true).title).toBe("Only Shiprocket is set up");
  });
});

describe("delivery switch wording", () => {
  it("names every consequence of switching off", () => {
    const text = deliverySwitchEffects(false).join(" ");
    for (const word of [/pay online/, /Confirmed/, /return/, /review/, /GST/, /cash on delivery/]) {
      expect(text).toMatch(word);
    }
  });

  it("counts open orders in plain words", () => {
    expect(openDeliveryOrdersNote(0)).toBe("No delivery orders are open right now.");
    expect(openDeliveryOrdersNote(1)).toContain("1 delivery order is still open. It keeps");
    expect(openDeliveryOrdersNote(12)).toContain("12 delivery orders are still open. They keep");
  });
});

describe("wasSwitchApplied", () => {
  it("recognises a change that was saved although the request failed", () => {
    expect(wasSwitchApplied(false, { deliveryEnabled: false })).toBe(true);
    expect(wasSwitchApplied(false, { deliveryEnabled: true })).toBe(false);
    expect(wasSwitchApplied(false, null)).toBe(false);
  });
});

describe("ops console wiring", () => {
  it("has a nav entry and a readable audit label for the switch", () => {
    expect(OPS_NAV_ITEMS.map((item) => item.href)).toContain("/ops/delivery-mode");
    expect(OPS_AUDIT_ACTION_TYPES).toContain("DELIVERY_MODE_CHANGE");
    expect(auditActionLabel("DELIVERY_MODE_CHANGE")).toBe("Delivery switched on or off");
  });
});
