# Frontend Core — Changelog

Semantic versioning (`MAJOR.MINOR.PATCH`). This file is the **propagation instruction set** for the shared storefront/admin/ops core. Per-client **design** (`app/globals.css` tokens, `lib/fonts.ts`, `lib/constants.ts`, `public/`) is NOT part of core and is never changed by these entries. See `../backend/docs/PLATFORM_VERSIONING_AND_SYNC_GUIDE.md`.

- **PATCH** — bug/a11y/perf fix, no prop/contract change.
- **MINOR** — backward-compatible feature (token-styled so it auto-adopts each client's theme; OFF behind a flag where it adds surface area).
- **MAJOR** — breaking change (component API, route contract, or new required design token).

Each entry MUST carry the **Propagation** block.

---

## [Unreleased]

## [0.11.2] - 2026-12-31

### Fixed
- **Delhivery shipping labels opened unstyled, and their Print and Download buttons did nothing.** A label tab inherits the app's content security policy, which has refused inline styles and scripts since 0.6.1. `lib/label-window.ts` now applies the label's CSS as a constructed stylesheet and wires the buttons itself. The policy is unchanged. Shiprocket labels (PDF links) were not affected.

**Propagation:**
- Severity: **HIGH** (labels could not be printed properly) - Layers: frontend core (admin order page)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO.
- 0.11.1 is not released: it is reserved by another open change.
- Rollback: revert the commit.

## [0.11.0] - 2026-12-23

### Fixed - shop
- A payment whose confirmation failed survives a reload and is confirmed with the same key. Checkout compares the cart with the server before ordering and explains a payment window left open.
- Checkout asks once to review a changed delivery charge, keeps the chosen address, offers cash on delivery only when the store does, and is easier to use on phones.
- The cart waits for the sign-in check, says so when it could not be refreshed and offers to try again. A page left open follows a change of account.
- "Try again" on the error page asks the server again. A failed load is no longer shown as an empty shop or a missing product.
- Forms sent before the script has loaded keep what was typed; form errors are read out by screen readers.
- Main address, titles and share picture per page; public product pictures are open to search engines.

### Fixed - admin and ops
- Editors send only what was changed and never save over data that failed to load. Numbers that cannot be read are errors. A retry after a timeout does not create twice.
- Navigation and buttons follow the same permissions as the API.
- Lists keep their filters in the address; an older answer never replaces a newer one; quick date ranges end today.
- Side panels keep the keyboard inside, close on Escape and submit on Enter. The idle warning is shared between tabs; `components/auth/AdminSessionWarning.tsx` is gone.
- An AWB can be attached with the courier that carries the parcel. Return notes are kept until they are saved.

### Changed
- Next.js 16.5.3. `error.tsx` and `next.config.ts` need at least 16.3.
- With an https `NEXT_PUBLIC_IMAGE_CDN_URL`, `next/image` resizes pictures of that host and of the shop itself only; without it every https host works as before.

**Propagation:**
- Severity: **HIGH** - Layers: frontend core (checkout, cart, account scope, admin, ops, sign-in, `components/ui`, `next.config.ts`) and theme
- Migration: NO - Flag: none - Breaking: NO. **Requires backend-core 0.11.0**: merge both in one pull request.
- Design impact: none in core; no new design token.
- **By hand in each client:**
  - `frontend/package.json` + `package-lock.json`: `next` and `eslint-config-next` 16.5.3 (package files are not synced).
  - `frontend/app/robots.ts` and `frontend/app/sitemap.ts` (outside core). `lib/seo.test.ts` fails until robots.ts allows `/api/v1/media/`.
  - `frontend/vitest.config.ts`: include `components/storefront/**/*.test.ts`.
  - Theme: cart page, product, list, category and search pages, order list and order page, settings and addresses, titles, header and mobile menu, gallery, variant buttons, search box and suggestions, account layouts. Copy from the template repo and bring `components/storefront/theme-*.test.ts` and `product-page-reads.test.ts` along; they fail where a page still lacks its edit.
- **Before deploying:** `NEXT_PUBLIC_IMAGE_CDN_URL` is the host the saved product, category and gallery pictures use. 1.1 GB more disk while a deploy builds; the folder above `frontend/` must be writable for the deploy user.
- Rollback: revert the commit together with the backend.

## [0.10.0] - 2026-12-22

### Added
- **Admin > Settings > Delivery charge & order rules** (the name of the Shipping page while delivery is off): the owner sets one delivery charge per order. Checkout shows it as its own row and in the total, and admin order totals show it.
- Checkout says so, and asks for a fresh look at the total, when the charge changes while it is open.
- `lib/delivery-mode.ts`: `isSelfDeliveredOrder`, `showsDeliveryCharge`, `sameDeliveryTerms`, `deliveryTermsChangedMessage` (replaces `deliveryModeChangedMessage`). `lib/checkout-submit.ts`: `haveDeliveryTermsChanged` replaces `hasDeliverySwitchFlipped`.

**Propagation:**
- Severity: **LOW** - Layers: frontend core (checkout, admin settings, admin orders, ops wording)
- Migration: NO - Flag: none - Breaking: NO. Requires backend-core 0.10.0.
- **By hand in each client (theme):** cart summary, account order page, and the terms, privacy and shipping pages need the wording and rows for an owner's own charge. Copy from the template repo.
- Rollback: revert the commit.

## [0.9.1] - 2026-12-22

### Fixed
- Admin > Settings > Store: **the store name can be entered and saved.** It was shown as read-only from the deployment settings while emails, messages and invoices read a saved value that no screen could set. The deployed name is suggested until one is saved.

**Propagation:**
- Severity: **MEDIUM** - Layers: frontend core (admin settings)
- Migration: NO - Flag: none - Breaking: NO.
- Theme files: none.
- Rollback: revert the commit.

## [0.9.0] - 2026-12-22

### Added
- Ops > Queues: jobs that gave up, why, and a safe replay. Ops > Audit log: check integrity. Ops > Merchant admins: edit permissions.

### Changed
- Ops codes are requested for one action and one target. Copy for expired codes is chosen by `hintKey`, never by message text.

**Propagation:**
- Severity: **MEDIUM** - Layers: frontend core (ops console, admin sign-in, permissions)
- Migration: NO - Flag: none - Breaking: NO.
- **Requires backend-core 0.9.0**: merge the backend sync first, or ops actions that need a code fail.
- Theme files: none.
- Rollback: revert the commit together with the backend.

## [0.8.0] - 2026-12-22

### Added
- Admin order page: record a cash on delivery refund, see what is still owed, download credit notes.
- Loading states for the ops, sign-in, checkout and storefront routes.

### Fixed
- Checkout never offers a second payment while the first one is unconfirmed, and keeps items added late.
- Every retry of the same action reuses its idempotency key; a refusal releases it. Image uploads, exports and PDF downloads refresh an expired session instead of failing.
- The guest cart survives login, and an old response never replaces a newer cart.
- A session is kept when a refresh fails for a reason other than an invalid session.
- Admin date presets use the local day. Lists ignore responses that arrive out of order.
- The consoles no longer show a second scrollbar, and notices stack on phones.

**Propagation:**
- Severity: **HIGH** - Layers: frontend core (checkout, cart store, API clients, admin, ops, `components/ui`) and theme
- Migration: NO - Flag: none - Breaking: NO.
- **Requires backend-core 0.8.0**: merge the backend sync first.
- Theme files to carry by hand into each client (not synced): `app/(account)/orders/[id]/page.tsx` (credit notes), the `loading.tsx` files under `app/(storefront)` outside checkout, `components/storefront/ContentPageSkeleton.tsx`.
- Rollback: revert the commit.

## [0.7.0] - 2026-12-22

### Added
- **Ops > Delivery**: shows the current mode, how many delivery orders are still open, and switches it with a one-time code and a reason. After an error it re-reads the real state.
- **Checkout, cart, order pages, admin and dashboard follow the switch.** While off, checkout asks for billing and contact details only, offers online payment only and shows no delivery line. Rules for an existing order follow that order's own `deliveryEnabled`, never the live switch.
- If the switch moves while a customer is at checkout, they must review the new total before paying.

### Fixed
- Finished orders were labelled "To fulfil"; they now read "Confirmed".

**Propagation:**
- Severity: **MEDIUM** (feature) - Layers: frontend core (checkout, admin, ops, `lib/delivery-*`) and theme
- Migration: NO - Flag: none (fails open to delivery ON with an older backend) - Breaking: NO.
- **Requires backend-core 0.7.0**: merge the backend sync first, or Ops > Delivery cannot load.
- Theme files to carry by hand into each client (not synced): `app/(account)/orders/[id]/page.tsx`, `app/(account)/{addresses,dashboard,settings}/page.tsx`, `app/(storefront)/{page,about/page,shipping/page,returns/page,products/[slug]/page}.tsx`, `components/product/{OrderReviewPrompt,ProductReviewsSection}.tsx`, `components/cart/CartWorkspace.tsx`, `components/layout/Footer.tsx`, `components/storefront/home/{FaqSection,CategoryShowcase,HeroSection}.tsx`, `lib/content.ts`. They only matter once the store is switched off, but the order page must be carried before then.
- Rollback: revert the commit.

## [0.6.2] - 2026-12-22

### Security
- **The `/ops` basic-auth gate could be skipped with a request header (introduced in 0.6.1).** The `proxy.ts` matcher exempted any request carrying `purpose: prefetch` or `next-router-prefetch`, which any client can send, so `/ops` pages were served without the prompt. The ops API still required a real ops session. `/ops` is now always matched. Test: `lib/proxy-ops-gate.test.ts`.

### Fixed
- **The strict CSP broke every server-rendered `next/image fill` image in production.** Next emits its positioning as an inline style, the policy refuses it, and hydration does not re-apply it. Measured in Chrome on a production build: home 0/19 images laid out correctly before, 19/19 after; search 0/8 to 8/8; product 14/18 to 18/18. The styles are restated in `components/ui/console-theme.css`, along with framer-motion's initial opacity, Base UI's hidden inputs and Razorpay's injected rules. The policy itself is unchanged. Guard: `lib/csp-guard.test.ts`.

### Changed
- `proxy.ts`, `app/**/loading.tsx` and `app/error.tsx` are now core and sync to clients (theme routes stay excluded).

**Propagation:**
- Severity: **CRITICAL** - Layers: frontend core (proxy, console-theme.css, manifest)
- Migration: NO - Flag: none - Breaking: NO for client code.
- **Requires backend-core 0.6.3 to be merged in the client first**, then dispatch this sync. Check that the PR contains `frontend/proxy.ts`; if it does not, do not merge it: the store would have no CSP.
- **ACTION REQUIRED PER CLIENT BEFORE MERGING:** the storefront theme is not synced, and inline `style=` in it is refused in production only. Convert each client's theme styles first and check a production build, not `next dev`.
- Supersedes 0.6.1. Do not merge a 0.6.1 sync PR.
- Rollback: revert together with 0.6.1.

## [0.6.1] - 2026-12-22

### Fixed
- **Four dead `"use server"` actions were live, publicly invocable POST endpoints - and one of them created orders with no idempotency key.** Next.js registers an action id and a public endpoint for every exported server action, whether or not anything calls it. `actions/checkout.actions.ts` exported `createCheckoutOrderAction`, `initiateCheckoutPaymentAction` and `retryCheckoutPaymentAction` with **zero callers anywhere** (`CheckoutForm` goes through `lib/orders-api` directly). They took `accessToken` as a plain parameter and passed no idempotency key, so `createOrder`'s default minted a fresh UUID per invocation - the duplicate-order guard was nil on that path, and anyone replaying the endpoint with a captured customer token could create N real orders. `placeholderAuthAction`, `placeholderReviewAction` and `revalidateCartAction` were the same pattern with smaller blast radius. All four modules deleted. `actions/ops.actions.ts` is kept: it is `"use server"` + `export {}`, exports no function, and therefore registers no endpoint.
- **The production CSP shipped `script-src 'self' 'unsafe-inline'`.** Only `'unsafe-eval'` was dev-gated; `'unsafe-inline'` was live on both `script-src` and `style-src` in production, while the comment above described the policy as "self + Razorpay checkout script" and CLAUDE.md advertised "Strict CSP (no 'unsafe-inline')" with a 10/10 network-security score. On a site taking payments that defeats the primary XSS mitigation: any injected `<script>` or `onerror=` executes.
  The policy is now **nonce-based**, built per request in `lib/csp.ts` and applied in `proxy.ts` (Next 16's renamed middleware). The nonce is set on both the forwarded request headers - so Next extracts it and stamps its own inline scripts - and the response. The static CSP is removed from `next.config.ts`: two `Content-Security-Policy` headers on one response are intersected by the browser into a policy neither layer intended. No `'unsafe-inline'` anywhere; `object-src 'none'` and `frame-ancestors 'none'` added.
  `'strict-dynamic'` was deliberately **not** used despite the official example: it makes CSP3 browsers ignore the host allowlist, and the Cloudflare Insights beacon is injected by Cloudflare's edge with no trust to inherit, so it would break.
  Thirteen inline `style=` attributes (not the nine first catalogued - four more were in the per-client theme) were replaced with CSS custom properties applied through `element.style.setProperty()`, which is CSSOM mutation and not governed by CSP. New engine helpers `hooks/use-css-vars.ts` and `components/ui/CssVarBox.tsx`, with `.var-*` classes in `components/ui/console-theme.css`. This also fixed a pre-existing bug: `scrollbar-none` was used in five places but only ever supplied `scrollbar-width`, so the WebKit scrollbar was never hidden.
  `next/image` emits its own `style="color:transparent"` that cannot be removed or nonced; handled with an attribute-selector CSS rule plus `'unsafe-hashes'` and the hash of that single declaration. To be clear, `'unsafe-hashes'` permits only that one enumerated declaration - it is not `'unsafe-inline'`.
- **The `Permissions-Policy` header had an unquoted URL, so the browser discarded the whole `payment` allowlist item.** Chrome warned on every page load. Fixed to `payment=(self "https://checkout.razorpay.com")`; Razorpay's payment-request path may have been restricted in production until now.
- Documentation corrected where it contradicted the code: `lib/ops-config-fields.ts` claimed secret-classified keys never have their stored value loaded into the page (they do - deliberate owner policy, now stated accurately), and `MaintenanceBanner` claimed a 60-second poll (it is 10) and that it hides only on `/ops/*` (it also skips `/admin/*`) - in both the component and its duplicate copy in `app/layout.tsx`.

**Propagation:**
- Severity: **CRITICAL** - Layers: frontend core (CSP/proxy, checkout actions, admin console styling, ops config comments)
- Migration: NO - Flag: none - Breaking: NO for client code.
- **Performance change you must accept knowingly: a nonce requires dynamic rendering, so every route is now server-rendered per request.** Next's docs are explicit that static optimisation and ISR are disabled - a prerendered document's inline bootstrap scripts carry no nonce and would be blocked, so the page would load and never hydrate. Measured: ~50 prerendered routes before (homepage, `/about`, `/terms`, `/privacy`, `/login`, `/register` and the entire admin + ops console) and 1-minute ISR on storefront content; zero prerendered routes after. **Data freshness is unchanged** - those pages already fetched with `cache: "no-store"` - so what is lost is the prerendered shell and CDN edge-caching of the document, i.e. a TTFB/LCP and origin-load regression. `experimental.sri` was tested as the static-preserving alternative and does not work: integrity cannot apply to the ~15 inline flight-payload scripts Next emits per document. A per-path split was analysed and rejected - it would have preserved only four hard-coded legal pages, because the homepage renders backend content and the product/category/search routes were never prerendered (there is no `generateStaticParams` anywhere).
- **ACTION REQUIRED PER CLIENT BEFORE MERGING - this one breaks silently.** The CSP is core but the storefront theme is **not** (`components/{product,layout,storefront,marketing}/**`, `app/(storefront)/**`, `app/(account)/**`, the cart page components). Each client owns its own copies, and this template's alone held four inline `style=` attributes. Any inline style left in a client theme **loses its layout in production** once this merges - and `npm run dev` will not reveal it, because the dev policy keeps `'unsafe-inline'` on `style-src`. **Run `grep -rn "style={" ` over each client's theme directories before merging** and convert what it finds using the `.var-*` pattern.
- Rollback: revert the commit. Restores the previous policy and prerendering together.


## [0.6.0] - 2026-12-03

### Added
- **Stock status is derived in one place.** New `lib/inventory-status.ts` (`deriveInventoryStock`, `INVENTORY_STATUS_LABEL`/`_BADGE`, `parseStockInteger`, `STOCK_REASON_CODES`, `composeStockReason`, `stockMovementPresentation`, `stockActorDisplay`, `summarizeVariantThresholds`) and `lib/product-variant-stock.ts` (`isBuyableVariant`, `resolveBuyableVariant`, `maxAddableQuantity`, `isProductBuyable`). The inventory table, the low-stock panel and the dashboard panel previously each decided "out of stock" differently; they now share one rule.
- **Reason codes on stock adjustments.** Single adjust takes a reason code plus an optional note, bulk update takes one per batch, and the composed string is sent as `reason` and rendered in the movement history. Free text alone becomes "fix" on every row and is useless six months later.
- **The adjustment history is now a real movement history.** Each row renders the movement type as a badge, the signed delta with both sign and colour (never colour alone), `before -> after`, the acting admin (`actorLabel`, falling back to `actorType`), the reason, a link to the causing order or return, and the batch id. It is backed by every stock movement rather than a small minority of them.
- **A visible stock filter on the inventory table** (All / Out of stock / Running low) with a clearable state reflected in the URL, so the dashboard's "N variants out of stock" tile lands on a filtered table whose count matches.
- **`Product` and `BreadcrumbList` JSON-LD on the product page** - there was none at all, despite the rules requiring both. One `Offer` per active variant carries its own price and its own `availability`, wrapped in an `AggregateOffer`. New `lib/product-structured-data.ts` and `components/shared/JsonLd.tsx` (payload escaped so merchant copy cannot close the tag).

### Fixed
- **Low Stock Threshold on the product editor was a dead field.** It was initialised to `"10"`, never loaded from the product, and never included in either save payload - so it displayed 10 for every product regardless of the real value, and a merchant who typed 25 saw "Product saved." while nothing changed. It now loads the real per-variant values, shows that they differ rather than inventing a number when they do, and writes only when the merchant actually edited the box.
- **The inventory settings panel could silently switch off store-wide low-stock alerting.** `threshold` started at `0` and the loading skeleton was gated on `!loaded && !error`, so a failed load rendered the form showing 0 with Save enabled - one click set `defaultLowStockThreshold: 0`. A failed load now renders an error with a Retry action and never the editable form, Save is disabled until loaded, and a minimum of 1 is enforced inline.
- **"Stock Quantity *" was marked required while permanently disabled and blank in edit mode.** It now shows the variant's current stock as read-only text with a link to the inventory page, distinguishes "not stocked yet" from "0 on hand", and carries the required marker only on create, where it is labelled Opening Stock.
- **The same variant could show two different statuses on one screen.** The inventory table used `availableQuantity ?? quantity - reserved` while the low-stock panel used `quantity <= 0` and ignored reservations, so a variant with 3 on hand and 3 reserved read "Out of Stock" in the table and "Low Stock" in the panel directly below it. The dashboard panel had the same bug. All three now share `deriveInventoryStock`, and displayed status is no longer derived from `lowStockAlerted`, which is a notification marker and not a stock level.
- **Sold-out variants looked buyable.** Add-to-cart was gated on the product-level `inStock`, which is true if *any* variant has stock, so on a four-size product where only one size was in stock all four rendered as available and picking a sold-out one failed with a server toast. Gating is per selected variant; sold-out options are disabled rather than hidden, with strikethrough, a "Sold out" label and a dashed border so the signal is not colour-only; an initially-selected sold-out variant yields to an available one; and "Only N left" shows when the selected variant is low. The sticky add-to-cart bar is now rendered by the selector so it shares the same selected variant and can never offer a sold-out one.
- **Quantity steppers were not bounded by stock.** The product stepper clamps to the selected variant's available quantity when known (and pulls the displayed number down when switching to a less-stocked variant); the cart stepper learns a per-line ceiling from a refusal and disables "+" at that point with a non-colour-only warning, instead of leaving a number on screen the server rejected.
- **A persisted cart could be incremented on stale lines.** The cart is restored from localStorage before any refresh, so a returning shopper could see and change lines for variants since gone to zero. Persistence is kept, but an `isServerSynced` flag (excluded from persistence) marks the restored cart as non-authoritative: the workspace shows a "checking current prices and availability" notice, dims the lines and refuses mutations until the server sync lands.
- **Stock mutations had no `error.code` branching and no double-submit protection.** They used one generic message, and relied on React `saving` state which the repo documents as insufficient - two clicks in one tick fire two requests with two different idempotency keys, producing duplicate ledger rows. Adjust, bulk update and settings now use `createMutationGate`, reuse one idempotency key across retries of the same request, and branch on `CONFLICT` (concurrent adjustment - refresh and retry) and `VALIDATION_ERROR` (highlight the offending field).
- **Non-numeric stock input was sent as `null`,** producing a raw backend validation error, and in the bulk form a mistyped row was *silently dropped* while reporting "Updated 0 variant(s)". Both validate integers inline per field; a bad row now aborts the submit naming the rows to fix, and nothing is dropped.
- **The dashboard's out-of-stock tile did not filter anything** - the link only reordered panels. It now filters the table (see Added).
- Smaller fixes: the low-stock panel had no stale-response guard despite being re-fired by every inventory mutation, so a slow overlapping response could overwrite a newer one; the "History" button appeared to do nothing because the panel rendered far below, and now scrolls into view and moves focus (honouring `prefers-reduced-motion`); the history panel used the *error* slot to render its "enter a variant ID" prompt, showing red on first interaction; the settings panel never called `notifyAdminDataChanged`, so badges and dashboard counts kept the old threshold until a hard reload; the bulk form gained a panel loading state, an empty state and a proper error notice; a failed row save is now marked on the row.
- Removed `lib/admin-inventory-lookup.ts`, a bounded 10-page scan of the inventory list that existed only because admin product detail did not expose per-variant inventory. Backend core 0.6.0 exposes it, so the editor reads it directly and the "Current stock unavailable" degradation on large catalogues is gone.

**Propagation:**
- Severity: HIGH - Layers: frontend core (admin console, engine `lib`/`types`/`stores`) + per-client storefront theme (see below)
- Migration: NO - Flag: none - Design impact: none (admin console is built from the core console design system; the storefront changes add states, not styling)
- **Requires backend core >= 0.6.0.** `AdminLowStockList` and the dashboard low-stock tile read `{ items, meta }` from `GET /admin/inventory/low-stock`, which backend 0.6.0 changed from a bare array; the product editor reads per-variant `inventory` from admin product detail; the inventory table sends `stock=out|low`. **Merge the backend and frontend sync PRs together** - a client left on frontend 0.6.0 with backend 0.5.8 has a broken low-stock panel.
- **Breaking: NO** for client code, but note `ProductVariant` gains three required fields in `types/product.ts`. `lib/product-adapters.ts` is the only wire boundary and defaults them (absent `inStock` -> `true`, `lowStock` AND-ed with `inStock`, `availableQuantity` kept only when `lowStock`), so a client on a lagging backend and every product-*list* response degrade to the previous product-level gating rather than painting every variant sold out.
- **Per-client follow-up required:** `components/product/**`, `components/cart/CartWorkspace.tsx`, `components/cart/AddToCartButton.tsx` and `app/(storefront)/products/**` are outside `frontendCore` by design - each client owns its storefront look. The engine helpers and the adapter fields sync automatically, but the wiring into each client's own selector, cards, cart page and PDP (including the JSON-LD) must be applied per client. Merging the sync PRs alone will not stop a sold-out variant looking buyable on a client storefront.
- Rollback: revert the commit. If backend 0.6.0 has already merged, the low-stock panel reverts to expecting a bare array and will break until the backend is reverted too - roll both back together.


## [0.5.7] - 2026-11-18

### Fixed
- **The pickup error now leads with the real reason instead of generic copy.** A schedule-pickup rejection rendered as "This status change is not allowed right now." followed by the backend's explanation - a sentence describing an action the operator never took, stapled to the front of the one that mattered. The specific backend reason is now shown on its own, with the generic code copy kept only as a fallback for when the backend gives nothing specific. Pairs with the backend classifying Shiprocket's "Invalid Status for pickup generation" as an explained no-op rather than an internal error.

**Propagation:**
- Severity: NORMAL - Layers: frontend core (admin fulfilment panel)
- Migration: NO - Flag: none - Breaking: NO - Design impact: none (admin console)
- Rollback: revert the commit


## [0.5.6] - 2026-11-18

### Fixed
- **A working Shiprocket account was reported as "not configured on this server".** `findShipmentByAwb` was added to the Shiprocket adapter in 0.5.5 but never forwarded through `CircuitBreakerShippingAdapter`, which is what callers actually receive. It read as `undefined`, and the feature detection behind it took that for an unconfigured provider - so label generation and pickup scheduling blamed the credentials while every other Shiprocket call was working. Optional adapter methods have to be forwarded explicitly in the wrapper's constructor, as `findShipmentByReference` already was.
  Feature detection no longer doubles as a configuration check either: only a null adapter (the factory returns null when the provider is genuinely unconfigured) reports `CONFIG_NOT_READY`; a missing method is a capability gap and is logged, not blamed on credentials.
- **A courier order could be marked "out for delivery" before the courier had picked it up.** 0.5.1 blocked manual SHIPPED/OUT_FOR_DELIVERY/DELIVERED only while the order had no AWB, so attaching one re-opened those buttons. An order was then advanced by hand while the parcel was still with the merchant: the customer was told it was on its way, and the order moved past the point where it can be cancelled.
  On a courier order all three stages are now courier-driven, AWB or not. SHIPPED comes from booking the shipment; OUT_FOR_DELIVERY and DELIVERED come from the courier's webhook or the "Check courier" sync, which is the repair path when an update is missed. Local delivery keeps its full manual path - nothing else drives it.

**Propagation:**
- Severity: HIGH - Layers: backend core (shipping provider wrapper, orders service) + frontend core (order state machine, journey, admin panels)
- Migration: NO - Flag: none - Breaking: NO - Design impact: none (admin console)
- Behaviour change: the admin "Order progress" panel no longer offers Out for delivery / Delivered on courier orders. Operators who relied on those buttons use "Check courier" instead.
- Rollback: revert the commit


## [0.5.5] - 2026-11-18

### Fixed
- **Resolving a manually attached AWB to its Shiprocket shipment id now actually works.** 0.5.4 looked the AWB up through `/orders?search=`, which matches the channel order id and does **not** reliably match an AWB - so for a parcel booked in the Shiprocket dashboard it found nothing, and label generation and pickup scheduling still refused. The lookup now tries the AWB-native `/courier/track/awb/{awb}` first, whose `shipment_track` entries carry Shiprocket's own shipment and order ids (read across every key spelling Shiprocket uses for them), and falls back to the orders search. A miss is logged with the AWB and the provider payload, so a future failure is diagnosable instead of silent.
- **"Shiprocket is not configured" is no longer reported as "could not find this shipment".** Both collapsed into one 422 telling the merchant to go looking in the courier dashboard, when the actual problem was a server-side credential gap. A missing adapter now returns 503 `CONFIG_NOT_READY` naming Ops config; only a genuinely unrecognised AWB returns the 422.

### Added
- **`shiprocketShipmentId` may be supplied when attaching an AWB.** The automatic lookup depends on the courier recognising the AWB; this is the path that cannot fail. The id is shown on the shipment in the Shiprocket dashboard, the admin form exposes it as an optional field, and an operator-supplied value takes precedence over any lookup. The label and pickup errors now point at it.

**Propagation:**
- Severity: NORMAL - Layers: backend core (shipping adapter, orders service/routes/schemas) + frontend core (admin fulfilment panel)
- Migration: NO - Flag: none - Breaking: NO - Design impact: none (admin console)
- Contract change: print-label / schedule-pickup may now return 503 `CONFIG_NOT_READY` where they previously returned 422 for an unconfigured provider.
- Delhivery is unaffected: its label and pickup calls key on the AWB directly.
- Rollback: revert the commit


## [0.5.4] - 2026-11-18

### Fixed
- **A manually attached AWB could not print a label or schedule a pickup.** Both actions are keyed by Shiprocket's own shipment id, not the AWB, so a parcel booked in the courier's dashboard and attached with `attach-awb` (0.5.2) failed with `Shipment does not have a Shiprocket shipment ID`. The merchant got the AWB and the customer got tracking, but the label still had to be printed from the courier dashboard - which is most of the reason for attaching it here in the first place.
  Adds `findShipmentByAwb` to the Shiprocket adapter (`/orders?search=` matches an AWB as well as a channel order id) and uses it in three places: `attach-awb` resolves and stores the shipment id up front, and both `print-label` and `schedule-pickup` resolve it on demand when it is missing and persist it, so shipments attached before this release heal themselves on first use rather than needing to be re-attached.
  The lookup is best effort. A failure never blocks the attach - the AWB and the customer's tracking matter more - and when the id genuinely cannot be found, both actions now say so and point at the courier dashboard instead of reporting a missing internal id the merchant has no way to supply.

**Propagation:**
- Severity: NORMAL - Layers: backend core (shipping adapter + interface, orders service)
- Migration: NO - Flag: none - Breaking: NO - Design impact: none (admin console)
- Delhivery is unaffected: its label and pickup calls key on the AWB directly.
- Rollback: revert the commit


## [0.5.3] - 2026-11-18

### Added
- **Re-book a shipment the courier cancelled.** When a booking is cancelled at the courier - in the courier's own dashboard, or by the courier - the AWB on it is dead, but the order is still a live, paid order the merchant may want to ship again. The dead AWB made the order look finished: `resolveShipActionState` answered "Order is already shipped", the Ship action was disabled, and the worker returned early on any existing AWB. There was no way to re-book from admin at all.
  Re-booking is now allowed from CONFIRMED/PROCESSING/SHIPPED when the shipment is CANCELLED. `adminShipOrder` retires the client reference first (the courier will not reuse a cancelled one), so the new booking goes out as `<orderNumber>-R<n>` - a new courier shipment, because a cancelled booking cannot be revived.
  The worker requires an explicit `rebook` flag on the job to book over a CANCELLED shipment. A cancelled shipment alone is deliberately NOT enough: a replayed or stray `create-shipment` job would otherwise create a brand-new courier shipment for an order whose shipment was cancelled on purpose. Only a human pressing "Ship order" sets it, and the existing be-rel-02 idempotency guarantee is unchanged.
  In admin, a cancelled shipment now explains itself and re-enables Ship order. Pickup and label still require a live AWB and stay disabled.

**Propagation:**
- Severity: NORMAL - Layers: backend core (orders service, shipping worker) + frontend core (admin fulfilment panel)
- Migration: NO - Flag: none - Breaking: NO - Design impact: none (admin console)
- Behaviour change: a CANCELLED shipment no longer makes the order terminal for fulfilment. Pickup/label remain gated on a live AWB.
- Rollback: revert the commit


## [0.5.2] - 2026-11-18

### Fixed
- **A cancelled courier reference made an order permanently unbookable.** Couriers key an order by the client reference we send and refuse to reuse one that has been cancelled — Shiprocket answers a re-book with `HTTP 500 - order is in cancelled state`. Because every retry reused the order number, an order whose booking was cancelled at the courier (in the courier's own dashboard, or by the courier) could never be shipped from admin again. Each abandoned attempt now retires the reference (`Order.shipmentBookingAttempt`) and the next booking goes out as `<orderNumber>-R<n>`, a fresh courier order. Booking, the in-flight lookup and the booking-intent sweep all derive the reference the same way, so recovery still finds what we actually sent.

### Added
- **Attach an AWB booked outside the app** - `POST /admin/orders/:id/attach-awb` (`orders:write`). When booking cannot succeed here, the merchant typically re-creates the parcel in the courier's dashboard and ships it from there; the order then stayed "not booked" forever and the customer never received tracking. This records the AWB, marks the shipment BOOKED, moves the order to SHIPPED, clears any recorded booking failure and sends the customer their tracking. It deliberately does not call the courier - the booking was made under a reference we never issued, so there is nothing of ours to look up. Refused when an AWB already exists, for local delivery orders, and for orders past SHIPPED. Offered in the fulfilment panel only when booking failed or the order was marked shipped by hand.

**Propagation:**
- Severity: NORMAL - Layers: backend core (orders service/routes/schemas, shipping worker, Prisma, admin policy registry) + frontend core (admin fulfilment panel)
- Migration: YES - `20261118120000_order_shipment_booking_attempt` adds one non-null `INTEGER DEFAULT 0` column to `Order`. Additive, no backfill, no downtime.
- Flag: none - Breaking: NO - Design impact: none (admin console)
- Operator note: the attach action trusts the operator's AWB; it is an explicit recovery tool, not a booking path.
- Rollback: revert the commit; the column can stay.


## [0.5.1] - 2026-11-18

### Fixed
- **A courier order could be marked SHIPPED by hand, stranding it with no AWB.** The admin "Order progress" panel let an operator advance a courier order straight to SHIPPED without booking the courier. Nothing books a shipment on that path, and the shipping worker returns early for any order already SHIPPED — so the AWB could never be obtained afterwards, `print-label` kept returning 422, `resolveShipActionState` reported "Order is already shipped" (disabling the Ship action), and the customer received a shipped notification carrying no tracking. The order was stranded with no route back.
  - `adminUpdateOrderStatus` now rejects SHIPPED/OUT_FOR_DELIVERY/DELIVERED (409) for a courier order with no AWB. Local delivery is exempt — manual updates are its only status driver.
  - `resolveShipActionState`, `adminShipOrder` and both worker guards (phase 1 and the phase 3 CAS) now treat SHIPPED-with-no-AWB as **bookable** rather than finished, so orders already stranded recover by pressing "Ship order". The AWB is attached and the status stays SHIPPED — no manual DB edit.
- **Shipment booking failures were invisible to the merchant.** Booking runs in a worker, so a courier rejection (empty Shiprocket wallet, pickup address not activated, route unserviceable) reached only the worker log and an ops email. After 60s the admin panel showed a **green success** message telling the merchant to "check worker logs". The terminal failure is now persisted on the order (`shipmentBookingError` / `shipmentBookingFailedAt`) and rendered as an error with the courier's own words; it is cleared on a successful booking.

**Propagation:**
- Severity: HIGH - Layers: backend core (orders service + schemas, shipping worker, Prisma) + frontend core (admin order panels, order state machine)
- Migration: YES - `20261118000000_order_shipment_booking_failure` adds two nullable columns to `Order` (`shipmentBookingError`, `shipmentBookingFailedAt`). Additive, no backfill, no downtime.
- Flag: none - Breaking: NO - Design impact: none (admin console)
- Admin-only data: the courier's rejection reason is explicitly stripped from the customer order schema.
- Rollback: revert the commit; the columns can stay.


## [0.5.0] - 2026-11-13

### Fixed — checkout & auth (engine)
- **The payment retry page sent logged-in customers to login** (inverted guard).
- **A successful Razorpay payment whose confirm call failed was never retried:** confirm-prepaid now retries with bounded backoff and the same idempotency key, and the pending confirmation survives the modal closing.
- **Customer API calls did not refresh an expired access token:** `lib/storefront-api-client.ts` refreshes on 401 and retries once with the same idempotency key; it clears the session if the refresh fails.
- **Open redirect on login/register** (`?redirect=`): `safeStorefrontRedirect()` only allows same-site paths.
- **Checkout saved a duplicate address on every order;** it now reuses an identical saved address.
- **Retried COD / prepare calls created new idempotency keys:** keys are kept per request fingerprint and reused on retry.
- **`PRICE_CHANGED` (409):** a clear message, and the cart and delivery quote reload so the new total shows.
- **A paid order that came back CANCELLED showed "Order placed!" and fired a PURCHASE event.** It now says the payment was received, the order could not be completed and a full refund has started (5–7 working days), and tracks no purchase (`lib/checkout-outcome.ts`). New `components/account/OrderRefundNotice.tsx` shows refund status for cancelled prepaid orders.
- Checkout form: per-field errors with `aria-invalid`/`aria-describedby`, an always-mounted `role=alert` region, submit disabled while the delivery quote loads; `localStorage` access guarded.

### Fixed — admin & ops consoles
- **Date filters used UTC midnight instead of the local day** (`toIsoDateRange`): every admin from/to range now uses local-day boundaries.
- **Stale responses overwrote newer ones** in lists and search (`lib/request-sequence.ts`); double-clicks could fire a mutation twice (`lib/mutation-gate.ts`).
- Review moderate/delete failures now show a toast instead of being swallowed; "Retry refund" says it is queued.
- The ops OTP countdown follows the server clock (`lib/server-clock.ts`).
- Status pills are an `aria-pressed` group; filters are labelled; the search overlay traps focus and restores it.
- **Shared admin list hook** `hooks/use-admin-list.ts` (URL-synced filters + page, page reset on filter change, stale-response guard, loading/empty/error) for orders, customers, products, categories, coupons, reviews and payments. New URL params: `page`; categories/customers `status`; coupons `status`, `type`; reviews `rating`. `use-admin-list-resource.ts` removed (no callers).

**Propagation:**
- Severity: **HIGH** (checkout money/UX, auth) - Layers: frontend `lib/**`, `hooks/**`, `stores/**`, `types/**`, `components/{checkout,admin,ops,account}/**`, `app/(storefront)/checkout/**`, `app/(auth)/**`, admin/ops pages
- Migration: NO - Flag: none - Design impact: none (token classes only) - Breaking: NO
- Requires backend-core **0.5.0** (`PRICE_CHANGED`, cancelled confirm-prepaid).
- **Theme action per client (optional):** to show refund status on the customer order page, mount `<OrderRefundNotice order={order} />` under the header in `app/(account)/orders/[id]/page.tsx` (theme file, not synced).
- Rollback: revert the release.


## [0.4.1] - 2026-10-21

### Changed
- **Ops config: saved secrets are viewable again** (owner decision, restoring the May 2026 policy that 0.3.0 had reversed). Every field, secrets included, is prefilled with the stored value. Secret fields render as password inputs with an eye toggle to show or hide them. `OpsConfigFieldRow.tsx`, `OpsConfigEditor.tsx`, `lib/ops-config-fields.ts` (+ test).

**Propagation:**
- Severity: LOW - Layers: `components/ops/OpsConfig{FieldRow,Editor,PagePanel}.tsx`, `lib/ops-config-fields.ts`
- Requires: backend-core >= 0.4.0 (unchanged API — `GET /ops/config/stored` already returns `plaintextValue`)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Rollback: revert the files.

## [0.4.0] - 2026-10-21

### Added
- **Refund still owed** banner on the admin order page (reason, whether it is still retrying automatically, **Retry refund** with confirm, `orders:refund` only).
- Dashboard *Needs attention*: **refunds still owed** → `/admin/orders?refund=owed&range=all`; the orders list gains a *Refund* filter and labels cancelled-but-paid orders "Not refunded yet".

### Fixed
- **History showed "Shipped" after "Cancelled"**: refund rows are labelled by what happened to the money (Refund started / failed / still owed / retried / attempted for legacy rows), amounts shown in rupees (`lib/order-history-event.ts`).
- Order progress ignores event rows, so a refund note no longer re-dates a passed stage.

**Propagation:**
- Severity: HIGH (pairs with backend-core 0.4.0) - Layers: `components/admin/{AdminOrderRefundOwedNotice (new),AdminOrderDetailPageClient,AdminOrderTimelinePanel,AdminOrdersList,AdminDashboardPanels}.tsx`, `lib/{admin-api,order-history-event (new),order-journey}.ts`
- Requires: **backend-core >= 0.4.0**
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Rollback: revert the files.

## [0.3.0] - 2026-10-21

### Changed — admin, ops and checkout redesign
- **One console design system** for admin and ops: `components/ui/console-theme.css` (tokens) + `components/ui/console.tsx` (PageHeader, Panel, StatStrip, StatusDot, Notice, KeyValueList, FilterBar, DataTable, FormSection, StickyActions, Monogram) + `docs/CONSOLE_DESIGN_SYSTEM.md`. Console styling now lives in **core** instead of each client's `globals.css` (client-owned, so it drifted and never received fixes). Neutral work surface; the client's brand `--primary` is the only accent, so every client's console looks like the same product in its own colour. Dialogs, sheets and menus pick up the console tokens automatically.
- **Admin shell:** grouped navigation (Sales / Catalog / Customers / Store), collapsible rail, top-bar search on every size, and a **phone bottom tab bar** (Dashboard, Orders, Products, Customers, More).
- **Dashboard** leads with *Needs attention* (one call to the new action-queue endpoint; each count links to the matching filtered list), a hairline KPI strip, a zero-filled sales chart, and ranked best sellers / category bars (no donut, no icon blobs).
- **Orders:** status tabs with live counts (one call instead of eight), URL-driven filters (`?status=`, `?payment=`, `?sort=`, `?range=all`), debounced search, stacked rows on phones. Removed checkboxes that selected rows no action used.
- **Order detail:** single fetch; header with status/total/invoice; fulfilment steps as full-width buttons (next step filled); context sidebar (customer, address, payment, shipping, history). **New Order progress tracker** — every stage in order, passed stages show when/how (courier update / manual) and are not clickable, only valid next moves are offered (frontend mirror of the backend state machine, parity-tested against the backend file), each move confirms because the customer is notified. The page re-reads every 30s / on focus so courier webhooks show up without a reload; "Check courier" pulls the latest status on demand.
- **Products:** status tabs with counts (Active / Hidden / Out of stock / All), row menu (view/copy store link, hide/show, delete permanently); removed the dead "More filters" button and unused checkboxes; "Deactivate" is no longer the most prominent row action. Thumbnails request 40px images (they were downloading 1920px).
- **Checkout:** marketing hero replaced by a compact header + 3-step progress; details left, **sticky summary right** on desktop; **sticky total + Place order bar on phones**; payment options shown once (the duplicate sidebar is gone); sentence-case labels, 16px inputs on phones (no iOS zoom), quantity badges no longer clipped, duplicated totals removed.
- **Ops console** rebuilt on the same system (light theme, phone tab bar, one-call overview, OTP dialog shared by all critical actions with countdown/attempts/auto-retry on audit-lock timeout). Secret config values are **no longer loaded into the page** — fields show the masked value and an empty field keeps the saved one.
- 723 raw palette / hard-coded hex classes (incl. Raghava's `#23403d` baked into core) replaced with tokens across admin, checkout and auth.

### Fixed
- **Items on order detail were hidden from read-only admins** (`if (!canWrite) return null`).
- **Admin sign-in dropped you on the dashboard** after a session expired or a link was opened cold; it now returns to the page you were on (`?next=`, validated: same-origin `/admin` paths only — no open redirect).
- **Orders list used UTC day boundaries** while the dashboard used local time — in IST an order placed before 5:30 am landed on different days on the two screens.
- **Customers / Coupons / Reviews defaulted to the last 7 days**, so a store with 26 customers showed "No customers yet". Directories and work queues now default to *All time*; activity views keep 7 days.
- **`/ops/metrics` always 403'd** (server fetch without the path-scoped `ops_session` cookie) — now fetched in the browser.
- **Dev only:** `next.config.ts` sent `Cache-Control: immutable` for un-hashed dev chunks, so browsers kept running stale code after edits. Now production-only.

**Propagation:**
- Severity: **HIGH** (order-status control + fixes above) - Layers: frontend core — `components/ui/console*.{css,tsx}` (new), `components/admin/**`, `components/ops/**`, `components/checkout/**`, `components/auth/**`, `app/(admin)/**`, `app/(ops)/**`, `app/(storefront)/checkout/**`, `app/layout.tsx`, `lib/{admin-format,admin-auth-navigation,order-state-machine,order-journey,url-filter-params,ops-*}.ts`, `hooks/use-url-filter-state.ts`, `next.config.ts`
- Requires: **backend-core >= 0.3.0** (action-queue, order-status-counts, ops overview, fixed status route)
- Migration: NO - Flag: none - Breaking: NO (no component props removed for external callers; `AdminOrderStatusPanel` now takes `order` instead of `orderId` — only used by the order detail page)
- **Design impact:** no new required tokens. Clients may delete the now-redundant `.admin-console { … }` and `.ops-console { … }` blocks from `app/globals.css` (core rules win either way); the legacy `.ops-console { max-width: 100% }` there overrides `max-w-*` on portalled ops dialogs and should be removed.
- Rollback: revert the files.

## [0.2.4] - 2026-08-18

### Fixed
- **`overflow-x: hidden` on the root elements silently made them scroll containers.** Per the CSS overflow spec, a value other than `visible`/`clip` on one axis forces the other axis to compute to `auto` — so `overflow-x: hidden` on `<html>` and `<body>` turned each into a scroll container, two nested ones, rather than merely clipping horizontal overflow. That breaks `position: sticky` measured against the viewport and competes with any root-level custom scroller a client theme installs; on the one client running a smooth scroller it produced intermittent "the page won't scroll" reports on desktop, because wheel events landed on whichever container sat under the cursor.
  Replaced with `overflow-x: clip`, which clips identically without establishing a scroll container. Changed in the `<body>` utility class in `app/layout.tsx` (core) and in the template's `globals.css` theme baseline so new clients do not inherit it. Existing clients must apply the `globals.css` half themselves — that file is per-client theme and is never synced.

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`app/layout.tsx`) + theme baseline (`app/globals.css`, not synced)
- Migration: NO - Flag: none - Breaking: NO
- Design impact: none intended. `clip` and `hidden` clip identically; the only behavioural difference is that the element is no longer programmatically scrollable, which nothing should have relied on here.
- Client action: apply the same `overflow-x: hidden` -> `clip` change to your own `frontend/app/globals.css`
- Rollback: revert the file


## [0.2.3] - 2026-08-18

### Fixed
- **Saving one variant no longer resets the other variant rows.** `VariantEditRow` re-seeded its draft in a `useEffect` keyed on `[variant]` — object identity. Every `loadProduct()` rebuilds the variant objects, so *any* refetch (saving a different variant, adding/removing an image, reordering) changed that identity and reset every row on the page, discarding edits the merchant had typed but not yet saved. This was the remaining half of the 0.2.2 report: 0.2.2 stopped the top-level product fields from being clobbered, but the variant rows themselves were still resetting.
  Re-seeding is now keyed on `variantFieldSignature(variant)` — a value-identity of exactly the mirrored fields — so a row re-seeds only when its own server values genuinely changed.
- **Editing the primary variant in the Variants table now updates the Pricing card at the top of the page.** The Pricing card is a mirror of `variants[0]`, seeded only by a `seedFields: true` load. Since 0.2.2 routed sub-entity refetches through `seedFields: false`, saving the primary variant left the mirror showing the old price until a full page reload — the two disagreed, and saving the product afterwards could push the stale value back.
  `loadProduct` now re-syncs the primary-variant mirror on a `seedFields: false` refresh when (and only when) the primary variant's signature changed, so it tracks edits made in the table without clobbering unsaved edits made in the card itself.

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`components/admin/AdminProductEditor.tsx`)
- Migration: NO - Flag: none - Design impact: none (admin console) - Breaking: NO
- Backend: none required
- Follow-up to 0.2.2; apply together if skipping versions
- Rollback: revert the file


## [0.2.2] - 2026-08-18

### Fixed
- **Product editor no longer discards unsaved edits when a variant or image is saved.** `loadProduct()` re-seeded every top-level form input from the server (`name`, `slug`, `description`, short description, category, tags, featured, status, GST/HSN, primary-variant pricing), and it was called after every sub-entity mutation - saving a variant, adding/removing/reordering a variant or image. The refetch exists only to update the variant/image lists, so it was silently overwriting whatever the merchant had typed into the product fields but not yet saved. Merchants saw "all the fields reset when I hit save" and lost work.
  `loadProduct` now takes `{ seedFields }` (default `true` for the initial mount load) and all nine sub-mutation call sites pass `false`: the product object still refreshes so lists stay accurate, but the form inputs are left alone.

### Added
- **Opening stock when adding a variant to an existing product.** The add-variant form now has an "Opening stock (qty)" input and sends `quantity` on `POST /admin/products/:id/variants`. The endpoint has always accepted `quantity` and creates the Inventory row with it - the form simply never sent it, so every new variant was created at 0 stock and the merchant had to go to Inventory and stock it in a separate step before it could sell. Left blank, the field is omitted so the server default still applies.
  Stock on the *edit* side stays read-only ("Managed in Inventory") on purpose: changes to existing stock must go through the inventory module so they get an adjustment-history audit trail.

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`components/admin/AdminProductEditor.tsx`)
- Migration: NO - Flag: none - Design impact: none (admin console) - Breaking: NO
- Backend: none required - `quantity` is already in the variant-create schema and `adminCreateProductVariant` already seeds Inventory from it
- Rollback: revert the file


## [0.2.1] - 2026-08-17

### Changed
- **Checkout order lines show the variant size and an explicit quantity.** Each line in the checkout summary now renders the variant label under the product name and a `Qty N - <unit price> each` row. Previously quantity appeared only as a small badge overlapping the thumbnail corner, and the right-hand figure is a line total that gave no indication of how many units it covered - customers read it as the unit price.
  - `CartLineProductDetails` already rendered the variant label; checkout was the one caller not passing `variantClassName`, so it fell back to the larger default styling.
  - Note a variant named `Default` stays suppressed by `getCartLineVariantLabel`, so products whose variants are unnamed in admin still show no size - there is nothing to show. Merchants must name variants (e.g. `500 g`) for sizes to appear.

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`components/checkout/CheckoutForm.tsx`)
- Migration: NO - Flag: none - Design impact: none (checkout is core, not theme) - Breaking: NO
- Developed in the sbgs-site client repo and carried there as a time-boxed `approved-divergence`; syncing this version lets that client drop the divergence entry.
- Rollback: revert the file


