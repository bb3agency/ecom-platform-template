/**
 * Wording and rules for the delivery switch in the ops console. Pure, so what an operator is
 * told before switching is covered by tests.
 */

export interface CourierSetup {
  hasDelhivery: boolean;
  hasShiprocket: boolean;
}

export interface ShippingModeNoticeContent {
  tone: "success" | "info" | "danger";
  title: string;
  body: string;
}

/**
 * Courier notice on the configuration page. A client whose delivery is switched off needs no
 * courier, so it is never reported as misconfigured.
 */
export function resolveShippingModeNotice(
  couriers: CourierSetup,
  deliveryEnabled: boolean,
): ShippingModeNoticeContent {
  const { hasDelhivery, hasShiprocket } = couriers;
  if (!deliveryEnabled) {
    return {
      tone: "info",
      title: "Delivery is switched off for this store",
      body:
        hasDelhivery || hasShiprocket
          ? "New orders never use a courier. These credentials are only used to finish orders placed before the switch."
          : "New orders never use a courier, so no courier credentials are needed.",
    };
  }
  if (hasDelhivery && hasShiprocket) {
    return {
      tone: "success",
      title: "Both couriers are set up",
      body: "Checkout asks Delhivery and Shiprocket for rates and assigns each order to the cheaper one.",
    };
  }
  if (hasDelhivery || hasShiprocket) {
    return {
      tone: "info",
      title: `Only ${hasDelhivery ? "Delhivery" : "Shiprocket"} is set up`,
      body: "Add the other courier's credentials to compare rates on every order.",
    };
  }
  return {
    tone: "danger",
    title: "No courier is set up",
    body: "Shoppers can't get delivery rates at checkout. Add Delhivery or Shiprocket credentials, save, then restart.",
  };
}

/** What changes when the switch is moved to `deliveryEnabled`, one plain sentence each. */
export function deliverySwitchEffects(deliveryEnabled: boolean): string[] {
  if (deliveryEnabled) {
    return [
      "Checkout asks for delivery rates and checks that the pincode can be served.",
      "Cash on delivery and customer returns follow the merchant's own settings again.",
      "New orders go through packing, shipping and delivery. Check that a courier or local delivery is set up first.",
      "Orders placed while delivery was off stay confirmed and are never shipped from here.",
    ];
  }
  return [
    "Checkout has no courier rates, no pincode check and no cash on delivery. Customers pay online.",
    "The owner can set one flat delivery charge in Admin > Settings. It starts at the last saved amount, or nothing.",
    "New orders end at Confirmed. The merchant arranges delivery outside this store.",
    "Customers can review a product once the order is confirmed, but cannot request a return. The merchant can still cancel and refund.",
    "The address is still collected, because it decides the GST on the invoice.",
  ];
}

/**
 * After a failed switch request, decides from a fresh reading whether the change happened anyway:
 * the switch is saved before its audit entry, so a 503 can arrive with delivery already changed.
 * `fresh` is null when the state could not be read either.
 */
export function wasSwitchApplied(target: boolean, fresh: { deliveryEnabled: boolean } | null): boolean {
  return fresh !== null && fresh.deliveryEnabled === target;
}

/** What happens to the orders already in the delivery pipeline. */
export function openDeliveryOrdersNote(count: number): string {
  if (count === 0) return "No delivery orders are open right now.";
  const noun = count === 1 ? "order is" : "orders are";
  const pronoun = count === 1 ? "It keeps" : "They keep";
  return `${count.toLocaleString("en-IN")} delivery ${noun} still open. ${pronoun} shipping as usual whatever the switch says.`;
}
