/** Limits of PATCH /admin/orders/:id/items. The API cannot remove a line. */
const MIN_QUANTITY = 1;
const MAX_QUANTITY = 10_000;

export interface OrderItemEditPlan {
  updates: Array<{ orderItemId: string; quantity: number }>;
  /** Message per order item id. Nothing may be saved while this has entries. */
  errors: Record<string, string>;
}

/**
 * Turn the quantity fields into an update. A cleared or zero quantity is an error, not
 * "no change": it used to be skipped while the other lines were saved, so the screen
 * said "updated" for an edit that never happened.
 */
export function planOrderItemEdits(
  items: ReadonlyArray<{ id: string; quantity: number }>,
  quantities: Readonly<Record<string, string>>,
): OrderItemEditPlan {
  const plan: OrderItemEditPlan = { updates: [], errors: {} };
  for (const item of items) {
    const raw = (quantities[item.id] ?? "").trim();
    const quantity = Number(raw);
    if (raw === "") {
      plan.errors[item.id] = "Enter a quantity.";
    } else if (!Number.isInteger(quantity) || quantity < MIN_QUANTITY) {
      plan.errors[item.id] =
        "Must be 1 or more. Items can't be removed from an order here; cancel the order instead.";
    } else if (quantity > MAX_QUANTITY) {
      plan.errors[item.id] = `Must be ${MAX_QUANTITY} or less.`;
    } else if (quantity !== item.quantity) {
      plan.updates.push({ orderItemId: item.id, quantity });
    }
  }
  return plan;
}
