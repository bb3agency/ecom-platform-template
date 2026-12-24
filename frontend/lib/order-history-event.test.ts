import { describe, expect, it } from "vitest";

import { cleanHistoryNote, describeHistoryEvent } from "./order-history-event";

describe("describeHistoryEvent", () => {
  it("reads a status change as the status it moved to", () => {
    expect(describeHistoryEvent({ fromStatus: "SHIPPED", toStatus: "CANCELLED", note: "Shipment status changed to CANCELED" }))
      .toMatchObject({ kind: "status", label: "Cancelled" });
  });

  it("never shows a refund row as 'Shipped' — legacy rows written under the pre-cancel status", () => {
    const view = describeHistoryEvent({
      fromStatus: "SHIPPED",
      toStatus: "SHIPPED",
      note: "Refund initiated (108572 paise) by shipping_webhook",
    });
    expect(view).toEqual({ kind: "refund-attempted", label: "Refund attempted", note: "Refund initiated (₹1,085.72)" });
  });

  it("labels the new refund notes by what happened to the money", () => {
    const row = (note: string) => describeHistoryEvent({ fromStatus: "CANCELLED", toStatus: "CANCELLED", note });
    expect(row("Refund sent to provider (500 paise) — ref rfnd_1").label).toBe("Refund started");
    expect(row("Refund failed (500 paise): Low balance. Retrying automatically for up to 3 days.").kind).toBe("refund-failed");
    expect(row("Refund failed at provider (500 paise) — ref rfnd_1. Retrying automatically.").kind).toBe("refund-failed");
    expect(row("Refund still owed (500 paise) — automatic retries stopped").kind).toBe("refund-owed");
    expect(row("Refund paid outside the gateway (500 paise) by upi — ref UTR1 [admin:abc-123]")).toEqual({
      kind: "refund-done",
      label: "Refund paid by hand",
      note: "Refund paid outside the gateway (₹5) by UPI — ref UTR1",
    });
    expect(row("Stock not returned: the items may already have been handed over.").label).toBe("Stock not returned");
    expect(row("Refund not sent (500 paise). Check the payment in Razorpay.").label).toBe("Refund not sent");
    expect(row("Duplicate payment refund processed (500 paise) — payment pay_2, ref rfnd_2.")).toMatchObject({
      kind: "refund-done",
      label: "Duplicate payment refunded",
    });
    expect(row("Duplicate payment refund failed at provider (500 paise)").kind).toBe("refund-failed");
    expect(row("Razorpay Dashboard refund failed (500 paise) — ref rfnd_3.")).toMatchObject({
      kind: "refund-failed",
      label: "Dashboard refund failed",
    });
    expect(row("Refund retry requested (500 paise) [admin:abc-123]")).toMatchObject({
      kind: "refund-retry",
      note: "Refund retry requested (₹5)",
    });
  });

  it("reads a full refund on a shipped or delivered order as Refunded, not as its status (JREF-9)", () => {
    for (const status of ["SHIPPED", "DELIVERED"]) {
      expect(describeHistoryEvent({ fromStatus: status, toStatus: status, note: "Refund processed (500 paise)" })).toEqual({
        kind: "refund-done",
        label: "Refunded",
        note: "Refund processed (₹5)",
      });
    }
    expect(
      describeHistoryEvent({ fromStatus: "DELIVERED", toStatus: "DELIVERED", note: "Partial refund processed (500 paise)" }),
    ).toMatchObject({ kind: "refund-done", label: "Partial refund" });
  });

  it("labels a row by what happened, not by words in the typed reason", () => {
    const note = "Cancelled by admin — Refund failed twice, customer gave up";
    expect(describeHistoryEvent({ fromStatus: "CONFIRMED", toStatus: "CANCELLED", note })).toEqual({
      kind: "status",
      label: "Cancelled",
      note,
    });
    expect(
      describeHistoryEvent({ fromStatus: "CANCELLED", toStatus: "CANCELLED", note: "Refund sent to provider (500 paise) — Refund failed before" }).label,
    ).toBe("Refund started");
  });

  it("keeps the real 'Refund processed' status change as Refunded", () => {
    expect(describeHistoryEvent({ fromStatus: "CANCELLED", toStatus: "REFUNDED", note: "Refund processed (500 paise)" }))
      .toMatchObject({ kind: "status", label: "Refunded" });
  });
});

describe("cleanHistoryNote", () => {
  it("drops the admin audit tag", () => {
    expect(cleanHistoryNote("Cancelled by admin [admin:1f2e]")).toBe("Cancelled by admin");
  });

  it("keeps the reason and note an admin typed", () => {
    for (const note of [
      "Cancelled by admin — Customer asked (twice) by phone",
      "Cancelled by admin — Out of stock: <b>jar</b> & lid (large) by mistake",
      "Cancelled by admin — Wrong address\nCalled by ops",
    ]) {
      expect(cleanHistoryNote(note)).toBe(note);
    }
    expect(cleanHistoryNote("Refund initiated (165000 paise) — Damaged (lid) by courier [admin:1f2e]")).toBe(
      "Refund initiated (₹1,650) — Damaged (lid) by courier",
    );
  });

  it("shows the totals of an item change in rupees (JCON-8, rows already stored)", () => {
    expect(cleanHistoryNote("Items updated by admin — order total 45000 → 35000 paise")).toBe(
      "Items updated by admin — order total ₹450 → ₹350",
    );
  });

  it("leaves no paise in any note the backend has written (JADM-21)", () => {
    for (const note of [
      "Items updated by admin — order total 73500 → 103500 paise [admin:1f2e]",
      "Refund initiated (50000 paise) by admin",
      "Refund initiated (50000 paise). Customer asked",
      "Refund sent to provider (50000 paise) — ref rfnd_1",
      "Refund failed (50000 paise): Low balance. Retrying automatically for up to 3 days.",
      "Refund failed at provider (50000 paise) — ref rfnd_1. Retrying automatically.",
      "Refund still owed (50000 paise) for return request r1 — COD. Refund the customer manually. [admin:1f2e]",
      "Return refund requested for return request r1 (50000 paise) [admin:1f2e]",
      "Refund paid outside the gateway (50000 paise) by upi — ref 123 [admin:1f2e]",
      "Refund not sent (50000 paise). It was requested before the last platform update.",
      "Duplicate payment refund processed (50000 paise) — payment pay_1, ref rfnd_1.",
      "Razorpay Dashboard refund failed (50000 paise) — ref rfnd_1.",
      "Partial refund processed (50000 paise)",
    ]) {
      const shown = cleanHistoryNote(note);
      expect(shown).not.toContain("paise");
      expect(shown).toMatch(/₹(500|735)\b/);
    }
  });
});