## [0.2.0] - 2026-08-17

### Fixed
- **The storefront no longer guesses whether a bot challenge is required** (pairs with backend-core 0.2.0). It inferred this from build-time `NEXT_PUBLIC_TURNSTILE_SITE_KEY` while the API decided from `TURNSTILE_SECRET_KEY`; a build missing that variable rendered no widget, sent no token, and had every login, registration, phone OTP and password reset rejected — with no error on either side naming the cause. `useAuthTurnstile()` now reads `authChallenge` from `GET /store/config`, and the resolved site key (server-published, else env) is passed to `TurnstileChallenge`.
  Two new guarantees: submit is held until the contract is known (a token-less request is counted as a challenge failure by the API and locks the IP after three, so a race would not merely fail — it would lock the user out), and when a challenge is required with **no site key resolvable anywhere**, the forms block submit and say so instead of firing a request that cannot succeed.
- Challenge error copy no longer names our environment variables to customers — that text is developer-facing and now shows only in dev builds.

### Added
- `lib/auth-challenge.ts` — the resolution logic as a pure, tested function (7 cases, including a reproduction of the production outage). Extracted from the hook precisely because this is the code that failed: logic this load-bearing needs tests, and tests are cheap in `lib/` and expensive inside a React hook.

### Changed
- Admin product editor: **Weight (g) is now required** when creating a product, and wired into the field-error UI. It already was required in practice — the shipping worker refuses to build an AWB without it — and it now also drives the quantity printed on the invoice, so a missing weight silently degrades a weight-based SKU to a piece count on a tax document.

