# Delivery-disengaged mode — design

**Status:** BUILT 2026-12-22 (backend-core 0.7.0, frontend-core 0.7.0) (see *As built*). The rest of this page is the original plan, kept for its reasoning; where the two differ, *As built* wins.
**Date:** 2026-12-22 · **Researched against:** backend-core 0.6.2 / frontend-core 0.6.1

---

## As built (backend)

**Owner's own delivery charge (added in 0.10.0, 2026-12-22):** the owner can set one flat amount per order in Admin > Settings while the switch is off, and delivers by their own means. It is added to the online payment, kept on the order (`shippingCharge`) and printed on the invoice, untaxed like every delivery charge. 0 means no charge and no row. Where the text below says "no fee" or "no charge", read "no *courier* charge". A changed amount applies to new checkouts only; a customer already at checkout is shown the new total first. FREE_SHIPPING coupons still cannot be used while off.

**Owner decisions:** prepaid only while off; safe to flip on a live store; reviews open once a no-delivery order is confirmed; customer return requests are refused; the merchant still cancels and refunds from admin.

- **Switch:** `DeliveryModeState` (one row; none = enabled), read through `src/common/reliability/delivery-mode.ts`. Postgres only: no Redis copy, because a stale cache must not outrank the database. A short in-process memo serves display reads; checkouts read fresh. An unreadable state counts as **enabled** and is logged.
- **Ops API:** `GET`/`POST /api/v1/ops/delivery-mode` (OTP action `delivery-mode`, audited, no restart).
- **Each order keeps its mode:** `Order.deliveryEnabled`, fixed when the checkout is prepared, so flipping while a customer pays changes nothing for them. Everything after checkout reads the order, never the switch.
- **New error code `DELIVERY_DISABLED` (409):** COD while off, and any shipping action, forward status or return request on a no-delivery order.
- **FREE_SHIPPING coupons** cannot be applied while off; one left on a cart is ignored rather than used up. Creating them in admin is still allowed.
- **Quiet elsewhere:** no dispatch promise in email or SMS, no delivery row on the invoice unless the owner's own charge applied, no reconciliation issue, not counted as waiting to ship.
- **Not in code:** the WhatsApp `order_confirmed` text is approved by Meta. Reword it there before switching a store off.

---

## The idea

A platform-level on/off switch, set **only from the ops console** (the agency's control plane, never the merchant's admin), that disengages the delivery layer for a client entirely.

With it **off**, the product ends at payment and order confirmation:

```
Cart → Checkout → Payment → CONFIRMED.   Full stop.
```

No delivery fee, no pincode serviceability gate, no courier integration, no `Shipment` rows, no tracking, and **no fulfilment lifecycle on our side at all**. The merchant handles delivery by whatever means they already use, outside the product.

This serves clients who want a storefront and a payment rail and nothing else.

> **Framing note.** An earlier draft of this plan assumed "delivery off, but the merchant marks fulfilment manually in the admin console". Truncating the lifecycle at `CONFIRMED` instead is materially simpler and is what this document describes. The difference is not cosmetic — see *What truncating buys us*.

---

## Why the switch belongs in ops

No new concept is needed. The ops/admin split already **is** the developer/merchant boundary — `CLAUDE.md`: *"Merchant operations stay on `/api/v1/admin/*`. Platform controls stay on `/api/v1/ops/*`."* Ops is behind Basic Auth + OTP and is the agency's console. "Ops-only" already means "developer-only".

Historical note: `ShippingProvider` was once `DELHIVERY | SHIPROCKET | SELF`. Migration `20260710090000_add_local_delivery` (core 0.1.68) recreated the enum as `DELHIVERY | SHIPROCKET | LOCAL`, dropping `SELF` on the grounds that it *"was never written by any code path"*. The concept was reserved, never implemented, and reclaimed.

---

## What truncating at CONFIRMED buys us

Each of these was a real obstacle under the "manual fulfilment" framing and **disappears** when the lifecycle simply ends:

| Obstacle | Why it disappears |
|---|---|
| The 0.5.6 manual-status guard (`orders.service.ts:3553-3583`) | Nothing ever attempts `SHIPPED`/`OUT_FOR_DELIVERY`/`DELIVERED`, so the guard blocking them is simply correct. **No change needed** — and no risk of re-opening the incident it closed for clients who *do* have delivery. |
| `selectedShippingProvider === 'LOCAL'` being load-bearing in ~7 places | We are not reusing the LOCAL path, so none of them need to learn a third mode. |
| `null` provider reading as "courier" | Only matters if something tries to advance the order. Nothing does. |
| Reusing LOCAL and inheriting its pincode whitelist, per-pincode fee and cart-splitting | Not reused. |
| Whether the merchant needs a `SHIPPED` stage | Moot. |
| `ORDER_SHIPPED_WITHOUT_SHIPMENT` reconciliation false positives (`reconciliation.worker.ts:252-261`) | Fires only on orders reaching `SHIPPED`. None will. |
| `SHIPMENT_TERMINAL_STATE_MISMATCH` | Requires a `Shipment` row to exist. None will. |

---

## What is already free

Verified in the code, not assumed:

- **The money path.** `shippingCharge = 0` is an already-exercised state — the `FREE_SHIPPING` coupon and noop mode both produce it end to end. Shipping is untaxed by merchant policy (`cart.service.ts:688-692`; the invoice prints it as a separate untaxed row, `invoice-pdf.ts:425`), so there is no tax recomputation. The WhatsApp notification surcharge self-disables at `<= 0` (`notification-surcharge.ts:34-39`). Every schema accepts `0`. Nothing divides by it.
- **`Shipment` rows are optional.** Every reader is `?? null`-tolerant. Invoices never read `Shipment` at all. Analytics guards its divisor. Only `GET /shipping/track/:awb` 404s, and the admin shipments screens go empty.
- **Serviceability funnels through one function.** All three hard gates — cart, order create, prepare-checkout — go through `cartService.checkPincodeServiceability` (`cart.service.ts:575`). One early return neutralises all three. The rate-selection throw at `cart.service.ts:910` is a separate site.
- **Adding a flag to `/store/config` is well-trodden.** `galleryEnabled`, `returnsEnabled`, `couponsEnabled` are identical-shaped precedents; ~4 lines in `lib/storefront-settings.ts`.

---

## The one open decision: COD (decided: prepaid only)

**COD cash is marked collected when an order reaches `DELIVERED`** — `orders.service.ts:3574-3598`, *"Local COD marked DELIVERED = cash collected at the doorstep — capture the payment"*, and the courier-webhook equivalent in `shipping.worker.ts`.

If the lifecycle ends at `CONFIRMED`, **a COD order's payment is never captured.** The payment row stays uncaptured forever and every revenue figure keyed off captured payments under-reports.

Two coherent resolutions — a business decision, not a technical one:

1. **Prepaid-only in this mode.** Hide COD at checkout when the switch is off. Arguably correct: a client not touching fulfilment is probably not handling doorstep cash either.
2. **Keep COD, add a "Mark payment collected" action** to the admin order view. Small surface; the merchant asserts a fact they actually know.

**This decision gates the design.** Option 1 makes the checkout work smaller; option 2 adds an admin action and an audit row.

Either way: `lib/checkout-submit.ts:232` currently blocks COD submission until a delivery quote exists (*"Delivery charge unavailable for COD"*). If COD survives in this mode, that branch **must** be neutralised or the Place Order button is permanently disabled.

---

## How to implement the switch

**Not the noop adapter.** It fails open — `noop-shipping.adapter.ts:28-34` reports every pincode serviceable at ₹0 — *and* it is selected by the **absence of credentials** (`shipping-provider.ts:355-396`), so a revoked or mistyped Shiprocket password silently becomes "delivery off, free shipping" with no audit trail. It also throws 503 on `createShipment`/`trackShipment`/`cancelShipment`. Credential-absence is not a sound switch for a paid product feature; the state must be explicit and audited.

**Not an ops env key.** Every shipping key in `ops-config-contract.ts` is `requiresRestart: true`, and `applyOpsConfigRuntimeOverlay` only writes `process.env` at boot (`ops-config-runtime.ts:60`). A flip would need the API and both worker containers restarted, with a window where they disagree.

**Copy the maintenance / load-shed pattern** — the cleanest platform-level switch in the codebase:

1. Durable singleton row (cf. `MaintenanceState`, `schema.prisma:1076-1088`, including `setByOpsUserId` and `reason`).
2. Ops-only write behind `opsPermissionGuard('ops:write')` + OTP challenge + mandatory reason, registered in the endpoint policy registry and audited (cf. `POST /ops/load-shed`, `ops.routes.ts:1331-1380`).
3. Read path: Postgres is truth, Redis is cache, short in-process memo — **no restart**, and readable from workers that have no request context (`common/reliability/maintenance-state.ts`).
4. Surfaced to the storefront via `/store/config`.

**Per-order stamp — conditional.** If the switch is set once at onboarding and never flipped on a live store, a global read is enough and a column would be overkill. If it may ever be flipped **off** while parcels are in flight, stamp the mode on the order at creation so in-flight orders keep their own fulfilment behaviour. Decide this when the first client needs it.

**Fail open, not closed.** `FAIL_CLOSED_CONFIG` in `lib/storefront-settings.ts` yields `false` for every flag when `/store/config` is unreachable. For `deliveryEnabled` that would silently turn delivery *off* on a config hiccup — a revenue and fulfilment bug. `authChallenge` is the existing precedent for an explicit fail-open exception (`storefront-settings.ts:95-98`).

---

## Work inventory

**Backend (core — propagates)**
- The switch: table, ops route with OTP + reason + audit, cached reader.
- One early return in `checkPincodeServiceability`; handle `cart.service.ts:910`.
- Skip quoting in `getDeliveryRates` / `computeShippingChargeForCart`; persist `shippingCharge = 0`.
- `/store/config` carries `deliveryEnabled`.
- COD capture resolution (see above).

**Frontend (core — propagates)**
- `CheckoutForm.tsx` — the largest single piece. The shipping line is a five-way nested ternary woven into the Order Total block (`:1114-1125`), plus the quote effect (`:265-340`), the serviceability gate at submit (`:597-601`), and the submit state machine (`lib/checkout-submit.ts:196-240`).
- `lib/storefront-settings.ts` — the flag, with the fail-open exception.
- Hide the dead surfaces: admin **Shipments** nav (`admin-nav-config.ts:61-68`), the **Shipping** and **Local Delivery** settings pages (`app/(admin)/admin/settings/layout.tsx:15-25`), the fulfilment panel, and the required product **Weight (g)** field (`AdminProductEditor.tsx:519-526`) whose only stated purpose is the AWB and piece-rate fallback.
- `components/ops/OpsShippingModeNotice.tsx` — currently renders a red *"No courier is set up / Shoppers can't get delivery rates at checkout"* whenever credentials are absent. Our own console would flag every delivery-off client as misconfigured.

**Per-client theme (hand-repeat, never synced)**
- Cart: `"Shipping — Calculated at checkout"` row (`CartWorkspace.tsx:356-359`), `"🚚 Fast Delivery"` badge (`:419`).
- **Account order detail: `shippingCharge > 0 ? formatPrice(...) : "Free"`** (`app/(account)/orders/[id]/page.tsx:462-465`). A store that does no delivery telling every customer their shipping was *free* is the worst artefact in the set. Must become **absent**, not zero.
- Address-book labels and the 6-digit-pincode validation framed as "Shipping Details".
- The `/shipping` policy route and the delivery FAQ answers.

**Degrades cleanly with no work:** the tracking card (already gated on `shipment?.awb`), the local-delivery blocking notice, the courier action buttons (already gated on `fulfilmentActive`), the estimated-days line and the tax breakup.

---

## Estimate

A focused release rather than a wave — **days, not weeks** — assuming the COD question is answered first. Checkout is the bulk of it. Most of the work is core and propagates; the per-client theme work is small but permanent and must not be skipped on any client, because the "Free" shipping row is customer-visible.

---

## Open questions (1 and 2 answered, see *As built*; 3 left open)

1. **COD or prepaid-only** for delivery-disengaged clients? *(gates the design)*
2. Does the switch ever flip on a **live** store, or is it set at onboarding? *(decides whether the per-order stamp is needed)*
3. Should the `FREE_SHIPPING` coupon type be hidden in admin for these clients? It becomes a no-op coupon that is still creatable.