**Propagation:**
- Severity: **HIGH** — a client on the old frontend with a challenge-enforcing API has NO working auth - Layers: frontend core (`lib/auth-challenge.ts` new + test, `lib/storefront-settings.ts`, `lib/error-messages.ts`, `hooks/use-auth-turnstile.ts`, `components/auth/**`, `components/admin/AdminProductEditor.tsx`, `app/(auth)/login/page.tsx`, `app/(ops)/ops/login/page.tsx`) — **no THEME change**
- Migration: NO - Flag: none - Design impact: none (token-styled) - Breaking: NO (older backends omit `authChallenge`; the parser treats that as "not required" and falls back to the build-time key)
- Requires: backend-core >= 0.2.0 to benefit; degrades safely against older backends
- Rollback: revert the files — restores the silent-mismatch failure mode.

## [0.1.70] - 2026-08-15

### Added
- **Storefront gallery timeline** (pairs with backend-core 0.1.99) — the phone-gallery pattern: photos grouped into dated sections and laid out in justified rows that preserve each photo's real aspect ratio, instead of a uniform square-cropped grid. New core `lib/gallery-timeline.ts` holds the pure maths — `groupByMonth` (partitions only; it must never re-sort, or the merchant's manual `sortOrder` tie-break inside a month would be lost), `aspectRatioOf` (4:3 fallback for photos uploaded before dimensions were captured), and `buildJustifiedRows` (greedy fill-to-width then scale-to-fit, as used by Flickr/Google Photos — the optimal Knuth–Plass variant only earns its complexity across thousands of tiles). The last row is deliberately **not** stretched to full width, which is the classic justified-layout eyesore. Fully unit-tested, including the pre-measurement `containerWidth: 0` first paint and a 320px viewport.
- Admin gallery manager gains a **Photo date** field, and `lib/gallery-api.ts` carries `capturedAt` / `timelineDate` / `width` / `height`.

### Changed
- **THEME (per-client, hand-carried): `components/storefront/GalleryTimeline.tsx` + `app/(storefront)/gallery/page.tsx`.** Sticky month headers, a desktop scrub rail that tracks the visible section, and a lightbox with keyboard arrows, swipe, focus management and scroll lock. Motion respects `prefers-reduced-motion`. Shipped for raghava-organics; clients without a gallery page need nothing.

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`lib/gallery-timeline.ts` new + test, `lib/gallery-api.ts`, `components/admin/AdminGalleryManager.tsx`) + THEME (per-client, hand-carried)
- Migration: NO (backend-side; see backend-core 0.1.99) - Flag: none - Design impact: none in core (the theme component is token-styled) - Breaking: NO
- Requires: backend-core >= 0.1.99 — the timeline groups by `timelineDate`, which an older backend does not send
- Rollback: revert the theme page to the grid; the core lib is inert if unused.

## [0.1.69] - 2026-08-15

### Security
- **Login identifiers are no longer edited as ordinary profile fields** (pairs with backend-core 0.1.98, pentest F-1). `updateMyProfile` is names-only; `requestIdentifierChange`/`verifyIdentifierChange` added to `lib/users-api.ts`. New `components/account/IdentifierChangeDialog.tsx` (core, fully token-styled so it adopts each client's palette) collects the code sent to the identifier already on the account plus, when setting a new value, the code sent to that value — then routes the user back to sign-in, because the API revokes every session on success.

### Changed
- **THEME (hand-carry per client): `app/(account)/settings/page.tsx`.** Email moves out of the profile form into its own "Email Address" card with a Change action; the phone card's Change/Remove now open the verified dialog instead of writing directly. Profile save posts names only. Copy explains that a confirmation code is required.

**Propagation:**
- Severity: **HIGH (security)** - Layers: frontend core (`lib/users-api.ts`, `components/account/IdentifierChangeDialog.tsx` new) + THEME (`app/(account)/settings/page.tsx` — per-client, hand-carried)
- Migration: NO - Flag: none - Design impact: none (token-styled) - **Breaking: YES** — must ship together with backend-core 0.1.98; an older backend rejects the new endpoints, a newer backend rejects the old profile payload
- Requires: backend-core >= 0.1.98
- Rollback: revert together with the backend release

## [0.1.68] - 2026-08-10

### Fixed
- **A downloaded invoice was saved under a name that did not match the invoice number inside the PDF.** Every download built its own filename from the order payload in React state, which is stale exactly when it matters: on the FIRST download of an order whose invoice is generated on demand the state still holds `invoice: null`, so the file was named after the ORDER (`ORD-…-invoice.pdf`) while the PDF carried `INV-…`; after an invoice row is deleted and re-issued the state holds the previous number; and both order LIST screens never had an invoice number at all, so they always used the order-number form. New `lib/download-filename.ts` reads the authoritative name from the response's `Content-Disposition` (path-traversal- and control-character-sanitised, RFC 5987 aware, falls back to the caller's guess when the header is unreadable) and all five invoice download paths use it — customer helper `downloadCustomerInvoicePdf` (which both account theme pages call, so they need no change), admin order list, admin order detail, and both admin fulfilment paths (download + print fallback).

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`lib/download-filename.ts` new + test, `lib/orders-api.ts`, `components/admin/{AdminOrdersList,AdminOrderDetailPanel,AdminOrderFulfillmentPanel}.tsx`) — **no THEME change needed**: the account pages route through the shared helper
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Requires: backend-core >= 0.1.97 on cross-origin deployments (exposes `content-disposition`); same-origin storefronts work with any backend
- Rollback: revert the files (filenames go back to being guessed client-side)

## [0.1.67] - 2026-08-10

### Changed
- **Checkout tax breakup now reconciles against the goods total** (pairs with backend-core 0.1.95): delivery/shipping is untaxed and excluded from the tax base by merchant policy, so `taxable + CGST/SGST/IGST === items − discount`. No visual change — the card renders whatever the backend sends; type docs and comments updated to match the new contract.

**Propagation:**
- Severity: LOW - Layers: frontend core (`types/cart.ts`, `components/checkout/CheckoutForm.tsx` — comments/contract docs only)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Requires: backend-core >= 0.1.95 for goods-only breakup semantics (renders older backends' values unchanged)
- Rollback: revert the files

## [0.1.66] - 2026-08-10

### Added
- **Checkout order summary shows the included-GST breakup** (pairs with backend-core 0.1.94). Once a delivery pincode is entered and the merchant has GST billing on, the summary renders a "Tax breakup (included in total)" card: taxable value + CGST/SGST for within-state orders or IGST for out-of-state (classified server-side from the store pickup pincode vs the delivery pincode). Amounts are carved OUT of the GST-inclusive total — the payable total never changes. With GST billing off, nothing renders (current behaviour). `DeliveryTaxBreakup` type added to `types/cart.ts`.

### Changed
- Admin → Settings → Store: GST-billing toggle copy now explains that it drives the checkout breakup as well as the invoice, and that within/out-of-state is auto-classified from the pickup pincode.
- (Theme note: `CheckoutForm.tsx` is core and token-styled; the new card auto-adopts each client's theme.)

### Fixed
- **THEME (hand-carry per client): PDP gallery dropped images beyond the sixth.** `ProductGallery` sliced the thumbnail strip to 6 while the platform allows 8 images per product, so images 7–8 uploaded fine but never rendered. Also keyed thumbnails by `url+index` — two rows sharing one asset URL collided as React keys and silently dropped a thumbnail. Fixed in the template theme and applied to each client's own gallery variant.

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`components/checkout/CheckoutForm.tsx`, `types/cart.ts`, `components/admin/StoreSettingsPanel.tsx`)
- Migration: NO - Flag: driven by backend `taxBreakup` presence (merchant GST billing toggle) — no frontend flag - Design impact: none (token-styled) - Breaking: NO
- Requires: backend-core >= 0.1.94 (`taxBreakup` on delivery-rates; harmless against older backends — field simply absent)
- Rollback: revert the files

## [0.1.65] - 2026-08-10

### Fixed
- **Customer invoice buttons no longer disappear when GST invoicing is off** (pairs with backend-core 0.1.92): every order has a downloadable invoice — a plain INVOICE when GST is off — so the account order list and order detail gate the button on `invoice.hasPdf || isInvoiceEligibleOrderStatus(status)` only. (Theme layer: hand-carried per client.)
- **Admin → Settings → Store GST toggle copy corrected.** It previously promised "New orders will not generate invoices", which is no longer true and misled the merchant into thinking invoicing was off. It now states what the switch actually does: TAX INVOICE with a GST breakdown vs a plain INVOICE, with every order invoiced either way. The hidden-GSTIN explainer and the save toast say the same.

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`components/admin/StoreSettingsPanel.tsx`) + THEME (`app/(account)/orders/page.tsx`, `app/(account)/orders/[id]/page.tsx` — per-client, hand-carry)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Requires: backend-core >= 0.1.92 (downloads no longer gated on the GST flag)
- Rollback: revert the files

## [0.1.64] - 2026-08-09

### Fixed
- **Oversized brand logos blew up the settings page layout.** The preview rendered a merchant-supplied `<img>` with only utility max-width classes, so a multi-megapixel logo (one client's is 7.5 MB) could drive the panel's width from its intrinsic size — the reported "viewport issue" (huge empty area, content pushed out of view). The preview now lives in a fixed 56×56 box with `overflow-hidden` + `object-contain`, and a failed load falls back to a placeholder instead of a broken half-rendered element.
- **Logo uploads are now right-sized before they leave the browser.** Target is 512 px on the longest side (the invoice prints the logo ~54 pt ≈ 0.75 in, so this is already ~2× what 300 DPI needs): a 7.5 MB brand PNG becomes tens of KB. Aspect ratio is always preserved; PNG stays PNG (transparency intact) and only falls back to JPEG if the lossless result still exceeds the cap. Undecodable images now report a clear message instead of being uploaded for the server to reject.
- **Upload errors surface the real reason** (the backend's actionable 4xx message) instead of a blanket "Something went wrong"; a successful upload also clears any legacy URL-mode logo from the form state.

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`components/admin/StoreSettingsPanel.tsx`)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Requires: backend-core >= 0.1.90 (nginx upload exemption — without it the upload 500s at the proxy)
- Rollback: revert the file

## [0.1.63] - 2026-08-09

### Changed
- **Invoice logo is now a FILE UPLOAD, not a URL field** (Admin → Settings → Store; pairs with backend-core 0.1.89). Three controls replace the URL input: **"Use storefront logo"** (one click copies the same `BRAND_LOGO_SRC` asset the site header shows — the sanctioned design-layer read), **Upload file** (PNG/JPG picker), and **Remove** (also clears any legacy URL-mode value). Images keep their original aspect ratio and quality; only oversized files (>1600px longest side or >2MB) are downscaled client-side on a canvas before upload (PNG stays lossless PNG, JPEG re-encodes at q0.85). Preview renders the exact stored bytes via the public `GET /store/logo` route with a cache-buster. Legacy URL-mode logos keep previewing until replaced.

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`components/admin/StoreSettingsPanel.tsx`, `lib/admin-api.ts` [`hasUploadedLogo`])
- Migration: NO - Flag: none - Design impact: none (reads the design-layer `BRAND_LOGO_SRC` export — present in every client's `lib/constants.ts`) - Breaking: NO
- Requires: backend-core >= 0.1.89 (upload/delete/serve routes + `hasUploadedLogo`)
- Rollback: revert the files

## [0.1.62] - 2026-08-09

### Added
- **"Invoice Logo URL" field in Admin → Settings → Store** (pairs with backend-core 0.1.88): sets `StoreSettings.logoUrl`, printed at the top-left of every invoice and credit note. Accepts a full URL or a site-relative path (`/images/logo.png`, resolved against the storefront domain by the backend); PNG/JPG only; live preview under the input; clearing the field removes the logo (sends `null`). Uses a raw `<img>` for the preview (same pattern as AdminSearchPanel) because the URL is merchant-supplied and outside `next/image` remotePatterns.
- **GST-rate autofill in the admin product editor** (create + edit; pairs with backend-core 0.1.88): HSN suggestion chips now show a "N% GST" badge and one click fills BOTH the HSN and GST Rate fields; typing/holding an HSN (≥4 digits) fetches a debounced rate suggestion rendered as an "Apply N% (HSN xxxx)" chip with the CBIC qualifier note ("5% pre-packaged & labelled; 0% loose" etc.) and a verify-with-your-CA hint — suggestion-only, the field stays fully editable. A live **inclusive-price breakup** line under the GST Rate field shows "₹1400 = base ₹1333.33 + GST ₹66.67 (5%)" so merchants see the price they set is what customers pay, with GST carved out on the invoice. Default GST rate for new products is now 5% (12% is a dead slab since GST 2.0, 22 Sept 2025).

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`components/admin/StoreSettingsPanel.tsx`, `components/admin/AdminProductEditor.tsx`)
- Migration: NO - Flag: none - Design impact: none (token-styled) - Breaking: NO
- Requires: backend-core >= 0.1.88 (`logoUrl` nullable on `PATCH /admin/settings/store`; `gst-rate-suggestion` route; enriched `hsn-suggestions` response)
- Rollback: revert the files

## [0.1.61] - 2026-08-09

### Added
- **"GST billing on invoices" toggle in Admin → Settings → Store** (pairs with backend-core 0.1.85): controls whether invoices are titled TAX INVOICE with the carved-out GST breakdown or render as a plain INVOICE with no tax columns. Copy makes the inclusive-pricing model explicit: the grand total always equals what the customer paid. Defaults (until set) to on-when-GSTIN-configured.

**Propagation:**
- Severity: LOW - Layers: frontend core (`components/admin/StoreSettingsPanel.tsx`)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Requires: backend-core >= 0.1.85 (`gstBillingEnabled` on the COD-settings endpoint)
- Rollback: revert the file

## [0.1.60] - 2026-08-08

### Fixed
- **Admin invoice download/print surfaces now show the backend's actionable error instead of a generic string.** New `parseApiErrorFromResponse` in `lib/api.ts` builds an `ApiError` from raw binary-endpoint fetch responses; `AdminOrderDetailPanel`, `AdminOrdersList`, both fulfillment-panel invoice paths (download + print) and the customer `downloadCustomerInvoicePdf` all use it (removes two hand-rolled envelope parsers), so the backend-core 0.1.82 config message reaches the admin. Store Settings: GSTIN/FSSAI copy updated to optional; the missing-fields warning triggers only on missing seller identity; clearing GSTIN/FSSAI now actually clears them (empty string was previously coerced to `undefined`, silently keeping the old value). Object-URL revocation on downloads deferred 60s (synchronous revoke can abort the save in Firefox/Safari).

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`lib/{api,orders-api}.ts`, `components/admin/{AdminOrderDetailPanel,AdminOrdersList,AdminOrderFulfillmentPanel,StoreSettingsPanel}.tsx`)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Requires: backend-core >= 0.1.82 for the 422 config error (older backends return masked 500s, which display as the generic fallback)
- Rollback: revert the six files

## [0.1.59] - 2026-08-08

### Changed
- **Baseline account order pages adopt the eligible-status invoice CTA** (entry backfilled — the 0.1.59 release shipped with the version bump but this changelog entry was lost to a CRLF-unaware edit). `app/(account)/orders/page.tsx` + `orders/[id]/page.tsx`: button shows for `gstInvoicingEnabled && (invoice.hasPdf || CONFIRMED..DELIVERED)`, filename fallback, refetch after first on-demand download, 40px mobile touch targets. Existing clients hand-carried (raghava #142, sbgs #152); new clients clone the correct baseline.

**Propagation:**
- Severity: LOW - Layers: template baseline account pages (theme layer, outside the sync manifest) + rules copies
- Migration: NO - Flag: none - Design impact: none for existing clients - Breaking: NO
- Requires: backend-core >= 0.1.80
- Rollback: revert the two pages

## [0.1.58] - 2026-08-08

### Changed
- **Invoice download CTA shows on every eligible order, not only when `invoice.hasPdf`.** Customer (order history + detail) and admin (orders list rows, order detail, fulfillment panel) surfaces now show "Download invoice" for any invoice-eligible order - status CONFIRMED..DELIVERED, storefront additionally gated on `gstInvoicingEnabled` - because the download endpoints generate the PDF on demand (`backend-core` 0.1.80). Previously the button stayed hidden until async pre-generation had finished, so a freshly confirmed order looked like it had no invoice.
  - new shared `isInvoiceEligibleOrderStatus` in `lib/order-status-ui.ts` (single source of truth; the fulfillment panel poll effect now gates on it, so terminal/REFUNDED orders stop being polled)
  - download filename falls back to `<orderNumber>-invoice.pdf`
  - panels/pages refresh after a first on-demand download so `hasPdf` state catches up
  - new per-row invoice action in `AdminOrdersList`; 40px/32px touch targets on mobile for invoice/view actions, compact at `sm+`

**Propagation:**
- Severity: NORMAL - Layers: frontend core (`lib/order-status-ui.ts`, `components/admin/AdminOrderDetailPanel.tsx`, `AdminOrderFulfillmentPanel.tsx`, `AdminOrdersList.tsx`)
- Migration: NO - Flag: none (respects `gstInvoicingEnabled` from `GET /store/config`) - Design impact: none - admin console only; storefront/account order pages are theme layer and are hand-carried per client - Breaking: NO
- **Requires `backend-core` >= 0.1.80** - without it the CTA can surface for orders whose PDF does not exist yet and the download 404s
- Rollback: revert the four files


## [0.1.57] — 2026-07-24

### Removed
- **Split-order UI removed** (pairs with backend-core 0.1.78 — local delivery no longer splits a cart). Deleted `LocalDeliverySplitNotice` and `OrderSplitNotice` from `components/checkout/LocalDeliveryNotices.tsx` (the blocking `LocalDeliveryBlockedNotice` stays — a local-delivery-only product bound for a non-whitelisted pincode still blocks checkout with a remove-these-items modal). Removed the split banner + modal wiring from `CheckoutForm.tsx` and the `DeliverySplit`/`FulfilmentGroup`/`OrderGroupSibling` types and `groupOrders`/`orderGroupId`/`split` fields from `types/cart.ts` + `lib/orders-api.ts`.

**Propagation:**
- Severity: MEDIUM · Layers: frontend (`components/checkout/{LocalDeliveryNotices,CheckoutForm}.tsx`, `lib/orders-api.ts`, `types/cart.ts`)
- Migration: NO · Flag: none · Breaking: NO
- **Design impact: the order-page `OrderSplitNotice` mount in `app/(account)/orders/[id]/page.tsx` (per-client theme, OUTSIDE the sync manifest) must be hand-removed per client BEFORE this sync, or the sync PR's typecheck fails on the dangling import.** Both current clients were pre-cleared (raghava in its feature commit, sbgs `cc3d5b5`).
- Requires: backend-core >= 0.1.78
- Rollback: revert the files

## [0.1.56] — 2026-07-22

### Added
- **Customer + admin surfaces for product-level local delivery** (pairs with backend-core 0.1.75). New engine component `components/checkout/LocalDeliveryNotices.tsx` exporting three pieces: `LocalDeliverySplitNotice` (explains which items land in which of the two orders — auto-opens once when the pincode resolves, dismissible, and always re-openable from the order summary), `LocalDeliveryBlockedNotice` (names exactly which local-delivery-only items cannot reach the pincode and must be removed; hard-blocks the Place Order button), and `OrderSplitNotice` (re-opens the same explanation from the customer order page at any time, driven by `Order.groupOrders`). Admin product editor gains a **Local delivery only** toggle with an explanatory banner and a Delivery badge in the summary; the admin product list badges local-only products so the flag can be audited without opening each one. CSV import accepts an optional `isLocalDeliveryOnly` column.

### Fixed
- **Checkout could get permanently stuck blocked.** Editing a blocked pincode down to five digits left `checkoutBlocked` true with a stale notice on screen and no way back, because the quote effect's early-return reset only the quote state.
- **Dismissed notices re-opened themselves.** Toggling payment mode (or re-applying a coupon) re-ran the quote effect and re-fired a modal the customer had just dismissed; auto-open is now gated on the pincode actually changing.
- **"Change address" was a dead action** — it only closed the dialog. It now focuses the pincode field, and falls back to a "Close" label when the host supplies no handler, so the button never lies about what it does.

**Propagation:**
- Severity: MEDIUM (new customer-facing capability) · Layers: frontend (`components/checkout/{LocalDeliveryNotices,CheckoutForm}.tsx`, `components/admin/{AdminProductEditor,AdminProductsList}.tsx`, `lib/{admin-api,orders-api}.ts`, `types/{cart,product}.ts`)
- Migration: NO · Flag: none (inert until a product is flagged) · Breaking: NO
- **Design impact: NONE to synced code** — all new UI uses semantic tokens only and imports no theme file. BUT the order-page mount point lives in `app/(account)/orders/[id]/page.tsx`, which is per-client theme and OUTSIDE the sync manifest: each client must add the two lines by hand (`import { OrderSplitNotice } from "@/components/checkout/LocalDeliveryNotices";` and `<OrderSplitNotice groupOrders={order.groupOrders} />` at the top of the returned section). Without it the split explanation is available during checkout but not later from the order page.
- Requires: backend-core >= 0.1.75
- Rollback: revert the files

## [0.1.55] — 2026-07-19

### Fixed
- **Admin session-extend now uses the single-flight refresh guard** (`components/auth/AdminSessionWarning.tsx`, `components/auth/AdminIdleTimeoutModal.tsx`): both "Stay Signed In" / "Extend session" handlers called the raw `refreshAccessToken()`, bypassing `refreshAccessTokenOnce()`. Because refresh tokens are single-use + rotated, clicking Extend exactly when the access token expires (while admin panels burst parallel 401→refresh calls) could consume-race the shared cookie → one call rotates it, the other gets "already consumed" → hard logout. Both now route through `refreshAccessTokenOnce()` (the same guard the API client uses). Surfaced by a security audit; same bug class as the fe-core 0.1.50 / be-core 0.1.73 session-race fixes.
- NOTE: `components/auth/**` is outside the frontend-core sync manifest — these two files are hand-carried to each client repo alongside this release (the sync PR only bumps the version marker + this changelog).

**Propagation:**
- Severity: MEDIUM (mid-session admin logout) · Layers: frontend (`components/auth/AdminSessionWarning.tsx`, `components/auth/AdminIdleTimeoutModal.tsx` — HAND-CARRY per client, sync-excluded)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the files


## [0.1.54] — 2026-07-19

### Changed
- **Admin design system — mobile-viewport pass + fixes across Phases 2–5** (visual/JSX only; no data/API/permission logic changed):
  - **Mobile (375px) hardening** over ~30 admin components: wide tables consistently wrapped so the wrapper scrolls and the page never overflows horizontally; KPI grids 2-per-row at base; recharts wrappers given `min-w-0` + fixed heights; multi-column forms/detail layouts collapse to one column at base; filter bars stack and pills wrap; icon-only buttons bumped to ≥40px touch targets with aria-labels; kanban columns swipeable; notifications dropdown now fits narrow screens (`fixed inset-x-2` on mobile, anchored dropdown at ≥640px); bulk-inventory rows collapse to a 2-column labelled grid; gallery grid 2-col at base.
  - **Orders page — removed redundant date controls**: the inline `From Date / To Date` + `Export From / Export To` input block is gone. The page-header date-range picker is now the single source of truth for the list range (shown as removable filter pills), and CSV export follows that same committed range via the shell Export button. Eliminates the triple set of date pickers.
  - **Gallery page — removed duplicate uploader**: when the gallery is empty, only the friendly empty-state (single Upload CTA) shows; the dashed dropzone becomes an "add more" affordance once images exist (shared hidden file input so both triggers work).
  - **Bug sweep**: fixed a stale short-description char counter (`/160` → `/500`) in the product editor; semantic `bg-destructive`/`text-destructive` in place of raw red utilities; removed non-functional decorative filter controls and dead checkboxes from Shipments; dead-conditional and vestigial export state cleanups.

**Propagation:**
- Severity: NORMAL (UX/responsive only) · Layers: frontend (`components/admin/**`)
- Migration: NO · Flag: none · Design impact: none per-client (tokens; admin is engine) · Breaking: NO
- Rollback: revert the files


## [0.1.53] — 2026-07-19

### Changed
- **Phases 2–5 of the admin design system in one release** — dashboard/analytics, orders cluster, catalog (PIM), and CRM/marketing surfaces all restyled onto the Phase-0 primitives and semantic tokens (per-client theming automatic; zero data/API/permission logic changed):
  - **Phase 2 — Dashboard & analytics**: shared `KpiCard` (`components/admin/ui/kpi-card.tsx`: label / large metric / arrow-trend "vs last N days"); sales chart → gradient AreaChart on `var(--primary)` with tokenized grid/tooltip; category pie on `--chart-1..5` tokens; compact recent-orders feed with initial-avatars + Badge; low-stock feed with severity badges; skeletons instead of spinners and `EmptyState` everywhere; funnel steps/badges tokenized in AdminAnalyticsPanels; coupon analytics + order-alerts panels aligned.
  - **Phase 3 — Orders cluster**: orders list rows (initial-avatar, sticky header, hover, removable filter pills, payment/delivery `Badge`s); kanban board de-branded (neutral columns, status-accent icons, card redesign, board skeleton, EmptyState) with drag & drop untouched; **Cancel Order is now a modal** (reason dropdown: Customer Request / Out of Stock / Duplicate / Pricing Error / Fraud / Other + optional note, red confirm with loading — composed into the existing reason string, no API change); order status/timeline/items panels rebuilt (timeline rail with state-colored icon nodes, totals footer with Grand Total); shipments/payments/returns lists + return detail tokenized with Badge/EmptyState/skeletons.
  - **Phase 4 — Catalog (PIM)**: product editor sectioned into icon-headed cards with anchors, design-system inputs (validation wiring + `data-admin-field` intact), sky info-strip HSN autofill with pill chips, spreadsheet-style variants table, dashed image dropzones; products/categories lists with KPI tiles, Badge statuses, skeleton rows, EmptyStates; inventory list/bulk form/history (+/− delta timeline)/low-stock; gallery manager as an image-card grid with dropzone; product import with numbered steps.
  - **Phase 5 — CRM & marketing**: customers list as a CRM table (avatar + stacked contact info, KPI header cards) and customer detail as a CRM dashboard (header block, dl-grid profile, orders/notes cards, EmptyStates); reviews as a moderation inbox (lucide star ratings, tinted approve/unpublish/delete actions); coupons list with mono code chips, usage progress bars (amber >70% / red >90%), lifecycle actions on lucide icons; coupon form + storefront banner tokenized (removed a hardcoded seed-brand hex).

**Propagation:**
- Severity: NORMAL (UX only, no contract change) · Layers: frontend (32 files: `components/admin/**` incl. new `components/admin/ui/kpi-card.tsx`)
- Migration: NO · Flag: none · Design impact: none per-client (tokens; admin is engine) · Breaking: NO
- Rollback: revert the files


## [0.1.52] — 2026-07-19

### Changed
- **Phase 1 of the admin design system — the application shell** (all tokens, per-client theming automatic):
  - **Sidebar**: active item is now a filled primary pill with a left indicator bar and white icon/text; subtle hover; 20px Lucide icons; section separator between primary nav and System (Settings/Catalog write/Mutations). **Collapsible**: 260px ↔ 72px animated (200ms), state persisted per browser, collapsed rail shows full-label tooltips (never truncates), pending-orders dot on the icon.
  - **Mobile navigation** rebuilt on the design-system `Sheet` (left slide-over, backdrop blur, Esc/outside dismiss, proper focus trap).
  - **Sign-out flow**: profile row opens a confirmation dialog (no more instant logout on a stray click), with loading state and a "Signed out successfully." toast.
  - **Session-expiry warning** restyled to the design system: centered card, amber icon circle, live countdown + progress bar, "Stay Signed In" primary / "Sign Out Now" outline, "Session extended." toast on refresh — and its hardcoded seed-client hex palette replaced with semantic tokens (engine-file cleanup).
  - **Page header**: every page now leads with a proper `h1` title above a muted `Home / Page` breadcrumb; date-range + Export pinned left, page actions pinned right — positions never move between pages.

**Propagation:**
- Severity: NORMAL (UX only) · Layers: frontend (`components/admin/AdminConsoleShell.tsx`, `components/admin/AdminPageHeader.tsx`, `components/auth/AdminIdleTimeoutModal.tsx`)
- Migration: NO · Flag: none · Design impact: none per-client (tokens; admin is engine) · Breaking: NO
- Rollback: revert the files


## [0.1.51] — 2026-07-19

### Added
- **Phase 0 of the admin design system** (Linear/Stripe-dashboard direction; all styling via semantic tokens so each client themes automatically):
  - New Base-UI-backed primitives in `components/ui/`: `dialog` (header/body/sticky-footer layout), `alert-dialog`, `sheet` (right/left/bottom slide-over), `input`, `textarea`, `select`, `switch`, `checkbox`, `tabs` (underline indicator), `tooltip`, `card`, `separator`, unified `badge` (status dot + status/marketing/payment variants), `empty-state` (icon + headline + CTA), and `confirm-dialog` with a promise-based `useConfirm()` hook.
  - `Button` gains a `loading` prop — spinner + disable without layout shift.

### Changed
- **Every native browser popup in the admin console is gone.** All 14 `window.confirm()` and 4 `window.prompt()` calls replaced with design-system modals: product/category deactivate + permanent delete (permanent deletes require typing DELETE), variant delete + orders-conflict deactivate fallback, image remove, coupon delete, review delete, gallery image delete, customer note delete, **customer ban** (modal with required reason field replacing the inline textarea), **queue replay** (proper Dialog with reason + approval-token fields and inline validation), and clipboard-copy fallbacks (legacy textarea copy + toast instead of `window.prompt`). Error `alert()`s in the touched files now surface as toasts.
- `AdminStatusBadge` restyled onto the unified `Badge` (same `label`/`tone` API, now with a status dot).

**Propagation:**
- Severity: NORMAL (UX only, no contract change) · Layers: frontend (`components/ui/**` new primitives, `components/admin/{AdminProductsList,AdminProductEditor,AdminCategoriesList,AdminCategoryEditor,AdminCouponsList,AdminCustomerDetailPanel,AdminGalleryManager,AdminReviewsList,AdminReplayActions,AdminCopyLinkButton,AdminRowActionsMenu,AdminStatusBadge}.tsx`, `components/ui/button.tsx`)
- Migration: NO · Flag: none · Design impact: none per-client (semantic tokens; admin console is engine) · Breaking: NO
- Rollback: revert the files


## [0.1.50] — 2026-07-19

### Fixed
- **Single-flight token refresh in the authenticated API client** (`lib/authenticated-api.ts`, `lib/restore-auth-session.ts`): the 401-retry path called `refreshAccessToken()` raw, so several parallel 401'd requests (typical on any admin page when the access token expires) fired concurrent `/auth/refresh` calls with the SAME single-use cookie — the first rotated it, the rest got "already consumed" → `onAuthFailure()` → hard logout mid-session ("randomly logged out on desktop"). `refreshAccessTokenOnce` (in-flight promise + 3s result cache, previously private to session restore) is now exported and used by the API client, collapsing concurrent refreshes into one network call. Pairs with backend-core 0.1.73's 60s server-side reuse grace (covers multi-tab races the per-tab promise can't).

**Propagation:**
- Severity: HIGH (admin session drops mid-use) · Layers: frontend (`lib/authenticated-api.ts`, `lib/restore-auth-session.ts`) — pairs with backend-core 0.1.73
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the files


## [0.1.49] — 2026-07-14

### Fixed
- **`crypto.randomUUID` crash in insecure contexts** (`lib/idempotency.ts`, `lib/analytics.ts`): `crypto.randomUUID` only exists in a secure context. `localhost` qualifies, but a LAN IP over plain HTTP (e.g. testing the dev server from a phone at `http://192.168.x.x:3102`) does not — so the call threw `crypto.randomUUID is not a function` and crashed the page. `idempotency.ts` now feature-tests with `typeof crypto.randomUUID === "function"`, and `analytics.ts` gained a matching RFC-4122 v4 fallback for its session id. Production (HTTPS) was never affected; this only bit non-secure dev/LAN testing.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`lib/idempotency.ts`, `lib/analytics.ts`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the two files

## [0.1.48] — 2026-07-12

### Fixed
- **Product image upload dead-click at the limit** (`AdminProductEditor`): when a product already held `MAX_PRODUCT_IMAGES` (8), the upload dropzone still rendered a "Browse Files" affordance whose `<input>` was `disabled`, so clicking it silently did nothing (no file dialog, no message — read as a broken upload button). At the limit the dropzone now renders an explicit "Maximum 8 images — remove one to add more" state and the "Add more" tile is hidden, so a disabled input is never presented as clickable. Below the limit, behaviour is unchanged.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`components/admin/AdminProductEditor.tsx`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the file

## [0.1.47] — 2026-07-11

### Added
- **HSN autofill in the product editor** (`AdminProductEditor`): a "Suggest HSN from product name" action under the (now explicitly optional) HSN field queries `GET /admin/products/hsn-suggestions` and renders click-to-fill code+description chips. Typing digits first suggests by code prefix instead.

### Changed
- **FSSAI marked optional** across Admin → Settings → Store (`StoreSettingsPanel`): field label/help text, the missing-fields warning no longer counts FSSAI, and the GST-toggle description reads "Requires GSTIN and full seller details (FSSAI optional)".
- Fulfillment panel invoice tooltip updated — HSN/FSSAI never block generation; the only stall cause left is an incomplete store GST profile (pairs with backend-core 0.1.71's optional-HSN + self-heal fixes).

**Propagation:**
- Severity: NORMAL · Layers: frontend (`components/admin/{AdminProductEditor,StoreSettingsPanel,AdminOrderFulfillmentPanel}.tsx`) — pairs with backend-core 0.1.71
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the files

## [0.1.46] — 2026-07-11

### Added
- **GST invoicing toggle in Admin → Settings → Store** (`StoreSettingsPanel`). A switch (persisted via `PATCH /admin/settings/cod` `gstInvoicingEnabled`) that turns GST invoicing on/off live — no backend restart. When on, the GSTIN/FSSAI compliance fields appear and invoices generate for new orders; when off, they're hidden. Replaces the old read-only "GST invoicing is disabled in backend store config" message (which required editing `.env`). Loads the effective value from the COD-settings endpoint.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`components/admin/StoreSettingsPanel.tsx`) — pairs with backend-core 0.1.70
- Migration: NO · Flag: merchant DB toggle · Design impact: none · Breaking: NO
- Rollback: revert the file

## [0.1.45] — 2026-07-10

### Fixed
- **Admin Orders search no longer refetches (and blanks the table) on every keystroke.** `AdminOrdersList` bound the search box directly to the committed query, so each character triggered a fresh `/admin/orders` fetch + loading skeleton — which read as the whole page refreshing. Now decoupled into `searchInput` (live text) vs `search` (committed): the query runs on Enter or blur, matching the Shipments/Payments pattern. Typing is smooth; no mid-type refetch.
- **"Print invoice" self-enables when the invoice lands.** `AdminOrderFulfillmentPanel` now polls the order (every 5s, up to ~1 min) while the invoice PDF is still generating, so the button enables automatically instead of staying disabled behind "still being generated" until a manual refresh. Tooltip updated to point at the real stall cause (missing product HSN codes / incomplete store GST profile) if it never enables.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`components/admin/AdminOrdersList.tsx`, `components/admin/AdminOrderFulfillmentPanel.tsx`) — pairs with backend-core 0.1.69
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the files
- Client theme note (raghava): the storefront `/gallery` page was made dynamic (`force-dynamic` / `cache: no-store`) so the Admin → Gallery toggle + newly uploaded images reflect immediately instead of being an hour stale (ISR `revalidate 3600`). That page is per-client theme — apply the same to any other client that ships a gallery page.

## [0.1.44] — 2026-07-10

### Added
- **Local Delivery admin + storefront surfaces** (pairs with backend-core 0.1.68):
  - **Admin → Settings → Local Delivery** (`app/(admin)/admin/settings/local-delivery/page.tsx`, `components/admin/LocalDeliverySettingsPanel.tsx`, settings layout nav entry): master toggle, pincode rows each with an optional per-pincode fee (blank = default fee, ₹20 default), default fee, free-above threshold, estimated days. `settings:read/write`.
  - **Fulfillment panel local branch** (`AdminOrderFulfillmentPanel`): LOCAL orders show a "Local delivery" badge, the delivery address + phone prominently, a **Print invoice** primary action (opens the GST PDF print-ready; download fallback when popups are blocked), local COD copy ("captured when you mark DELIVERED"), and hide Ship / Schedule pickup / Print label / Sync / AWB / shipment chips entirely. Status is advanced via the existing "Update order status" dropdown — each change fires customer notifications server-side.
  - **Order detail panels**: Shipment card reads "Local delivery — no courier shipment"; Packing box card reads "no courier dimensions needed" (backend skips cartonization for LOCAL orders).
  - **Orders list + board**: LOCAL badge in the shipment column / "Local delivery — fulfil directly" card chip.
  - **Checkout** (`CheckoutForm`): green "Local delivery — delivered directly by the store" note when the quote provider is LOCAL; provider type unions widened (`DeliveryRates`, order/prepare inputs, `AdminOrderDetail`, `OrderSummary.isLocalDelivery`).
  - **Account order detail (default theme)**: "Delivery" card for local orders explaining no courier tracking number exists.
- **`ShippingProviderEnum` cleanup**: `SELF` (never used) removed from all frontend type unions + labels; `LOCAL` → "Local delivery" label added.

**Propagation:**
- Severity: NORMAL (dormant until the merchant whitelists pincodes) · Layers: frontend (`lib/admin-api.ts`, `lib/orders-api.ts`, `lib/shipping-provider-labels.ts`, `types/{cart,admin-order}.ts`, `components/admin/{LocalDeliverySettingsPanel,AdminOrderFulfillmentPanel,AdminOrderDetailPanel,AdminOrdersList,AdminOrderBoard}.tsx`, `components/checkout/CheckoutForm.tsx`, `app/(admin)/admin/settings/**`) — pairs with backend-core 0.1.68
- Migration: NO · Flag: merchant DB toggle (Admin → Settings → Local Delivery) · Design impact: none (token-styled) · Breaking: NO
- Rollback: revert the files
- Theme note: the account order-detail "Delivery" card lives in the per-client theme (`app/(account)/orders/[id]/page.tsx`) — hand-carry the equivalent edit to each client's theme copy.

## [0.1.43] — 2026-07-09

### Fixed
- **Admin fulfillment panel treats a delivered package as delivered** (`AdminOrderFulfillmentPanel`). Once the order **or the shipment** is DELIVERED: the Ship order / Schedule pickup / Print label step cards are replaced with a "package has been delivered" note, and **Cancel order** is no longer offered (previously a delivered package whose order status lagged at SHIPPED still showed all fulfilment steps + Cancel). The **Sync** action now stays available on a DELIVERED shipment while the order still lags — it is the manual repair path that promotes the order to DELIVERED (pairs with backend-core 0.1.66).

**Propagation:**
- Severity: NORMAL · Layers: frontend (`components/admin/AdminOrderFulfillmentPanel.tsx`) — pairs with backend-core 0.1.66
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the file

## [0.1.42] — 2026-07-08

### Fixed
- **Exclude `app/(storefront)/gallery/**` from core** (`core-manifest.json`). The per-client storefront gallery PAGE (see frontend-core 0.1.41 — the page is theme, not core) was otherwise caught by the broad `app/**/page.tsx` core include, so a client that added its own `/gallery` page tripped `core-drift`. Now excluded like the other storefront theme pages; each client owns its gallery page freely.

**Propagation:**
- Severity: LOW (manifest-only; unblocks per-client gallery pages) · Layers: `core-manifest.json`
- Migration: NO · Flag: none · Breaking: NO
- Rollback: revert the manifest line

## [0.1.41] — 2026-07-08

### Added
- **Gallery admin console + client (pairs with backend-core 0.1.64).** New **Gallery** section in the admin sidebar (`components/admin/AdminGalleryManager.tsx` + `app/(admin)/admin/gallery/page.tsx`, gated by the new `gallery` route key → `settings:` permission): upload images (multipart → Cloudflare R2), edit caption + alt text inline, show/hide, reorder, delete, and a "Show gallery on storefront" toggle (writes `StoreSettings.galleryEnabled`). New `lib/gallery-api.ts` (public `fetchPublicGallery` + admin helpers). `PublicStoreConfig.galleryEnabled` added to `lib/storefront-settings.ts` so the storefront can gate the `/gallery` route + nav link. The storefront `/gallery` PAGE itself is **per-client theme** (each client builds its own layout) — not shipped in core.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`lib/gallery-api.ts`, `lib/storefront-settings.ts`, `lib/permissions.ts`, `components/admin/{admin-nav-config,AdminGalleryManager}`, `app/(admin)/admin/gallery`) — requires backend-core 0.1.64
- Migration: NO · Flag: `StoreSettings.galleryEnabled` (merchant toggle) · Design impact: none new (uses existing tokens) · Breaking: NO
- Rollback: revert the listed files
- Note: the customer-facing `/gallery` page + nav link live in each client's theme; a client opts in by adding the page (see raghava) and the merchant flipping the Admin → Gallery toggle.

## [0.1.40] — 2026-07-08

### Added
- **`formatPrice` unit test** (`lib/format-price.test.ts`) — locks the 0.1.39 whole-rupee behaviour (no `.00` on whole amounts, two decimals on fractional, en-IN lakh grouping, explicit-currency path). Core test → syncs + drift-gated.
- **`--success` registered in the design-token contract** (`design-tokens.contract.json` `requiredTokens`) — `check-token-contract.sh` now fails any client whose `globals.css` omits it, guaranteeing the 0.1.39 checkout/auth confirmation text themes correctly everywhere.

### Changed
- **`design-tokens.contract.json` is now a core-synced path** (added to `core-manifest.json` `frontendCore.include`). Token-contract changes propagate to every client automatically instead of being hand-copied; each client still supplies the token *value* in its own `globals.css`.

### Docs
- CSP references corrected across `CLAUDE.md`, `frontend/docs/CSP_QUICK_REFERENCE.md`, and `frontend/docs/CSP_AND_THIRD_PARTY_INTEGRATION_GUIDE.md` to match the 0.1.39 `next.config.ts`: `'unsafe-eval'` is **dev-only** (Next.js dev runtime / React Refresh) and `upgrade-insecure-requests` is **prod-only**. The "never use `unsafe-eval`" rule now reads "never in production."
- `PLATFORM_VERSIONING_AND_SYNC_GUIDE.md` §5 documents the now-synced contract file and the `--success` token.

**Propagation:**
- Severity: LOW (test + contract + docs; no runtime behaviour change beyond what 0.1.39 shipped) · Layers: frontend (`lib/format-price.test.ts`, `design-tokens.contract.json`, `core-manifest.json`) + docs
- Migration: NO · Flag: none · Breaking: NO
- Design impact: none new — `--success` was already added in 0.1.39; this only enforces it via the contract
- Note: the contract file was NOT previously synced, so the *first* sync that carries the new manifest can't also carry the contract (the delta is computed from the client's pre-sync manifest) — the `--success` contract line is hand-delivered on the 0.1.40 sync branch; from 0.1.41 on, contract changes sync automatically
- Rollback: revert the listed files

## [0.1.39] — 2026-07-08

### Changed
- **De-hardcoded the shared checkout + auth engine to design tokens.** The template was seeded from a produce client and had that client's green palette baked as literal hex (`#23403d`, `#eff5ee`, `#767676`, `#ec6e55`, cream/border greys, `#00aa63`) directly in the shared (synced) checkout and auth surfaces — so a maroon/cream client's checkout/auth rendered green regardless of its theme. All ~190 hardcoded colour classes across `app/(auth)/{layout,login/page,register/page}.tsx`, `app/(storefront)/checkout/{page,payment/page,success/page}.tsx`, `components/checkout/CheckoutForm.tsx`, and `components/cart/CartLineProductDetails.tsx` are now semantic tokens: brand green → `primary`, coral hover → `accent`, greys → `muted-foreground`, panels → `secondary`, field/section fills → `muted`, borders → `border`, white surfaces → `card`, success green → the new `success` token. No logic/markup change — className-only. Each client's checkout/auth now auto-adopts its own theme (raghava stays green; sbgs renders maroon/cream).

### Added
- **New `success` design token.** `--success` / `--color-success` for confirmation text (OTP sent, password reset, order placed) that was previously the literal `#00aa63`. Added to the template default theme; each client sets its own value in `app/globals.css` (design layer).
- **`ProductCategory.parentId`** (`types/product.ts`) — surfaces category hierarchy to the storefront/admin.

### Fixed
- **`formatPrice` renders whole-rupee amounts without `.00`** (`₹450`, not `₹450.00`); fractional amounts keep two decimals.
- **Wishlist frontend contract now matches backend-core 0.1.63.** `WishlistItem.product` is the full card-ready `Product` (so `/wishlist` renders the standard `ProductCard`); add-to-wishlist returns the lighter `WishlistItemSummary` (`lib/wishlist-api.ts`).
- **CSP dev ergonomics** (`next.config.ts`): `'unsafe-eval'` allowed in the script-src **only** in development (Next.js dev runtime / React Refresh); `upgrade-insecure-requests` emitted **only** in production (localhost dev is http). Production CSP is unchanged.

**Propagation:**
- Severity: NORMAL · Layers: frontend (the 8 engine files above + `types/product.ts`, `lib/format-price.ts`, `lib/wishlist-api.ts`, `next.config.ts`)
- Migration: NO · Flag: none · Breaking: NO
- Design impact: YES — adds one token, `--success`. The core-sync writes engine files that use `text-success`; each client must define `--success` in its `app/globals.css` (design layer). Template default + both existing clients (raghava `#00aa63`, sbgs `var(--brand-green)`) already carry it; new clones inherit it from the template default theme.
- Rollback: revert the listed files (and drop the `--success` token if desired)
- Note: the de-hardcode is what lets a non-green client's checkout/auth match its brand. Clients that had accepted the green hardcodes see no change if their `primary`/`accent`/etc. already equal the old hex (raghava does).

## [0.1.38] — 2026-07-08

### Changed
- **Removed the legally-risky "Chemical Free" claim from shared core copy.** The template was seeded from a produce client and carried absolute "Chemical Free" / "100% Chemical Free" claims in core (synced) surfaces — inaccurate/legally-risky and imposed on every client. Neutralised to accurate, premium wording: `app/layout.tsx` (root SEO → "Premium naturally grown, lab-tested products"), `products/page.tsx` (title "Shop Naturally Grown & Natural Products", meta, "100% / Naturally Grown" stat), `categories/[slug]/page.tsx` (title + "Naturally Grown Category"), `search/page.tsx`, `products/[slug]/page.tsx` (trust badge → "Naturally Grown"), `components/cart/CartWorkspace.tsx` (trust badge), `components/shared/SearchInput.tsx` (placeholder), `components/admin/AdminProductEditor.tsx` (name/slug placeholders), `components/admin/AdminProductsList.tsx` (filter label — `value="organic"` enum unchanged), and `lib/cart-line-display.test.ts` (fixtures). Per-client storefront copy (home/about/legal/footer) lives in the design layer and is each client's own — not touched by this core change.

**Propagation:**
- Severity: NORMAL (copy only; removes a risky marketing claim) · Layers: frontend (the core files listed above)
- Migration: NO · Flag: none · Design impact: none (token-styled; wording only) · Breaking: NO
- Rollback: revert the listed files
- Note: existing clients that want brand-specific wording should override in their design layer (`lib/content.ts`); this only changes the shared default. Template seed copy in the design-layer files (home/about/legal) still references the old phrasing and is a separate hygiene item for future clones.

## [0.1.37] — 2026-07-07

### Added
- **Packing weights in the admin (pairs with backend-core 0.1.61).** `BoxPresetsPanel`: each carton preset can now carry an optional **Box weight (g)** — weigh one packed-but-empty carton and enter it; a new **Packaging Weight** section sets the store-level flat override (empty = automatic surface-area estimate). Panel copy explains that couriers weigh the sealed parcel and that this weight is included in every quote/booking. `AdminBoxPresetsSettings`/`BoxPreset` types extended (`boxWeightGrams`, `packagingWeightGrams`).
- **"Packing box" card shows the declared parcel weight split.** Order detail now renders `packagingWeightGrams` ("Incl. packaging: X g") alongside the total sealed-parcel weight, so the merchant sees exactly what was declared to the courier.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`components/admin/BoxPresetsPanel.tsx`, `components/admin/AdminOrderDetailPanel.tsx`, `lib/admin-api.ts`)
- Migration: NO · Flag: none · Design impact: none (token-styled) · Breaking: NO — requires backend-core 0.1.61 for the new fields (older backends simply omit them)
- Rollback: revert the three files

## [0.1.36] — 2026-07-04

### Fixed
- **Deactivated products no longer linger on the storefront during client-side navigation.** Server rendering was already fresh (dynamic pages, no-store fetches, backend cache invalidation on deactivate) — the staleness was Next.js's client-side **Router Cache** replaying visited/prefetched RSC payloads until a hard refresh. `next.config.ts` now sets `experimental.staleTimes = { dynamic: 0, static: 60 }`: every client-side navigation refetches the page from the server, so admin changes (deactivations, price edits, stock) appear on the customer's very next navigation.
- **Auth pages mobile padding** — admin sign-in and reset-password cards used a fixed `p-8`; now `p-5 sm:p-8` + `min-w-0`, matching the customer login/register pages.

### Changed
- **Category image is now upload-only — exactly like product images.** The "Image URL" paste fields are gone from BOTH the category editor page and the quick-create/edit modal (`AdminCategoryForm`). In their place: a file picker (JPEG/PNG/WebP/AVIF), live thumbnail preview, and a Remove button. Edit mode uploads immediately to `POST /admin/categories/:id/image/upload` (replaces + deletes the old CDN object); create mode holds the file and uploads right after the category is created (a failed upload surfaces a toast, never rolls back the category); Remove clears `imageUrl` (PATCH `null`) so the storefront falls back to the neutral placeholder.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`next.config.ts`, auth pages, `AdminCategoryEditor`, `AdminCategoryForm`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the five files
- Note: `staleTimes.dynamic: 0` trades a little navigation snappiness for storefront correctness — server responses are still fast (backend Redis list cache, 60s TTL, invalidated on writes).

## [0.1.35] — 2026-07-04

### Added
- **"Notify me about new orders" panel** (Admin → Settings → Notifications, above the store-wide routing). Personal per-admin opt-in with EMAIL / WHATSAPP / SMS channel checkboxes, wired to `GET/PATCH /admin/me/notification-preferences`. Saves instantly on toggle; WhatsApp/SMS options are disabled with a hint when the admin account has no phone number; enabling with nothing selected defaults to EMAIL; a failed save reloads server truth so the toggles never lie.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`components/admin/AdminMyOrderAlertsPanel.tsx`, notifications settings page)
- Migration: NO · Flag: none (per-admin opt-in, OFF by default) · Design impact: none · Breaking: NO
- Rollback: revert the two files
- Pairs with backend-core 0.1.57 (prefs endpoints + AdminNewOrder fan-out).

## [0.1.34] — 2026-07-04

### Fixed
- **Mobile overflow, closed for good across admin + ops (115 spots in 42 files).** 0.1.32 clamped `AdminSection`, but the same defect lived in every other implicit grid: `grid gap-N` without `grid-cols-1` creates an implicit `auto` track that grows to its content — `min-w-0` on children cannot help because the TRACK itself inflates past the viewport (why the order-detail page still clipped on phones after the child-level fixes). Mechanical sweep: every `className="grid gap-…"` in admin/ops components and pages is now `grid min-w-0 grid-cols-1 gap-…` (`grid-cols-1` = `minmax(0,1fr)`, clamps to container; existing `sm:`/`lg:` column overrides untouched). Covers the order detail page + fulfillment panel (the reported surface) and 40 other files.

**Propagation:**
- Severity: NORMAL · Layers: frontend (admin/ops components + pages, structural classes only)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the sweep commit
- Pairs with backend-core 0.1.55 (shipment-sync 500 fix).


## [0.1.33] — 2026-07-04

### Added
- **Footer social icons are now real, merchant-managed links.** The F/I/T placeholder circles are replaced with official Facebook / Instagram / WhatsApp brand glyphs from `react-icons` (new pinned dependency 5.5.0 — the sanctioned exception to the Lucide-only rule, used ONLY for brand logos; imports are tree-shaken). Facebook/Instagram URLs come from the new Admin → Settings → Store fields (via `GET /store/config`); the WhatsApp icon opens `wa.me/<contactPhone>` using the same number shown in the footer (bare 10-digit numbers get +91). Icons render only when configured — no dead links.
- **Admin → Settings → Store: "Facebook Link" and "Instagram Link" fields** (blank clears the link and hides the icon; helper text explains WhatsApp needs no link).
- **Category image upload in the admin category editor.** Single optional image with instant preview: edit mode uploads immediately to `POST /admin/categories/:id/image/upload` (same CDN pipeline as product images); create mode holds the file and uploads right after the category is created (an upload failure surfaces a toast but never rolls back the category). Storefront category cards now show the merchant image when set and the neutral product placeholder when not — the hardcoded Unsplash stock-photo fallbacks in `lib/categories.ts` are gone.

### Changed
- **"Resend notification" resends the order's CURRENT status** — the button no longer hardcodes `OrderConfirmed`; the backend derives the template from the live order status (backend-core 0.1.51). Tooltip updated accordingly.
- **Admin API client retries idempotent GETs once after a 429** (1.2s delay). Combined with the backend admin rate-limit raise (backend-core 0.1.51), rapidly switching admin sections no longer flashes "Something went wrong" across panels. (The dashboard/analytics panels were always wired to real endpoints — the rate-limit bursts were killing their calls.)

### Fixed
- **Admin coupons page looked completely broken — active coupons (e.g. FREEDELIVERY) missing.** The page's date range (default: last 7 days) was passed into the coupon LIST, the Total/Active/Expired KPI counts, and the CSV export — and the backend's `from/to` filters coupons by `createdAt`, so every coupon created before the window silently vanished while still being active. The list and export now always show ALL coupons; Total/Active/Expired KPIs are point-in-time; only usage analytics (Total Uses / Total Discounts) stay range-scoped.
- **Coupons no longer stick across checkout visits.** The backend keeps `couponId` on the cart until an order is created, so a coupon applied in an abandoned checkout silently carried over to the next visit/order. Checkout now clears any leftover coupon once on mount (idempotent; guests get their reserved usage released), guards against clobbering a coupon applied during the visit, and re-syncs the cart after the reset to close the stale-fetch race.
- **Add to cart / Buy now buttons look right.** `AddToCartButton` wrapped its `<button>` in a stray `grid` div, so `flex-1`/`shrink-0` on the button never reached the flex row (unequal widths), and the default icon rendered with no gap beside the label. The button is now the root element; PDP CTAs got `gap-2 px-6 shadow-sm` + disabled styling, and Buy now uses a lightning icon instead of a second cart icon.
- **Mobile menu no longer pops the keyboard.** Opening the storefront mobile menu auto-focused the search field, which immediately raised the software keyboard over the menu. The autofocus is removed — tap the field to search.
- **Product detail "Additional Information": Origin row removed** (Category / Certification / Storage remain).

**Propagation:**
- Severity: NORMAL · Layers: frontend (storefront + admin components, `lib/storefront-settings.ts`, `lib/admin-api.ts`)
- Migration: NO · Flag: none · Design impact: none (brand glyphs inherit the token palette) · Breaking: NO
- Rollback: revert the listed files
- Pairs with backend-core 0.1.51 (StoreSettings social-link columns + /store/config exposure).

## [0.1.32] — 2026-07-04

### Added
- **Variant selection directly on product cards.** The variant chips ("250gms / 500gms / 1kg") are now buttons: tapping one switches the displayed price/strikethrough/discount badge and the Add button adds that exact variant to the cart — no detail-page detour to buy a specific size. Chips render in the merchant's admin sort order (the backend already orders variants by `sortOrder`, then price); up to 4 chips show, extra variants collapse into a "+N" link to the detail page. Selection logic extracted to `lib/product-card-variants.ts` with unit tests. Mobile-optimized: ≥28px chip tap targets, wrapping price/Add row (50vw cards can't fit both on one line), tighter padding, `min-w-0` guards.

### Fixed
- **Mobile overflow hardening across admin/ops sections (the "broken padding" class of bugs).** Root cause fixed at the source: `AdminSection`'s root was `grid` with an *implicit* auto column — implicit tracks size to content, so any wide child (data table, long AWB/email, unwrapped filter row) inflated the whole section past the mobile viewport; the shell's `overflow-x-hidden` then clipped the right edge, which read as broken padding. Now `grid grid-cols-1 min-w-0` (`grid-cols-1` = `minmax(0,1fr)` — clamps to container). Same hardening on the other implicit-grid card roots (`AdminMutationPanel`, orders filter card, `AdminOrderDetailPanel`, `OpsSessionPanel`, ops-ui card) and `AdminTableScroll` (`min-w-0 max-w-full`). Return-request status stepper scrolls horizontally on narrow phones; shipment drawer `Row` values wrap with `break-words`; coupon Discount-Type cards shrink correctly in their 3-column mobile grid.
- **Sidebar Orders badge + bell are now genuinely live.** Poll tightened 60s → 20s (the count query is `limit=1`, meta.total only), added a `window focus` listener (`visibilitychange` never fires when switching between desktop windows — the tab stays "visible"), refresh on every in-console route change, and the open bell panel itself now refetches on admin data mutations + a 20s poll instead of only on open/manual refresh.

**Propagation:**
- Severity: NORMAL · Layers: frontend (admin/ops components) · Migration: NO · Flag: none
- Design impact: none (structural classes + polling only) · Breaking: NO
- Rollback: revert the 11 component files
- Pairs with backend-core 0.1.50 (BullMQ jobId fix — the backend half of "notifications not arriving").

## [0.1.31] — 2026-07-03

### Changed
- **Admin badge counts are now live.** The sidebar Orders badge + bell count refetch (1) instantly after any in-app order mutation via the `notifyAdminDataChanged` bus, (2) every 60s in the background (skipped while the tab is hidden), and (3) immediately when the tab regains focus — no more page refresh to see new orders.
- **"Request refund" removed from the fulfilment panel** — refunds are issued via "Cancel order" (auto-refunds prepaid); a standalone refund action on a live order invited mistakes. Refund state still shows in the payment chip; the backend refund route remains available to the status-management surface.
- **"Retrigger email" → "Resend notification"** (with a tooltip explaining what it resends).

### Fixed
- Coupon panel on admin order detail now populates (backend-core 0.1.46 stopped stripping the `coupon` object) — FREE_SHIPPING coupons render as "Free Shipping".

**Propagation:**
- Severity: NORMAL · Layers: frontend (`components/admin/{AdminConsoleShell,AdminOrderFulfillmentPanel}.tsx`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the two files
- Pairs with backend-core 0.1.46.

## [0.1.30] — 2026-07-03

### Changed
- **Cart page promo-code box removed** — coupon entry lives at checkout only (`CheckoutForm` keeps apply/remove). The cart summary is a clean recap; an applied coupon still shows as the Discount line. Dead coupon state/handlers/imports stripped from `CartWorkspace`.

### Fixed
- **Admin fulfilment panel hides Ship/Schedule-pickup/Print-label entirely on cancelled/refunded orders** (and cancelled shipments), replaced by a terminal notice — pairs with the backend 409 guards (backend-core 0.1.44). `InfoChip` values now wrap (`min-w-0 break-words`) so long mono AWBs can't inflate the panel.
- **Mobile viewport overflow sweep (admin + storefront):**
  - Admin orders list: date/export filter rows stack in a 2-col grid on phones (was a fixed non-shrinking flex row that pushed the page wider than the screen).
  - Admin order detail + product editor: `min-w-0` on all layout-grid children (grid items default to `min-width:auto`; wide content — tables, mono refs, long slugs — inflated columns past the viewport and got clipped by the shell's `overflow-x-hidden`).
  - Checkout: progress-stepper connectors narrowed on phones (4 steps + labels now fit 375px); `min-w-0` wrappers on the checkout grid children (form + sidebar) and the cart Order Summary column.
- **Generic-500 companion:** the backend's new generic 500 message added to `GENERIC_BACKEND_MESSAGES` so ops/admin panels don't echo it as a redundant "Server: …" detail line.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`components/cart/CartWorkspace.tsx`, `components/admin/{AdminOrderFulfillmentPanel,AdminOrderDetailPageClient,AdminOrdersList,AdminProductEditor}.tsx`, `app/(storefront)/checkout/page.tsx`, `lib/error-messages.ts`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the listed files
- Pairs with backend-core 0.1.44.

## [0.1.29] — 2026-07-03

### Added
- **Header mini-cart dropdown** (`components/cart/CartDropdown.tsx`, new). Clicking the cart icon now opens a small popover anchored directly below the icon — current cart lines (thumbnail, name, variant · qty × unit price, line total), subtotal, empty state, and a **Go to Cart** button — instead of navigating straight to `/cart`. Viewport-aware: fixed 320px panel on desktop, clamped to `calc(100vw-1.5rem)` on mobile so it never overflows; closes on outside tap/click and Escape; count badge and header price label preserved exactly (markup moved from `MainNav` into the trigger).

### Fixed
- **Order-detail invoice totals were horizontally clipped on mobile.** Subtotal/Discount/Shipping/Total lived inside the `overflow-x-auto` line-items table, so on narrow screens they scrolled out of view ("Subt…", "To…"). Totals now render as a static block OUTSIDE the scroll container (always fully visible); the Unit Price column folds into the item cell on mobile (`… each`), letting the table min-width drop 420→340px.
- **PDP overflowed the mobile viewport (content clipped at the right edge, no wrap).** Root cause: the gallery thumbnail strip (`overflow-x-auto`) sits inside a CSS-grid item, and grid items default to `min-width:auto` — the strip's intrinsic width inflated the column past the viewport, and the body's `overflow-x-hidden` clipped everything instead of scrolling. Added `min-w-0` to the PDP grid children (gallery + info panel). Same latent guard applied to the other grid-item scroll/flex containers: `AccountNav` (account grid child with `overflow-x-auto`), the account content column, and the cart items column.

**Propagation:**
- Severity: HIGH (PDP unreadable on phones) · Layers: frontend (`components/cart/CartDropdown.tsx` new, `components/layout/MainNav.tsx`, `components/layout/AccountNav.tsx`, `components/cart/CartWorkspace.tsx`, `app/(storefront)/products/[slug]/page.tsx`, `app/(account)/{layout.tsx,orders/[id]/page.tsx}`)
- Migration: NO · Flag: none · Design impact: uses existing palette tokens/hexes · Breaking: NO
- Rollback: revert the listed files

## [0.1.28] — 2026-07-03

### Added
- **"Return request update" row in Admin → Settings → Notifications per-template routing** — merchants can toggle Email / SMS / WhatsApp for return-decision notifications (backend-core 0.1.42 routes them via `send-primary`). WhatsApp requires the approved `return_request_update` Meta template; the existing provisioned/enabled guards apply as for every other row.

**Propagation:**
- Severity: LOW (one routing row) · Layers: frontend (`components/admin/NotificationsChannelPanel.tsx`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the file

## [0.1.27] — 2026-07-03

### Added
- **Merchant returns toggle + return-status UX** (pairs with backend-core 0.1.41):
  - Admin → Settings → Store Policies: new **"Allow Order Returns"** checkbox (`CodSettingsPanel`) saved via the cod-settings PATCH.
  - `PublicStoreConfig.returnsEnabled` (fail-closed `false`) via `useStoreConfig()`.
  - Customer order detail: **Return Request status card** (chip + filed date + reason + store note); the "Request a Return / Replacement" CTA renders only when returns are enabled, the order is DELIVERED, and no request is in flight — mirroring the server guards. `OrderSummary.returnRequests` typed.
  - Admin return detail: the status pills now offer only **valid next transitions** (mirrors the backend guard: `REQUESTED→APPROVED/REJECTED`, `APPROVED→PICKED_UP/REJECTED`, `PICKED_UP→REFUNDED`; terminals immutable) instead of every status.
- Order numbers are display-only on the frontend — the new random `ORD-XXXX-XXXX` format (backend-core 0.1.41) needs no frontend changes; verified nothing parses the format.

**Propagation:**
- Severity: NORMAL (additive UI; server enforces everything) · Layers: frontend (`components/admin/{CodSettingsPanel,AdminReturnDetailPanel}.tsx`, `app/(account)/orders/[id]/page.tsx`, `lib/{storefront-settings.ts,orders-api.ts}` + tests)
- Migration: NO · Flag: merchant toggle (default ON) · Design impact: none · Breaking: NO
- Rollback: revert the listed files

## [0.1.26] — 2026-07-03

### Changed
- **Order detail page redesigned as a modern SaaS-style document.** Sectioned cards (shared `DetailCard` shell) in the account palette:
  - **Header**: order number + colour-mapped status chip + placed date/payment mode; actions (Invoice PDF, Retry Payment, Cancel) grouped right; back-link to orders.
  - **Items**: each line shows the product image thumbnail (`next/image`, placeholder fallback), name, variant, qty × unit price and line total — and **deep-links to that product & variant on the storefront** (`/products/<slug>?variant=<id>`) when still purchasable (backend-core 0.1.40 enrichment). `ProductVariantSelector` now honours a `?variant=` query param (read from `window.location` on mount — no `useSearchParams`, so the PDP stays statically cacheable with no Suspense requirement).
  - **Invoice**: proper invoice-style `<table>` (Item / Qty / Unit Price / Amount) with Subtotal, Discount (green, coupon code chip), Shipping ("Free" at 0) and accent Total in the footer; shows invoice number + issue date and a Download PDF action when `invoice.hasPdf`. Mobile: horizontal scroll.
  - **Tracking**: timeline list with dot markers (latest highlighted); address card; return-request form restyled. All action feedback (cancel, return submit, invoice download) now uses toasts.
  - Shared status helpers extracted to `lib/order-status-ui.ts` (used by orders list + detail). `OrderLineItem` gains optional `productSlug`/`imageUrl`/`isPurchasable`; `OrderSummary` gains `createdAt`.

**Propagation:**
- Severity: NORMAL (visual; additive types) · Layers: frontend (`app/(account)/orders/[id]/page.tsx`, `app/(account)/orders/page.tsx`, `components/product/ProductVariantSelector.tsx`, `lib/{orders-api.ts,order-status-ui.ts}`)
- Migration: NO · Flag: none · Design impact: account palette tokens/hexes · Breaking: NO
- Rollback: revert the listed files
- Pairs with backend-core 0.1.40 (order item PDP enrichment).

## [0.1.25] — 2026-07-03

### Fixed
- **Order detail page crashed with "useStoreConfig must be used within StoreConfigProvider".** The `(account)` route group's layout didn't mount `StoreConfigProvider` — only the storefront layout did — so `/orders/[id]` (whose `OrderReviewPrompt` reads `useStoreConfig().reviewsEnabled`) threw the error boundary on every visit. The account layout now mirrors the storefront layout: it fetches categories + public store config and wraps everything in `StoreConfigProvider`.
- **Account pages now share the storefront chrome.** The same fix adds the site `Header` (nav, search, cart) and `Footer` to all account pages (`/dashboard`, `/orders`, `/orders/[id]`, `/addresses`, `/settings`), which previously rendered as bare standalone pages. Session bootstrap in the Header and the AccountGuard share the same deduped customer restore, so no double refresh-token consumption.

**Propagation:**
- Severity: HIGH (order detail page was broken for customers) · Layers: frontend (`app/(account)/layout.tsx`)
- Migration: NO · Flag: none · Design impact: none (uses existing chrome) · Breaking: NO
- Rollback: revert the file (restores the crash)
- Follow-up to 0.1.24 (account redesign).

## [0.1.24] — 2026-07-03

### Added
- **Customer account area redesigned as a modern SaaS-style profile** (all in the existing brand palette):
  - **`AccountNav`** (new, `components/layout/AccountNav.tsx`): icon nav with active-route highlight; desktop sidebar gets a profile card (avatar initial, name, contact) and a **Sign out** action; mobile keeps a compact horizontal pill bar.
  - **Addresses** now has its own page (`/addresses`, new): card-grid address book with Default badge, set-default / edit / delete, inline add/edit form (react-hook-form + zod), toast feedback. Moved out of Settings; dashboard quick-link now points at it (was `/settings`).
  - **Settings** rebuilt: sectioned Profile card (name/email) and a **Mobile Number card — add, change, or remove the login phone** (backend-core 0.1.39). Removal shows a confirm explaining OTP sign-in is lost; server refuses removal when the phone is the only sign-in identifier. Addresses shortcut card links to the new page.
  - **Order History** restyled: status chips (colour-mapped per status), order date + payment mode, invoice download + View actions as proper buttons, skeletons/empty states in the account palette.

**Propagation:**
- Severity: NORMAL (visual + additive; API surface unchanged except `phone` on the profile PATCH) · Layers: frontend (`components/layout/AccountNav.tsx` new, `app/(account)/{layout,dashboard/page,orders/page,settings/page}.tsx`, `app/(account)/addresses/page.tsx` new, `lib/users-api.ts`)
- Migration: NO · Flag: none · Design impact: uses the existing storefront palette tokens/hexes · Breaking: NO
- Rollback: revert the listed files
- Pairs with backend-core 0.1.39 (phone add/update/remove on `PATCH /users/me`). NOTE: this tag also delivers 0.1.23 (variant "Deactivate instead?" flow), whose tag was never pushed.

## [0.1.23] — 2026-07-03

### Added
- **"Deactivate instead?" flow on variant delete.** When deleting a variant returns the 409 (it appears in existing orders and must be preserved for invoices/history), the product editor now offers a confirm dialog explaining the trade-off and — on confirm — PATCHes `isActive: false`. The variant disappears from the storefront and (per backend-core 0.1.38) from live customer carts; already-placed orders keep flowing untouched. Success toast: "Variant deactivated — removed from storefront and customer carts."

**Propagation:**
- Severity: NORMAL (UX for the 409 path) · Layers: frontend (`components/admin/AdminProductEditor.tsx`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the file
- Pairs with backend-core 0.1.38 (deactivation cart purge + checkout inactive-item guard).

## [0.1.22] — 2026-07-03

### Fixed
- **Specific 409/400 backend explanations are no longer swallowed by generic copy.** `getApiErrorMessage` mapped every `CONFLICT` to "This action conflicts with the current state…" and every `VALIDATION_ERROR` to "Please check the highlighted fields…" — so the variant-delete 409's clear "Cannot delete a variant that appears in existing orders. **Deactivate it instead.**" never reached the user, and fieldless `VALIDATION_ERROR`s (e.g. "Cannot delete the last variant of a product") showed "check the highlighted fields" with **nothing highlighted**. The mapper now surfaces specific crafted `CONFLICT`/`VALIDATION_ERROR` server messages (same rule `getApiErrorMessageWithHint` already used); schema-level "Request validation failed" keeps the generic copy, and when the backend DOES send field details the existing `useAdminFormValidation` highlighting/scroll behaviour is unchanged. One central fix — every call site (admin + storefront) benefits. Regression tests added.

### Changed
- **Toaster moved to the TOP-RIGHT and enlarged on desktop.** Mobile: spans the top with safe-area insets, compact sizing. Desktop: fixed ~440px column anchored top-right with larger text/padding so it's clearly visible on big screens. Slide-in now comes from the right.
- **Toast rollout across the remaining admin mutation panels.** Converted `AdminCategoryEditor`, `AdminCategoryForm`, `AdminOrderFulfillmentPanel`, `AdminOrderItemsPanel`, `AdminOrderStatusPanel`, `BoxPresetsPanel`, `CodSettingsPanel`, `InventorySettingsPanel`, `ShippingSettingsPanel` — error/success state now mirrors into global toasts and the in-panel/inline banners are removed. Combined with 0.1.20's conversions, every admin mutation surface (settings saves, product/category editing, order ship/cancel/status/items, box presets) now reports via the top-right toast. List/dashboard **load-failure** states intentionally remain inline (a 3s toast vanishing would leave a blank table with no explanation).

**Propagation:**
- Severity: HIGH (users couldn't see why deletes/saves were being refused) · Layers: frontend (`lib/error-messages.ts` + test, `components/ui/Toaster.tsx`, 9 × `components/admin/*.tsx`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the listed files
- Pairs with backend-core 0.1.37 (variant-delete 409) — the 409's "Deactivate it instead" now actually shows in the toast.

## [0.1.21] — 2026-07-03

### Fixed
- **VPS frontend build broke: `Module not found: Can't resolve '@/components/shared/Toaster'`.** 0.1.20 put the new `Toaster` in `components/shared/`, but that directory is **not** in the core sync manifest (only `components/{ui,layout,admin,product,cart,checkout}/**` are) — so `Toaster.tsx` never synced to client repos, while the core `app/layout.tsx` that imports it did. `next build` (run on deploy) failed on the dangling import. (Client `reliability-gates` doesn't run a full `next build`, so it slipped through.) Moved `Toaster.tsx` → `components/ui/Toaster.tsx` (a core-synced directory; a Toaster is a UI primitive) and updated the import. No behaviour change.

**Propagation:**
- Severity: HIGH (breaks the frontend production build on deploy) · Layers: frontend (`components/ui/Toaster.tsx` moved from `components/shared/`, `app/layout.tsx`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: n/a (roll up with 0.1.20). Note: `components/shared/**` remains outside the core manifest — new files there won't sync; keep shared core components under a manifested directory (`components/ui`, `components/layout`, …).

## [0.1.20] — 2026-07-03

### Added
- **Global toast/popup notification system** to replace the large top-of-page inline banners with a small, viewport-aware popup on the LEFT that auto-dismisses in ~3s. New: `stores/toast.ts` (store — auto-dismiss, duplicate-collapse, max-4 cap), `lib/toast.ts` (`toast.success/error/info/warning(...)` helper usable from any event handler), and `components/shared/Toaster.tsx` (framer-motion renderer, mounted once in the root layout). Responsive by viewport: on mobile it spans the bottom with insets and compact sizing; on desktop it's a fixed ~380px column anchored bottom-left. Brand-independent status colours, `aria-live` announcements, honours `prefers-reduced-motion`, click-to-dismiss.

### Changed
- **Converted the highest-traffic surfaces to toasts** (pattern for the rest): admin `AdminProductEditor` (the save/variant error+success banners → toasts, incl. the variant-delete failure), admin `StoreSettingsPanel` and `NotificationsChannelPanel` (in-panel error/success banners → toasts), and storefront `AddToCartButton` (success "Added to cart" + error toast, inline error removed). Inline **field-validation highlighting** is unchanged (still driven by `useAdminFormValidation`); only the big status banners moved to toasts.

**Propagation:**
- Severity: NORMAL (additive UX system; converted surfaces are backward-compatible) · Layers: frontend (`stores/toast.ts`, `lib/toast.ts` + test, `components/shared/Toaster.tsx`, `app/layout.tsx`, `components/admin/{AdminProductEditor,StoreSettingsPanel,NotificationsChannelPanel}.tsx`, `components/cart/AddToCartButton.tsx`)
- Migration: NO · Flag: none · Design impact: none (status colours are brand-independent; layout-neutral overlay) · Breaking: NO
- Rollback: revert the listed files (unmounting `<Toaster/>` disables it; other panels still use their inline banners)
- Pairs with backend-core 0.1.37 (variant-delete 409 fix — its clean error now shows as a toast in the product editor). Remaining admin panels still use inline banners and can be migrated incrementally by mirroring `error`/`success` state into `toast.*` and removing the banner JSX.

## [0.1.19] — 2026-07-03

### Fixed
- **Storefront header support phone is now merchant-managed, not hardcoded.** `components/layout/Header.tsx` hard-coded one client's "Call Us 24/7" number (and would ship it to every client via core sync). It now reads `contactPhone` from the public store config (`useStoreConfig()`) — the same source the Footer already uses — and hides the whole phone block (and its divider) when no number is set. Merchants edit it in **Admin → Settings → Store Profile**, alongside the store address.

### Changed
- **Re-added Contact Phone + Contact Email to the admin Store Profile panel.** `StoreSettingsPanel` previously showed a note saying these were "removed to simplify configuration"; they're now editable fields (loaded from `GET /admin/settings/store`, saved via the existing PATCH — backend already accepted `contactPhone`/`contactEmail`). This makes the header/footer contact details self-service for merchants, no backend seeding needed.

**Propagation:**
- Severity: NORMAL (removes a cross-client branding leak; adds merchant self-service) · Layers: frontend (`components/layout/Header.tsx`, `components/admin/StoreSettingsPanel.tsx`)
- Migration: NO · Flag: none · Design impact: none (header phone now data-driven; hidden when unset) · Breaking: NO
- Rollback: revert the two files
- No backend change: `StoreSettings.contactPhone`/`contactEmail` were already read/written by `/admin/settings/store` and exposed in `/store/config`. After sync, each merchant should set their number in Admin → Settings → Store Profile (until then the header phone block is simply hidden).

## [0.1.18] — 2026-07-02

### Fixed
- **Session-restore no longer spuriously logs out valid sessions on slow mobile networks.** `useAuthSessionRestore` raced the cookie-restore round-trip (refresh + profile fetch) against an **8s** deadline; on 3G/weak links the request eventually succeeds but the race already resolved `unauthorised`, so the hook cleared the session and **permanently blocked** any retry for that load — the "works on desktop, drops on mobile" report. Fixes: (1) deadline 8s → **15s** (a genuinely dead request still fails fast on its own, so this only helps slow-but-working connections); (2) the timeout now resolves a distinct `"timeout"` reason that the handler treats as a **soft, retryable** failure — it does not set `blocked` and does not clear a possibly-valid session, so a remount/navigation/nonce bump can try again. Only a definitive `unauthorised`/`invalid_token` still hard-clears + blocks.

**Propagation:**
- Severity: HIGH (valid sessions dropped on mobile) · Layers: frontend (`hooks/use-auth-session-restore.ts`, `lib/restore-auth-session.ts`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the two files
- Pairs with backend-core 0.1.36 (refresh cookie `SameSite=Lax`). Together they address the "logged out on refresh / after idle / only on mobile" reports.

## [0.1.17] — 2026-07-02

### Changed
- **Notifications panel is now MULTI-select (on/off per channel), not single-primary.** `NotificationsChannelPanel` renders independent Email / SMS / WhatsApp toggles per notification — a notification is sent to EVERY enabled channel. `primaryChannels` is now `Record<string, Channel[]>` (was a single value); the panel seeds from arrays (accepting legacy single-string values) and PATCHes arrays. Only provisioned channels are enableable; OTP rows show an amber hint when WhatsApp is selected but the ops `OTP_WHATSAPP_ENABLED` gate is off. `providerAvailability.otpWhatsappEnabled` added to the settings type.

**Propagation:**
- Severity: NORMAL (feature) · Layers: frontend (`lib/admin-api.ts`, `components/admin/NotificationsChannelPanel.tsx`)
- Migration: NO · Flag: n/a · Design impact: none (token-styled) · Breaking: NO (reads legacy single-string values)
- Rollback: revert the two files
- Pairs with backend-core 0.1.30 (multi-channel routing + fan-out).

## [0.1.16] — 2026-07-02

### Fixed
- **`OTP_WHATSAPP_ENABLED` now renders as a true/false dropdown in the Ops → Config editor** (added to `BOOLEAN_KEYS` in `lib/ops-config-fields.ts`). Previously it appeared as a plain text box. All notification toggles (`NOTIFY_*`, `OTP_WHATSAPP_ENABLED`) are now consistent boolean selects, saved to the DB overlay via the OTP-protected config-save. `WHATSAPP_OTP_COST_PAISE` stays a text input (numeric value).

**Propagation:**
- Severity: LOW (UX polish) · Layers: frontend (`lib/ops-config-fields.ts`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the one line
- Pairs with backend-core 0.1.26 (which defines the key).

## [0.1.15] — 2026-07-02

### Added
- **WhatsApp OTP cost card on Ops → Config.** `OpsConfigPagePanel` now fetches `GET /ops/notifications/whatsapp-otp-cost` (new `getWhatsappOtpCostClient` + `WhatsappOtpCostEstimate` type in `lib/ops-client-api.ts`) and renders a small read-only card showing estimated WhatsApp-OTP spend for the current billing cycle and all-time, plus the per-message rate. Best-effort — if the endpoint fails the card is hidden and the config page is unaffected. Shown regardless of whether OTP-over-WhatsApp is enabled (it reports historical sends).

**Propagation:**
- Severity: NORMAL (feature) · Layers: frontend (`lib/ops-client-api.ts`, `components/ops/OpsConfigPagePanel.tsx`)
- Migration: NO · Flag: n/a (read-only display) · Design impact: none (token-styled `OpsCard`/`OpsBadge`) · Breaking: NO
- Rollback: revert the two files
- Pairs with backend-core 0.1.26 (the endpoint + `OTP_WHATSAPP_ENABLED`/`WHATSAPP_OTP_COST_PAISE` keys).

## [0.1.14] — 2026-07-01

### Added
- **"Enable Customer Reviews" toggle in the admin settings panel.** `CodSettingsPanel` (Admin → Settings → COD & Sign-up) gains a Storefront Features card with a reviews on/off switch, wired to `GET`/`PATCH /admin/settings/cod` (`reviewsEnabled`). Replaces the build-time `FEATURE_REVIEWS_ENABLED` env flag — merchants turn reviews on/off themselves; the storefront (`reviewsEnabled` from `/store/config`) reflects it without a redeploy.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`components/admin/CodSettingsPanel.tsx`)
- Migration: NO · Flag: n/a (this IS the toggle UI) · Design impact: none (existing tokens) · Breaking: NO
- Rollback: revert the file
- Requires backend-core 0.1.23 (`StoreSettings.reviewsEnabled` + `/admin/settings/cod` field).

## [0.1.13] — 2026-07-01

### Added
- **Reviews visible on product cards + customer write-review UI.** `ProductCard` now renders the star `Rating` (avg + count) under the product name when `reviewsEnabled` and the product has approved reviews (the PDP header + `ProductReviewsSection` already showed reviews). New `OrderReviewPrompt` on the account order-detail page: for a **DELIVERED** order it fetches the reviewable products (`GET /reviews/eligible`) and renders a per-product star input + optional comment that submits via `POST /reviews`, with already-reviewed and pending-approval states. `reviews-api.ts` gains `getReviewableProducts` + `ReviewableProduct`. Consumes the new `rating`/`reviewCount` fields on the product list/detail responses.

**Propagation:**
- Severity: NORMAL (new feature) · Layers: frontend (`components/product/ProductCard.tsx`, `components/product/OrderReviewPrompt.tsx` [new], `lib/reviews-api.ts`, `app/(account)/orders/[id]/page.tsx`)
- Migration: NO · Flag: gated on `reviewsEnabled` from `GET /store/config` (driven by backend `FEATURE_REVIEWS_ENABLED`) · Design impact: none (uses existing `Rating` + tokens) · Breaking: NO
- Rollback: revert the listed files
- Requires backend-core 0.1.22 (rating aggregates + `/reviews/eligible`).

## [0.1.12] — 2026-06-30

### Added
- **Drag-and-drop variant ordering in the admin product editor.** The "Manage All Product Variants" table has a grip handle per row; dragging reorders variants (native HTML5 DnD, no new dependency), persists via `PATCH /admin/products/:id/variants/reorder` (optimistic, reverts on failure), and that order is what the storefront shows on the product page and product cards. `AdminProductVariant` carries `sortOrder`.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`lib/admin-api.ts`, `components/admin/AdminProductEditor.tsx`)
- Migration: NO · Flag: n/a · Design impact: none (uses existing tokens + Lucide `GripVertical`) · Breaking: NO
- Rollback: revert the two files · Requires backend-core 0.1.17.
- Note: storefront needed no change — adapters/selector already render variants in API order, which is now `sortOrder`.

## [0.1.11] — 2026-06-30

### Fixed
- **Compare-at price field no longer shows/sends a stale `0`.** `formatVariantCompareAtPriceInput` and the variant-table draft seeding now treat `compareAtPrice <= 0` as empty (legacy `0` data from the old backend bug), and `buildPrimaryVariantPricePatch` sends `null` for a blank/`0` field. Combined with backend-core 0.1.15 this stops the spurious "Compare-at price must be greater than the price" error on save and cleans the bad value.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`lib/admin-product-pricing.ts`, `components/admin/AdminProductEditor.tsx`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the two files · Requires backend-core 0.1.15.

## [0.1.10] — 2026-06-30

### Fixed
- **Admin product editor — "Manage All Product Variants" table no longer cramped on desktop.** The 11-column variant edit table was constrained to `min-w-[600px]` (~54px/column), squishing every input to an unusable box with truncated values. Widened the table to `min-w-[1180px]` and gave each editable cell a sensible min-width (SKU 110, Name 140, Price/Compare 104, Weight 84, L/W/H 68px), so fields are fully readable; the table continues to scroll horizontally within `AdminTableScroll`.

**Propagation:**
- Severity: LOW (admin CSS/layout only) · Layers: frontend (`components/admin/AdminProductEditor.tsx`)
- Migration: NO · Flag: n/a · Design impact: none (Tailwind width utilities only) · Breaking: NO
- Rollback: revert the component

## [0.1.9] — 2026-06-29

### Fixed
- **Admin product editor — add-variant `weight` bug + Compare-at-Price clarity.** `addVariant` sent `weightGrams` (rejected by the backend schema's `additionalProperties:false`, so adding a variant *with a weight* failed); now sends `weight`. Compare-at-Price is labelled **(optional)** with a clearer tooltip, and the description character counter shows the correct `/5000` limit. The inline add/edit variant handlers now surface backend `VALIDATION_ERROR` field details (via `handleSubmitError`) instead of a generic message, so the admin sees exactly which field was wrong.
- **Store address is now always editable in Admin → Settings → Store (was hidden unless GST invoicing was on).** `StoreSettingsPanel` was rendering the entire seller section — including the storefront-footer **Store Address** — only when `gstInvoicingEnabled`. The Store Details card (legal name, address, operating state) is now always shown/saved; only GSTIN/FSSAI remain gated behind GST invoicing. Save button/labels reworded to "Store Settings".

**Propagation:**
- Severity: NORMAL (admin UX bug fixes) · Layers: frontend (`components/admin/AdminProductEditor.tsx`, `components/admin/StoreSettingsPanel.tsx`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the two components
- Note: requires backend-core 0.1.14 (`compareAtPrice` null handling). Address persistence already supported by `updateStoreProfile` (no backend change needed for the address itself).

## [0.1.8] — 2026-06-28

### Added
- **"Keep upright" packing flag in the admin product editor.** `AdminProductVariant` carries `keepUpright`; the variant edit row (new "Upright" column), the add-variant form, and the create-product primary-variant card each expose a checkbox. It is sent on variant create/update so fragile / this-side-up / liquid items are only rotated about their vertical axis during shipping cartonization. `BoxPresetsPanel` copy now notes the +1 cm padding and the keep-upright behavior.
- **"Packing box" card on the admin order detail.** `AdminOrderDetailPanel` renders the `packingBox` returned by `GET /admin/orders/:id` (dimensions, weight, source/box name) so the merchant sees the exact carton used to rate the order and can pack into it. `AdminOrderDetailFull` carries the optional `packingBox`.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`lib/admin-api.ts`, `components/admin/AdminProductEditor.tsx`, `components/admin/BoxPresetsPanel.tsx`, `components/admin/AdminOrderDetailPanel.tsx`)
- Migration: NO · Flag: n/a · Design impact: none (uses existing admin form controls) · Breaking: NO
- Rollback: revert the three files
- Note: requires backend-core 0.1.13 (the `keepUpright` field + cartonization refinement).


## [0.1.7] — 2026-06-22

### Added
- **Merchant-managed store address/contact in the storefront footer.** `PublicStoreConfig` (`lib/storefront-settings.ts`) now carries `storeName`/`storeAddress`/`storeState`/`contactEmail`/`contactPhone` from `GET /store/config`; the storefront `Footer` reads them via `useStoreConfig()` (now a client component) with safe fallbacks, so the address/phone/email update from Admin → Settings → Store without a code change. `StoreSettingsPanel` clarifies the address is shown on the storefront.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`lib/storefront-settings.ts`, `components/admin/StoreSettingsPanel.tsx`); `components/layout/Footer.tsx` is per-client (design layer) — wire each client's footer to `useStoreConfig()` as desired.
- Migration: NO · Flag: n/a · Design impact: none (footer markup unchanged, values now dynamic) · Breaking: NO
- Rollback: revert the lib + panel
- Note: requires backend-core 0.1.12 (public config exposes the fields).


## [0.1.6] — 2026-06-22

### Changed
- **`BoxPresetsPanel`** (admin → Settings → Shipping) now explains cartonization: presets are the real cartons the order's items are 3D-packed into (smallest fitting box wins; bounding-box fallback; +2cm padding; volumetric billing), and that accuracy depends on per-variant box dimensions set in the product editor.

**Propagation:**
- Severity: LOW (admin copy only) · Layers: frontend (`components/admin/BoxPresetsPanel.tsx`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the component

## [0.1.5] — 2026-06-22

> Note: tags `0.1.2`–`0.1.4` were cut without CHANGELOG/`package.json` bumps on main; this entry realigns frontend-core to 0.1.5.

### Fixed
- **Admin product editor — variant box dimensions now editable on existing variants.** The variant edit row only exposed a Weight input; Length/Width/Height (cm) were missing, so per-variant box dimensions couldn't be changed after creation (the save handler already sent them). Added L/W/H columns + inputs to the edit row, matching the add-variant form. These dimensions feed backend shipping cartonization (backend-core 0.1.9), so accurate per-variant box sizes reach Shiprocket/Delhivery.

**Propagation:**
- Severity: NORMAL · Layers: frontend (`components/admin/AdminProductEditor.tsx`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the component
- Note: the admin console (`components/admin/**`) is core-synced as of this release (added to `core-manifest.json` in backend-core 0.1.9) — admin fixes now propagate to all clients automatically.

## [0.1.1] — 2026-06-20

### Added
- Admin product editor shows an ephemeral green-tick success toast (`role="status"`, auto-dismisses after 2s) after a successful product image upload, in addition to the persistent success banner.

**Propagation:**
- Severity: NORMAL
- Layers: frontend (`components/admin/AdminProductEditor.tsx`)
- Requires backend-core: >= 0.1.0
- Flag: n/a
- Design impact: none (uses existing admin success-color utilities)
- Breaking: NO
- Rollback: revert the AdminProductEditor change

---

## [0.1.0] — 2026-06-19
Baseline. First versioned frontend core. Standard shadcn token set; module visibility via `useStoreConfig()` / `GET /store/config`.

**Propagation:**
- Severity: NORMAL
- Layers: frontend (full baseline)
- Requires backend-core: >= 0.1.0
- Flag: n/a
- Design impact: none (token contract = `design-tokens.contract.json` v1)
- Breaking: n/a
- Rollback: n/a

<!--
TEMPLATE — copy for each new entry:

## [X.Y.Z] — YYYY-MM-DD
### Added | Changed | Fixed | Removed
- <one-line summary>

**Propagation:**
- Severity: NORMAL | SECURITY | CRITICAL
- Layers: frontend(lib/<x>.ts · components/<area>/* · app/<route>)
- Requires backend-core: >= A.B.C
- Flag: <FLAG via useStoreConfig()> | n/a
- Design impact: none | NEW TOKEN(S) <--token-name> → add to design-tokens.contract.json + every client's globals.css before merge
- Breaking: NO | YES (<component/route API change>)
- Rollback: revert to tag frontend-core vX.Y.Z
-->
