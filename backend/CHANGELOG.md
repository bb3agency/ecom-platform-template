# Backend Core — Changelog

Semantic versioning (`MAJOR.MINOR.PATCH`). This file is the **propagation instruction set**: each entry tells every client repo exactly what to apply when syncing this core version. See `docs/PLATFORM_VERSIONING_AND_SYNC_GUIDE.md`.

- **PATCH** — bug/security fix, no contract change. Safe to merge into all clients.
- **MINOR** — backward-compatible feature. Ships **OFF** behind a flag where it adds surface area.
- **MAJOR** — breaking change / migration required. Deliberate per-client upgrade.

Each entry MUST carry the **Propagation** block (layers · migration · flag · design impact · severity · breaking · rollback).

---

## [Unreleased]

### Fixed
- **A new client site no longer starts with another client's brand in its emails.** The default email templates carried one client's name, address, tagline and colours. They now start neutral, and one block, `BRAND` in `backend/src/modules/notifications/templates/email-template-components.ts`, holds the name, tagline, support address, website and colours. An email that carries the saved store name (`storeName`) shows that name instead of `BRAND.name`. An empty website shows `STOREFRONT_URL`. A test renders every template and fails if another client's name appears.
- **Every email now gets the store name saved in Admin > Settings > Store.** Before, only the sign-in and account-change emails did, so all others showed the name written in the templates. The notifications worker now adds the saved name to each email, and staff alerts carry it too. Without a saved name nothing is added, and the templates use `BRAND.name`.

**Propagation:**
- Severity: **LOW** - Layers: email templates (`backend/src/modules/notifications/templates/**`), which `core-manifest.json` excludes from core sync; notifications worker, staff alerts and `store-identity.ts`, which the sync does bring to every client.
- **The emails of existing client sites do not change.** They keep their own templates, which use the saved name only in the emails that already had it. To show it in the others, a client's templates must read `data.storeName`. A site made from an older template must also check its own copy of these files for the name of another client.
- New clients: fill in `BRAND` before the first email is sent.
- Migration: NO - Flag: none - Design impact: emails of new client sites only - Breaking: NO. No matching frontend-core release is needed.
- Rollback: revert the commit.

## [0.11.1] - 2026-12-25

### Fixed
- **The storefront restarts once per deploy instead of twice.** `vps-frontend-deploy.sh` ran PM2 with the environment of the GitHub job, so the shop carried the job's `RUNNER_TRACKING_ID`. At the end of the job the runner killed it as a leftover ("Terminate orphan process"), after the health check had passed, and PM2 had to start it again. PM2 now runs without that variable.

**Propagation:**
- Severity: **LOW** - Layers: deploy script (`backend/scripts/vps-frontend-deploy.sh`)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO. No matching frontend-core release is needed.
- Takes effect in the deploy that brings it. To check: the end of the "Deploy Frontend" log no longer lists `npm start` or `next-server` under "Cleaning up orphan processes".
- Rollback: revert the commit.

## [0.11.0] - 2026-12-23

Reliability release after a full review of the shop. No table, column or required setting changes.

### Fixed - orders, stock and payments
- One cart gives one order, also when two requests arrive together. Stock rows are locked before availability is worked out, and the stock hold of a placed order stays until the order has taken its stock.
- A refund whose outcome is not known keeps its amount reserved and is settled by asking Razorpay with its receipt. A refund without an order, a stopped worker and a repeated webhook each end in one refund.
- Cancelling an order saves the refund, the stock, the coupon, the courier cancellation and the customer's message in one step. Setting the status to `CANCELLED` now does exactly what the Cancel button does.
- A payment confirmation that was cut off can be repeated after five minutes and returns the existing order. The payment window opens with the key the server used (`razorpayKeyId`).
- Webhooks that could not be saved or queued are answered with an error, so the sender delivers them again. Queue jobs outlive short outages of Postgres and Redis.
- Invoices follow an edit made just before booking, print the place of supply the tax was computed for, continue past number 99999, and use India time for dates and the financial year.

### Fixed - parcels
- Delhivery-only stores follow their parcels by polling too. Orders whose parcel was booked but that were never marked shipped are completed. Both look only at the last 30 days.
- One booking at a time per order. The order page says why a booking failed; a refused courier login is reported to staff.
- A failed delivery attempt is mailed to the customer (`FailedDelivery`).

### Fixed - products, admin, accounts
- Saving a product keeps its GST rate, HSN and other attributes. CSV imports and edits change only what they contain; a row is saved completely or not at all.
- Lists answer 400 to a filter they cannot read. Exports open in Excel and use India time.
- Sign-in codes use the saved contact details and the channel that works. Sign-in answers are clearer, and sessions last as long as they should.
- Customer messages leave within seconds instead of about 10. An overtaken message or an expired code is not sent, and a lost channel is not repeated on the others.

### Added
- Alerts to staff: workers stopped, a crash, a new order or payment problem that nothing repairs, a refund with Razorpay for more than five days, a refund refused by Razorpay, a refused courier login, a break in the audit log. A second alert for the same cause waits.
- `/health` reports the core version from `PLATFORM_VERSION`; `/health/ready` answers 503 while the workers are down.
- Site-specific nginx settings live in `/etc/nginx/snippets/<domain>-*.conf` and survive deploys. Backups of the site file go to `/var/backups`.
- The storefront is built beside the running one and swapped in; the previous build comes back when the new one does not answer.

### Changed
- API: `CANCELLED` through `PATCH /admin/orders/:id/status` needs `orders:refund`; product `PATCH` merges `attributes` (`null` removes a key); `expectedStatus` on returns and `provider` on `attach-awb` are optional; `reviews` in the product answer is always empty (read `/reviews/product/:slug`); analytics events take the customer from the session; coupon filter `active` leaves out coupons that start later (`scheduled`).
- Figures: the sales funnel counts shoppers; captured amounts are net of refunds; payments and their export go by the day the money came in.
- Page-view and search events are no longer recorded (no screen used them).
- Settings without effect are gone: `EMAIL_PROVIDER`, `SHIPPING_PROVIDER_FAILOVER_ENABLED`, `DELHIVERY_WEBHOOK_ALLOWLIST_CIDR`, `SHIPROCKET_WEBHOOK_ALLOWLIST_CIDR`, `SHIPROCKET_WEBHOOK_MAX_SKEW_SECONDS`, `REDIS_KEY_PEPPER`, `FEATURE_COUPONS_ENABLED`, `FEATURE_REVIEWS_ENABLED`. Lines left in `.env` do no harm.
- `ADMIN_ALERT_EMAIL` receives system alerts when no active operator or admin can be told.
- Edge limits leave room for many visitors behind one address (`rate-zones.conf.template`, `client.conf.template`, `edge-policy.ts`).

**Propagation:**
- Severity: **HIGH** - Layers: API (orders, payments, shipping, products, auth, ops), all workers, queues, nginx, deploy scripts
- Migration: NO - Flag: none - Design impact: none - Breaking: NO for a client that takes backend and frontend together.
- **Merge backend-core and frontend-core 0.11.0 in ONE pull request**, with the hand-made parts below. The sync opens one pull request per tag: neither passes the checks alone, and each merge deploys.
- **By hand in each client (not synced):**
  - `backend/src/modules/notifications/templates/`: `FailedDelivery`, the return line of the refund mail, the text for changing a contact detail. `required-email-templates.test.ts` fails until you do.
  - `backend/docker-compose.yml` and `Dockerfile`: `BACKEND_CORE_VERSION`, the `invoice-storage` volume in `backend` AND `workers`, `mkdir -p /app/storage/invoices`, `stop_grace_period: 40s`.
  - `backend/vitest.e2e.config.ts` and `.js`: `pool: 'forks'`.
  - `.github/workflows/reliability-ci.yml`: Lint; Apply migrations before the integration tests; `OPS_INTEGRATION_DATABASE_URL`. Without the tables the new integration tests fail.
  - `.github/workflows/deploy.yml`: `deploy-frontend` needs `deploy-backend`; no `commit_sha` input.
  - `PLATFORM_VERSION`: `requires-backend-core: 0.11.0`.
- **Before deploying:** make a backup; if you want to keep the invoice PDF files as they are, copy them out of both containers (`docker cp`, this once; a missing PDF is made again when it is opened); check that `RECONCILIATION_AUTO_HEAL_ISSUES` is what the owner wants (present and empty = automatic repairs off, missing = on); `R2_PUBLIC_BASE_URL` / `MEDIA_CDN_BASE_URL` start with `https://`; `OTP_WHATSAPP_ENABLED` is on in a store that sends its codes by WhatsApp; at least 8 GB free disk.
- **After deploying:** copy saved PDFs into the volume; copy `rate-zones.conf.template` to the server by hand and reload nginx (once per server); on the first runs, orders with a booked parcel move to SHIPPED or DELIVERED and their customers get one message each; compare "refund still open" alerts with the Razorpay Dashboard.
- Rollback: revert the release commit of the client, backend and frontend together. Read "Rollback procedure" in `docs/CLIENT_VPS_SETUP_GUIDE.md` first: settle refunds whose outcome is unknown, and in a store with Delhivery only remove the parcel-check schedule before the old version starts. Keep the `invoice-storage` volume.

## [0.10.0] - 2026-12-22

### Added
- **The owner's own delivery charge, for stores whose delivery switch is off.** `StoreSettings.selfDeliveryChargePaise` is one flat amount per order (0 = none, the default). It is added to the Razorpay amount, saved on the order as `shippingCharge`, printed on the invoice as the existing untaxed delivery row, and credited back on a full refund. No courier, pincode check or tracking is involved.
- `GET`/`PATCH /admin/settings/shipping` carry `selfDeliveryChargePaise` (optional on PATCH: leaving it out keeps the saved amount). `GET /store/config` publishes it, always 0 while delivery is on.

### Changed
- With delivery off, a checkout whose shown delivery charge differs from the current one answers `PRICE_CHANGED`, so an owner's edit never changes what a customer pays without them seeing it. Orders already placed, and payments already started, keep their charge.
- The hidden notification surcharge is not added: the customer pays exactly what the owner typed.

**Propagation:**
- Severity: **LOW** - Layers: database, API (cart, orders, settings, invoices)
- Migration: **YES** - `20261225010000_self_delivery_charge` (one column with a default; additive) - Flag: none, nothing changes until an owner sets an amount - Breaking: NO.
- Rollback: revert the commit; the column can stay.

## [0.9.1] - 2026-12-22

### Fixed
- **Customers could be sent the text `[MISSING_CONFIG:StoreSettings.storeName]`.** SMS and WhatsApp messages now use the store name, or "Our Store" while none is saved.
- **The start-up alert asked for a website address no screen can enter.** The address now comes from `STOREFRONT_URL`, which every production deployment already sets. A saved `websiteUrl` still wins.
- Missing store details are no longer reported as a "Notification delivery failure". The new `StoreSetupIncomplete` email lists what is missing, what it affects and where to enter it. It asks only for what invoices really need (GSTIN is optional), and does so whether or not GST invoicing is on, because every order gets an invoice.
- The "your email or phone was changed" security email shows the time in IST, and no longer says "sent to your previous mobile number" in an email.

### Added
- A shared test that every email template shared code sends exists in the client repo. Templates are never synced, so a missing one used to fail silently: both existing clients lacked `AccountIdentifierChanged`.

**Propagation:**
- Severity: **MEDIUM** - Layers: workers, notifications
- Migration: NO - Flag: none - Design impact: none - Breaking: NO.
- **By hand in each client:** add `AccountIdentifierChanged` and `StoreSetupIncomplete` to `backend/src/modules/notifications/templates/` (copy from the template repo). `required-email-templates.test.ts` fails until you do.
- **After deploying:** open Admin > Settings > Store, check the store name and seller details, and save.
- Rollback: revert the commit.

## [0.9.0] - 2026-12-22

### Security
- **Every `/admin`, `/ops` and `/auth/admin` route must carry a permission guard, or the API does not start.** A client repo declares its own admin routes in `src/modules/client/admin-route-policy.ts` (never synced). `npm run check:route-guards` reports a gap in CI, before a deploy.
- Ops one-time codes are bound to one action and one target, work once, and lock after three wrong guesses even when those are sent together.
- `ops:*` permissions cannot be granted to merchant admins. The sign-in lookup no longer reveals who is registered beyond a small number of tries.
- Optional ops IP allowlist, **off by default** (`OPS_IP_ALLOWLIST_ENFORCED=false`): requests from outside the list are allowed and audited until you turn it on.

### Fixed
- **Going over a rate limit answered 500 instead of 429.** `retryAfterSeconds` is now in seconds.
- The sign-in lookup never refuses a registered customer because of other visitors at the same address.
- Failed jobs can be replayed safely from Ops > Queues. Inbox and outbox replays happen once and are audited.
- A message the provider already accepted is not sent again. Technical alerts are delivered reliably, and storms are capped without losing any.
- Maintenance, traffic mode and scheduled restarts live in Postgres and survive a Redis flush. New payments pause during the maintenance warning. One code schedules one restart.
- The audit log is a verified hash chain in Postgres, checked daily. Entries older than two years are replaced by a signed checkpoint.
- Sales figures use the store's business day (IST).

### Added
- `GET /ops/queues/dlq/entries`, `POST /ops/queues/dlq/entries/:id/replay`.

### Changed
- `GET /ops/audit/verify` covers the whole chain. Inbox replay returns `ENQUEUED`. `deadLetterTotal` can be null when it cannot be counted. `check-identifier` may answer `exists: true` for an unknown visitor. `hasPhone` and `mfaEnabled` were removed.

**Propagation:**
- Severity: **HIGH** - Layers: Prisma, auth, ops, queues, all workers, maintenance, analytics, CI
- Migration: **YES** - `20261223050000`, `20261223060000`. Additive.
- Flag: `OPS_IP_ALLOWLIST_ENFORCED` (default false) - Design impact: none - Breaking: only for a client repo with its own unguarded admin routes; declare them first.
- **Before deploying:** the API and the workers must share the same `AUDIT_ANCHOR_SECRET` (or `JWT_SECRET` when it is not set).
- **After deploying:** technical alerts that used to be lost may start arriving. Failed jobs are kept 90 days, at most 2,000; export older ones first if you need them. If the log says visitors arrive "under a proxy or CDN address", correct `TRUSTED_PROXY_ALLOWLIST_CIDR`.
- `package.json` scripts and `.github/workflows` are not synced: add `check:route-guards` by hand. The unit tests make the same check without it.
- Rollback: revert the commit; tables can stay.

## [0.8.0] - 2026-12-22

### Fixed - requests
- **A retried request ran its action a second time.** The idempotency layer sent the stored answer but did not end the request, so the handler ran again behind a correct-looking reply. Proven on a live system: one retried `POST /orders` placed two orders once the cart had been filled again. Affected every route that takes an `idempotency-key`, in every release so far.
- "Not now" refusals (409 `CONFLICT`, 429) are no longer stored for 24 hours, so trying again with the same key works. A request that is still running answers `CONFLICT` with `details.hintKey: "request_in_progress"`.
- Stored answers are replayed intact instead of with values redacted.
- **A browser update no longer signs people out.** Sessions were tied to the exact browser string, version included. Existing sessions stay valid.

### Fixed - refunds and stock
- A refund that could not be sent is recorded as money owed (`Payment.refundOwedPaise`) and listed until it is settled. Cash on delivery refunds are never faked: the merchant pays and records it (`POST /admin/orders/:id/refund/manual`).
- Refunding a duplicate capture in the Razorpay Dashboard no longer marks the good order as refunded.
- Refund jobs queued by an older version cannot pay twice; refunds in flight during the upgrade are carried over as owed.
- A full refund of an order that never left the store returns its stock, once. Such an order can no longer be shipped while the refund runs.
- An order's side effects (stock, confirmation message, invoice) are queued in the same transaction as the order, so a crash cannot lose them. Orders that missed theirs in the last 7 days are repaired by reconciliation.
- Cancels, item edits and return requests lock the order first. The same item cannot be returned twice.

### Fixed - courier
- **Delhivery status updates were refused on servers running in UTC**, because their times carry no time zone. Courier times are now read as Indian time and late scans are accepted.
- The courier can no longer collect an outdated cash amount: items cannot be edited while a booking exists, and a booking whose amount changed is cancelled and made again.
- Cancel requests, partial deliveries, returns to origin and lost parcels no longer count as delivered or cancelled. Parcels that cannot be read no longer block the status poll. A re-shipped parcel is announced to the customer.
- Manual AWB and pickup are safe to repeat. An order nobody can deliver to is refused at checkout instead of being accepted.

### Fixed - checkout, invoices, cart
- The customer is never charged a total they have not seen; items added while a payment is open stay in the cart; coupon limits hold under concurrency.
- An issued invoice is frozen. Refunds issue numbered credit notes (`CRN-YYYY-#####`). A coupon limited to some products is taxed and refunded on those lines only. An order edited before dispatch gets a new invoice and the old number is kept as cancelled.

### Added
- `GET /orders/:id/credit-notes/:creditNoteNumber/pdf` and the `/admin` equivalent. Order export accepts the `refund` and `deliveryEnabled` filters of the list.
- Reconciliation issues `CONFIRMED_ORDER_NOT_PROCESSED`, `CAPTURED_AMOUNT_MISMATCH`, `SOLD_STOCK_NOT_DEDUCTED`, `STALE_PAYMENT_FAILED`. Emails `AdminShipmentReview` and `InvoiceOutOfDate`.
- Optional `CART_RESERVATION_MAX_HOLD_MINUTES` (default 120).

### Removed
- `PAYMENT_PROVIDER_FAILOVER_ENABLED`, which never did anything.

**Propagation:**
- Severity: **CRITICAL** - Layers: Prisma, idempotency, auth, orders, payments, invoices, shipping, cart, coupons, all workers
- Migration: **YES** - `20261223030000`, `20261223040000`, `20261224010000`. Additive, with a backfill of refunds in flight.
- Flag: none - Design impact: none - Breaking: NO. New refusals: item edit 409 while a booking exists or stock moved, 422 when an increase has no stock; ship 422 during a full refund.
- **Before deploying:**
  - Set `SHIPROCKET_WEBHOOK_TOKEN` / `DELHIVERY_WEBHOOK_TOKEN` in the Ops console and at the courier (since 0.6.2).
  - Check that courier credentials are saved. Without them, pincodes outside local delivery are now undeliverable.
  - If `RECONCILIATION_AUTO_HEAL_ISSUES` is an explicit list, add the new issues you want repaired. If it is present but EMPTY, every automatic repair is off. If the line is missing, the default repairs are ON. Remove or add the line only when the store owner wants that change.
- **After deploying:** compare "refund still owed" entries from the time of the deploy with the Razorpay Dashboard before retrying them. Customers of repaired orders may get a late confirmation message. Stock that was already wrong needs one manual count.
- Cancelled invoice numbers must be reported in GSTR-1; have an accountant check a sample credit note and a replaced invoice.
- Rollback: revert the commit; columns and tables can stay. Do not run old and new workers side by side.

## [0.7.0] - 2026-12-22

### Added
- **Delivery on/off switch, set only from the ops console.** With delivery off, an order ends at payment and CONFIRMED: no courier, no pincode gate, no delivery fee, prepaid only. `GET`/`POST /api/v1/ops/delivery-mode` (one-time code, reason, audited, no restart). Stored in Postgres (`DeliveryModeState`); no row, or an unreadable one, means delivery is ON.
- **Every order keeps the mode it was placed under** (`Order.deliveryEnabled`). Turning the switch never changes an existing order or a payment in progress: delivery orders keep shipping and collecting COD, no-delivery orders can only be cancelled or refunded.
- `GET /store/config` returns `deliveryEnabled`; while off, `isCodEnabled` and `returnsEnabled` are false. Order responses carry `deliveryEnabled`. `GET /admin/orders` accepts a `deliveryEnabled` filter.
- New error code `DELIVERY_DISABLED` (409).
- Buyers can review a no-delivery order once it is CONFIRMED.

### Changed
- Dashboard "to fulfil" and "processing" counts cover delivery orders only.
- `PRICE_CHANGED` can arrive without `details.items`, when a delivery charge appears that the customer was not shown.

### Fixed
- `schema.prisma` now declares the `ProductVariant(productId, sortOrder)` index and the `USER_KEY_ROTATED` enum value the database already has. Without them `prisma migrate dev` would generate a migration dropping the index.

**Propagation:**
- Severity: **MEDIUM** (feature) - Layers: Prisma, ops, orders, cart, reviews, settings, dashboard, notifications, shipping and reconciliation workers
- Migration: **YES** - `20261223010000_add_delivery_mode`: one table, one enum value, one column with a constant default. Additive; existing orders read as delivery orders.
- Flag: the switch itself. **Delivery stays ON for every client until an operator turns it off.** - Design impact: none - Breaking: NO.
- **Before switching a store off:** get a reworded `order_confirmed` WhatsApp template approved in Meta (the documented one says "being prepared for dispatch"), check the MSG91 template text, and review the store's privacy and terms pages.
- Rollback: revert the commit; the table and column can stay. If any order was placed with delivery off, the old code would treat it as a normal order waiting to ship.

## [0.6.3] - 2026-12-22

### Fixed
- **A file that a release newly declares core was never delivered by that release.** `sync-core.mjs` read the client's own `core-manifest.json`, which describes the previous release. frontend-core 0.6.1 moved the CSP out of `next.config.ts` into `proxy.ts`, the manifest still listed the old `middleware.ts`, and the resulting client PR removed the old policy without adding the new one. The engine now reads the manifest from the requested tag, and the drift gate reads each layer's manifest from its pinned tag.
- **A merge conflict killed the sync run instead of opening a PR.** Conflicted files left unmerged index entries, so the workflow's `git checkout -B` refused to run. The entries are now cleared and the conflict markers kept for the PR.
- **A delta that could not be applied at all still advanced `PLATFORM_VERSION`.** It now fails the run.
- **The drift gate hid git errors**, which read as "no drift".
- **Coupon fixtures in seven test files expired on 31 December 2026**, which would have turned CI red in every repo from 1 January 2027. They now use a date relative to the run.

### Added
- `check-core-manifest.mjs` (`npm run check:core-manifest`) fails when a manifest include matches no tracked file. It runs in the reliability gates and inside the drift gate, so client CI gets it too.
- `sync-core.test.js`: end-to-end tests of the sync engine, including the workflow's real shell steps.

**Propagation:**
- Severity: **HIGH** - Layers: sync tooling, manifest, tests. No runtime backend code changed.
- Migration: NO - Flag: none - Design impact: none - Breaking: NO.
- **MERGE THIS BEFORE ANY FRONTEND SYNC, then dispatch (or re-dispatch) frontend-core 0.6.2.** Each client runs its own copy of the sync engine, so a frontend PR generated before this is merged still lacks `proxy.ts`. Close any open frontend-core 0.6.1 sync PR without merging it.
- This sync also carries 0.6.2's action: set the shipping webhook token(s) before deploying.
- Rollback: revert the commit.

## [0.6.2] - 2026-12-22

### Fixed
- **The shipping webhook accepted unauthenticated requests by default.** When no provider token was configured - the template default, and the state both live clients were in - `tokenValid` was set to `true` unconditionally and a POST with no auth header at all was processed. The documented compensating control, the IP allowlist, returns `true` for an empty rule list, and the boot log claimed "provider token/signature checks still apply", which was false in exactly that configuration. An unauthenticated request carrying a live AWB could drive an order to DELIVERED and write `Payment.status = CAPTURED` on a COD order - money recorded as collected that nobody collected - plus a delivery notification to the customer. Shiprocket AWBs are sequential and printed on the label.
  In dual-provider mode it was worse: the provider was discriminated purely by the auth header's shape (`Token ` prefix meant Delhivery, anything else Shiprocket) and the chosen branch validated against *that* provider's token. With only one provider's token configured, sending the other's header shape landed on the accept-all path and defeated a secret that *was* configured.
  The webhook now **fails closed**. The request is validated against every configured provider secret with a constant-time comparison and no early break, and the provider is **bound to the secret that matched** - so an attacker cannot steer validation, because reaching any branch requires already holding a secret, and a provider with no configured token contributes no candidate and is unselectable. Nothing matching means `401` before the JSON parse, the skew check, the idempotency lock, the inbox write and the queue enqueue, so no order, shipment or payment state can move. The noop/simulation path is now reachable only when no provider has credentials **and** the runtime is not production-like.
  The IP allowlist keeps its "empty means disabled" semantics - flipping it to deny-all would break every client that never set a CIDR - but nothing claims it protects anything any more: the JSDoc says so, the boot log says so, and `isWebhookAllowlistEnforced()` exists for callers that need to describe the real state.
- **Every ops user was force-granted both permissions, so the read-only ops role could not exist.** `normalizeMandatoryOpsPermissions` unconditionally added `OPS_READ` and `OPS_WRITE` before filtering, so it always returned both regardless of the session or the `OpsUser.permissions` column - `opsPermissionGuard('ops:write')` passed for any valid session. The server-side equivalent did the same **and wrote the widened set back to the database** on every login, silently upgrading a read-only operator to write. The invite flow collected a permission list, `/ops/users` and `/ops/me` reported it, and the console gated its UI on it - and none of it meant anything.
  The guard now reflects the session's real grant and **no login writes to the permissions column**. A set holding only `OPS_READ` is genuinely read-only: accepted on every `ops:read` route, refused with 403 on every `ops:write` route. An empty or unrecognised set degrades to read-only **without** a write-back - failing closed there would lock an operator out of the console that exists to diagnose a broken platform, and read-only cannot change anything. Unknown values are dropped, so `OPS_APPROVE` does not become write.
  **Upgrade impact: none for existing operators.** The old code wrote both permissions back on every successful login, so any row that has ever authenticated already holds both and keeps full access. The only behaviour that changes is the one that was never supposed to exist.
- **Bull Board's mutating endpoints sat behind `ops:read`, unaudited.** The whole plugin scope was gated by a single hook asserting `ops:read`, with the Bull Board adapter registered inside it - including `pause`, `resume`, per-job `retry`/`promote`/`clean`, job deletion, and (not previously catalogued) `empty`, `obliterate`, `concurrency` and `update-data`. Any ops session could pause every registered queue - orders, notifications, shipping, refunds, outbox - a total silent background outage, with nothing in the ops audit trail.
  Mutations now require `ops:write` and are audited. The gate keys on the **HTTP method**, not the path: the method is parsed from the request line, is always upper-cased and cannot be smuggled through a URL, so there is no normalisation surface to defend - no trailing slashes, `%2F`, dot segments or case to get wrong. Anything outside `GET`/`HEAD`/`OPTIONS` is treated as a mutation and fails closed, which also covers any route a future Bull Board version adds. Verified against the actual registered route tree: every read is GET/HEAD, every mutation is PUT/POST/PATCH, zero overlap. An audit-append failure rethrows, so a mutation can never execute unlogged.

**Propagation:**
- Severity: **CRITICAL** - Layers: backend core (orders webhook verification, ops guards and service, queues routes, Prisma enum)
- Migration: **YES** - `20261219000000_ops_action_type_queue_mutation`, a single `ALTER TYPE ... ADD VALUE IF NOT EXISTS` for the `QUEUE_MUTATION` audit action. Additive and order-independent. Verified by applying all 41 migrations to an empty Postgres 16 and diffing the result against `schema.prisma`.
- Flag: none - Design impact: none - Breaking: NO for client code.
- **ACTION REQUIRED BEFORE DEPLOY - read this one.** The webhook now rejects unauthenticated callbacks, and both live clients are currently running **without a webhook token**. After this deploys, every courier callback returns 401 until one is set: shipment statuses stop advancing, COD payments stop auto-capturing, delivery notifications stop. Nothing corrupts, but a gap has to be reconciled by hand afterwards via "Check courier", and the couriers' own retry windows will not cover a long outage. **Set `SHIPROCKET_WEBHOOK_TOKEN` (and/or `DELHIVERY_WEBHOOK_TOKEN`) through Ops config on each client, have the courier echo it back, and restart API + workers - before or immediately after merging.** The first rejected callback raises a `log.error`, which the alerting mails to Ops and Admin, so the condition is loud rather than silent. Note the webhook is open *right now*, so holding this release is not free either.
- A read-only ops operator now receives a genuine 403 on `ops:write` routes, including `POST /ops/otp/request` (OTP challenges exist only for write actions). The ops console already gates its UI on `ops:write`, so this should be invisible - but it is the first time that 403 is reachable.
- Rollback: revert the commit. The enum value can stay; nothing fails on an unused enum member.


## [0.6.1] - 2026-12-19

### Fixed
- **A return marked REFUNDED never refunded any money.** `PICKED_UP -> REFUNDED` is the terminal return step: it CAS-claimed the status, restocked inventory through the movement ledger, and emailed the customer "refund processed - it may take 5-7 business days to reflect". It never enqueued `initiate-razorpay-refund`, never touched `Payment.refundedAmountPaise`/`refundPendingAmountPaise`, and never wrote a status-history row. `refundOwedWhere()` requires `status: CANCELLED`, so it never reached the refund-owed dashboard either. Since 0.6.0 added the restock, a merchant was giving the stock back **and** keeping the money while telling the customer otherwise.
  The refund is now issued, sized from the actual returned lines: `sum(unitPrice x returnedQty)` minus a pro-rata share of `order.discountAmount` (the customer paid the discounted price, so refunding the undiscounted line value would return more than was ever collected). GST needs no apportioning - it is stored inclusive in `unitPrice`, so tax on a returned line comes back in exactly the proportion it was charged. Shipping is never refunded on a return: delivery was performed. The enqueue carries a deterministic jobId (`initiate-razorpay-refund:return:<returnRequestId>`) so re-saving the status cannot refund twice, and the status-history row is written inside the restock transaction so the audit row and the CAS stand or fall together.
  **COD returns do not pretend to refund.** A COD capture is cash at the door, `providerPaymentId` is null, and every refund entry point rejects on it - enqueuing would have produced a retrying worker failure, not a refund. A COD return now writes a `REFUND_NOTE.stillOwed` timeline row naming the amount and the reason, which the existing `isMerchantOnlyRefundNote()` filter keeps on the admin timeline and off the customer's, and tells the customer a human will arrange the refund rather than that money is on its way. The same path covers a return whose items price to nothing and a payment with no refundable balance left.
- **The refunds worker's "atomic CAS gate" was a read-then-write, so two jobs could double-refund.** The reservation's `where` constrained only `status`, not the amounts the decision was computed from, so two jobs for one payment both read `refundPendingAmountPaise: 0`, both computed the full balance, both incremented and both called the provider. Receipts derive from `job.id`, so `findRefundByReceipt` did not catch the sibling, and two *partial* refunds that each fit inside the remaining balance both succeeded. Duplicate job ids were easy to produce: `adminRetryRefund` mints a random suffix, `cancelMyOrder` enqueued with no jobId at all, and the outbox dispatcher can publish one row twice.
  The reservation now carries the pre-read `refundPendingAmountPaise` and `refundedAmountPaise` in its predicate, so a concurrent writer makes `count === 0`. The loser **refuses rather than loops**: a silent `return null` would strand a genuinely-owed partial balance with nothing to retry it, so it throws `RefundReservationConflictError` and BullMQ's retry re-reads the fresh balance. `cancelMyOrder` also gained the deterministic full-refund jobId it was missing, matching `adminCancelOrder`.
- **`refund.processed` accounting was a read-then-write, so concurrent partial refunds lost money.** It read the amounts and wrote absolute values computed from that read. Two `refund.processed` events for distinct provider refund ids - both legitimately past the inbox dedupe - each wrote 500 where the total should have been 1000. The payment then under-reported what was refunded, `refundOwedWhere` believed money was still owed, and "Retry refund" would send the difference again. The accounting is now database arithmetic (`increment`/`decrement`) with the derived `REFUNDED` vs `PARTIALLY_REFUNDED` transition computed from the row the database returns, not the pre-read. `refundPendingAmountPaise` is floored at 0 from the post-update value rather than refusing the webhook: a negative pending ledger is the actively dangerous state, because it makes `refundOwedWhere` over-report and that is what sends a second payout. `refund.failed` had the identical shape and was converted the same way.
- **Customers could choose their own refund amount when cancelling.** The customer-facing cancel body accepted `refundAmountPaise` and the service only capped it *upward*, so `POST /orders/:id/cancel` with `{"refundAmountPaise": 1}` fully cancelled the order - status CANCELLED, inventory restored, coupon released, shipment cancellation queued - and refunded one paisa, leaving the rest as an owed refund to chase by hand. The field is removed from the customer schema; a customer cancel always refunds the full refundable balance. Partial refunds remain an admin-only decision.
- **Admin item edits rewrote a paid order's total with no money movement.** The endpoint accepted `CONFIRMED` orders whose prepaid payment was already `CAPTURED` for the old total. Reducing a line wrote `subtotal`/`total` down and adjusted stock but queued no refund and wrote nothing to `Payment`; raising a line left the order under-collected. Every downstream amount check compares against `payment.amount`, so the discrepancy was invisible everywhere.
  Item edits are now refused once money is captured, with a new `409 ORDER_PAYMENT_CAPTURED` directing the admin to cancel-and-refund (which already exists and is tested) and re-place. Auto-refunding the reduction was considered and rejected: an invoice has already been issued for the captured figure, credit notes are not implemented, so it would trade a money bug for a legal-record bug - and it would fix only half the problem, since no top-up mechanism exists for an increase. **The gate is on captured money, not on `CONFIRMED`:** a COD order sits at CONFIRMED with nothing collected and the courier collects whatever `order.total` says, so blanket-refusing CONFIRMED would have broken the edit admins actually need. Where no money is captured the edit is allowed and `payment.amount` is re-stamped to the new total in the same transaction, so `order.total` and `payment.amount` can no longer silently disagree on either branch.
- **A `PERCENTAGE_OFF` coupon had no upper bound of 100.** `value` is one untyped integer shared with `FLAT_AMOUNT_OFF` (paise), with identical bounds up to 1000000000 and no type-aware validation anywhere, so an admin who meant "Rs 500 off" and left the type on percentage created a 100%-off coupon - the single cheapest way to lose a day's revenue in this codebase. The bound is now enforced at the service layer on **create, update and clone**. It has to be service-level: the update body is `minProperties: 1` with every field optional, so the legal maximum for `value` depends on a sibling that may not be in the payload and must be read from the stored row - the dangerous payload is `{ type: 'PERCENTAGE_OFF' }` with no `value` at all, which turns a stored 50000 paise into 50000%. Clone carries no `value` in its body, so without the same check a pre-existing bad row could be laundered into a fresh one. Rejection is `VALIDATION_ERROR` with `details.fields`, the shape the admin console already consumes.
  The cap is **99, not 100**: 100 is exactly the value a confused admin lands on, and a genuine free cart stays expressible as a large `FLAT_AMOUNT_OFF`, which is already clamped to the subtotal. Write-path validation cannot fix rows that already exist, so **both** apply paths - the cart preview and the order total - now clamp a stored value through the one shared helper and raise a `log.error` naming the coupon, which the technical-failure alerting mails to Ops and Admin. Previously only the cart was capped while the order total was not, so a corrupt row could still produce a free order at checkout.
- **The cached shipping quote was never invalidated when the cart changed.** The key is `shipping:quote:<owner>:<pincode>:<paymentMode>` with a 30-minute TTL and the only validity check was `cartId` - but `Cart.userId` is `@unique`, so a logged-in user's `cartId` is stable for the life of the account and does not change when items are added, removed or re-quantified. The string appeared exactly once in the backend: the key builder. Nothing ever deleted it. Quote one 200 g item to a far pincode, add 20 kg within the window, and the order was created with the small-parcel charge while the courier billed the merchant for the real weight - the code comments even promise "shown rate == charged rate".
  The stored payload now carries a fingerprint of the quoted item set (variant, quantity, price snapshot, weight, dimensions, keep-upright) plus the attached coupon, and the read path re-derives it from the cart as it stands and rejects a mismatch. A fingerprint rather than delete-on-mutation because a cart mutation knows the owner but **not** the pincode or payment mode, so deleting would need a key sweep per mutation and would still only be as good as the list of write paths someone remembers; the fingerprint needs no key-space knowledge and covers write paths that do not exist yet. It lives in the payload rather than the key so a mismatch is observable and logged instead of looking like an ordinary cache miss. A mismatch returns null, which callers already treat as "no cached quote", so the customer gets a fresh correct quote through the normal re-quote path and never a dead-end error.

**Propagation:**
- Severity: **CRITICAL** - Layers: backend core only (orders, refunds worker, order-processing worker, cart, coupons)
- Migration: NO - Flag: none - Design impact: none
- **Breaking: request-contract narrowing.** `POST /api/v1/orders/:id/cancel` no longer accepts `refundAmountPaise`. No frontend sends it (confirmed by repo-wide grep; the only other reference is a stale example at `docs/MASTER_DEPLOYMENT_PLAYBOOK.md:1471`). Note that Fastify's default `removeAdditional` means the field is silently stripped rather than rejected with a 400, so an old caller degrades to a full refund rather than an error.
- New contract: `PATCH /api/v1/admin/orders/:id/items` returns `409 ORDER_PAYMENT_CAPTURED` once a payment is captured. Each client's admin order editor should branch on it and surface "this order is already paid - cancel and refund instead" rather than a generic retry.
- Known remaining gap, deliberately not fixed here: `refundOwedWhere()` still requires `status: CANCELLED`, so a return refund owed on a DELIVERED order does not reach the refund-owed dashboard. Widening the status filter alone would make the dashboard **over-report**, because the module derives the owed amount as `payment.amount - refundedAmountPaise` - correct for a cancelled order, wrong for a partial return, and over-reporting is what sends a second payout. The fix is to record the owed amount explicitly on the return request, which is a schema change. The manual-refund timeline row is admin-visible in the meantime.
- Rollback: revert the commit. No data migration, no state to unwind.


## [0.6.0] - 2026-12-03

### Added
- **Inventory movements are now a ledger, so a stock figure can always be explained.** `InventoryAdjustment` was only ever written by the single admin adjust endpoint: seven of the eight code paths that changed `Inventory.quantity` - every sale, every cancel restore, admin order-item edits, bulk update, CSV import, the product-editor stock field and opening stock on create - wrote no row at all. The "adjustment history" screen therefore showed a small minority of real movements, and a drifted quantity could neither be explained nor attributed. The table now carries `type` (`StockMovementType`), `quantityBefore`, `actorType`/`adminUserId`/`actorLabel`, the causing document (`orderId`/`returnRequestId`/`batchId`) and a unique `idempotencyKey`, and **every** path writes one.
  All stock changes go through one function, `applyStockMovement` (`src/common/inventory/apply-stock-movement.ts`), which is now the only sanctioned way `Inventory.quantity` changes. It establishes three properties in order: a negative delta is applied as a single guarded statement (`... SET quantity = quantity - n WHERE variantId = ? AND quantity >= n`), which is correct under concurrency at Postgres READ COMMITTED with no lock, retry loop or raised isolation level; a duplicate `idempotencyKey` reverses its own stock change and reports a no-op **without aborting the caller's transaction** (callers share a `tx` that also writes the order, so a unique-violation rollback there would undo unrelated work); and the ledger row is written inside the caller's transaction, so a committed quantity always has a movement explaining it.
  Keys are derived deterministically from the cause and its reference (`sale:<orderId>:<variantId>`, `cancel:...`, `return:<returnRequestId>:<variantId>`, `order-item:<orderId>:<editToken>:<variantId>`, `bulk:<batchId>:<variantId>`, `import:...`, `initial:<variantId>`) and never randomly - the whole point is that a BullMQ retry, a redelivered webhook, a double-clicked admin button and a sweeper racing each other all compute the same string and collide on the unique index instead of moving stock twice.
- **`Inventory.quantity` has a DB `CHECK (quantity >= 0)`.** Negativity was previously prevented only by two application guards and `minimum: 0` in the admin request schemas, so any future path using a bare `decrement` could drive stock below zero silently - and the admin read path hid it behind `Math.max(0, ...)`. The migration corrects any already-negative row to 0 **before** adding the constraint (otherwise it would fail the deploy on a database that had already drifted), recording each correction as a `RECONCILIATION` movement rather than a silent fix.
- **Per-variant stock on the storefront product detail.** Each variant now carries `inStock`, `lowStock` and `availableQuantity` (the exact figure only when `lowStock`, else `null`, so a shopper gets "Only N left" without full inventory levels leaking for every SKU). `quantity`, `lowStockThreshold`, `lowStockAlerted` and the `inventory` relation stay out of the storefront response entirely.
- **Admin product detail exposes per-variant `inventory { quantity, lowStockThreshold }`** (full figures - this is the admin surface). The product editor previously had no way to read a variant's stock or its real threshold.
- **`GET /admin/inventory` accepts `stock=out|low`**, using the same reservation-aware rule as the dashboard tiles and `listLowStock`, with `total` counting every match - so a dashboard count and the filtered table agree.
- **An optional `reason` on adjust and bulk-update**, and a `batchId` returned by bulk update and CSV import so one operation is traceable as a unit.

### Fixed
- **Two tables the schema has always declared were never created by any migration, so password reset was broken on every fresh install.** `InventoryAdjustment` and `PasswordResetToken` are both in `schema.prisma` and both used by live code, but neither appears in `0_init` or in any migration after it - the baseline was squashed from a database that already had them (an early `prisma db push`), so the long-running client databases carry them and the gap went unnoticed. On a freshly migrated database `POST /auth/forgot-password` and `/reset-password` fail outright, and every write to the inventory audit trail fails - the latter stayed invisible precisely because the admin adjust path swallowed that write's failure into a log and still returned 200. A swallowed error was hiding a missing table. `20261203000000_create_missing_core_tables` creates both, fully guarded, so it is a no-op where they exist and a repair where they do not.
- **Approved returns were never restocked.** `adminUpdateReturnRequest` walked a return through `APPROVED -> PICKED_UP -> REFUNDED` touching only the return row and a notification; there was no `Inventory` write anywhere in it. Goods came physically back and the system believed them sold forever, so the variant went out of stock and stayed there. Restock happens at `REFUNDED`, not `PICKED_UP`: `PICKED_UP` only means the courier collected the parcel, the units are in transit and uninspected, and the customer-facing copy for that stage says the refund follows once they are checked - restocking there would advertise goods that may never arrive or may arrive damaged. `ReturnRequest.items` supports partial returns, so the actual returned quantities are restocked per line, clamped to the ordered quantity and summed per variant.
- **A courier-sync cancel could restore stock twice.** The sync-detected cancel read `shipment.order.status` and then did a plain `tx.order.update`, unlike every other cancel path which uses `updateOrderStatusWithCas`; two concurrent manual syncs could both read `CONFIRMED` and both restore, minting phantom stock for one order. `shouldRestoreInventoryOnCancel` only ever asked "did the deduction run?", never "has the restore already run?". The transition now goes through the CAS - the loser keeps the tracking events it already wrote and skips only the status row and the cancel side-effects - and deterministic keys make the stock side idempotent regardless.
- **Bulk stock update silently overwrote concurrent sales, unattributably.** It used a plain `inventory.update` with an absolute quantity, no `updatedAt` CAS and no ledger row, so a merchant bulk-setting 50 SKUs while an order confirmed clobbered the just-deducted quantity with nothing in the history to show it. Every item now CASes, derives a relative delta from the value the CAS proved current, and writes a `BULK_ADJUST` movement under one shared `batchId`.
- **The admin single adjust wrote its audit row outside any transaction**, and swallowed the failure into a log plus an alert - so a DB hiccup left a changed quantity with no audit trail while the endpoint still returned 200. Quantity and ledger row now commit together.
- **`InventoryAdjustment.adminUserId` was always null.** The route had `request.user` but never forwarded it, and `reason` was hardcoded `'manual_admin_update'`, so the one audited path could not answer "who changed this" - the entire point of the table. Movements now carry the acting admin plus a denormalised `actorLabel` (so history survives staff offboarding) and a real reason.
- **A restocked variant never produced a low-stock alert again.** Cancel restores, admin order-item decreases and bulk restocks only incremented the quantity and never cleared `lowStockAlerted`, which the alerts worker filters on - so once a SKU had alerted it was silent for the lifetime of the row. Any movement that takes stock back above the threshold now re-arms alerting.
- **The product list cache was not invalidated when a sale or a cancel changed stock.** Only admin adjustments and product writes invalidated it, so for up to 60s the storefront kept advertising a sold-out variant and the shopper only discovered it at the availability check in `createOrder`. The sale path, the cancel restores, the return restock and order-item edits now invalidate it **after commit**.
- **`inStock` on the product detail disagreed with the list filter.** Detail used raw `inventory.quantity > 0` while the list subtracted live reservations, so a variant whose entire stock was reserved by other carts was hidden from the listing yet shown purchasable on its own page, then rejected at checkout. Both are now reservation-aware and derived from the same figures.
- **`GET /admin/inventory/low-stock` was an unbounded scan** of the whole table with nested variant and product payloads, filtered in memory, on an endpoint rate-limited only by `adminRead`. It is paginated, and loads the nested payload for the requested page only.
- **The single-adjust response reported `reservedQuantity: 0`** via a hardcoded zero, so immediately after an adjustment the admin UI showed all stock as available even when carts held most of it. It now reads the real reserved figure like the list paths.
- **Removed a mock-detection branch from production code.** `inventory.service` inspected `'mock' in inventoryDelegate.update` and skipped the optimistic CAS entirely when it saw a test double - so the concurrency guard was exercised by real Prisma only and every unit test traversed the non-CAS path. There is now one code path, and the CAS is covered by tests.
- **CSV import stock writes were unsequenced and unaudited**, running per-row outside any transaction, so a partially failed import left some variants written and others not, with no record of which landed. Each row's stock change is now atomic with its ledger row under one run `batchId`. Import deliberately does **not** CAS: it reads inside the transaction and applies relatively, so a sale committing mid-import is preserved rather than failing rows of an otherwise good run.

**Propagation:**
- Severity: HIGH - Layers: backend core (inventory, products, orders, order-processing/shipping/reconciliation workers, Prisma schema) + frontend core (admin console, engine lib/types/stores)
- Migration: **YES** - `20261203010000_inventory_movement_ledger`. Additive: new enums `StockMovementType`/`StockActorType`, eight columns on `InventoryAdjustment` (all nullable or defaulted), a unique index on `idempotencyKey`, three secondary indexes, and `CHECK (quantity >= 0)` on `Inventory`. Pre-ledger rows stay valid - they are backfilled to `actorType: ADMIN` (the one historical writer) and keep `quantityBefore: NULL`, which they genuinely cannot know. Negative stock, if any exists, is corrected to 0 with a `RECONCILIATION` movement before the constraint is added. No downtime, and no backfill beyond that.
- Flag: none - Design impact: none (admin console)
- **Breaking: YES** - `GET /admin/inventory/low-stock` returned a bare JSON array and now returns `{ items, meta }` (identical in shape to `GET /admin/inventory`) and accepts `page`/`limit`. A bare array cannot carry pagination metadata, and the endpoint could not stay unbounded. The paired frontend core 0.6.0 reads `items`; **a client must not be left half-upgraded** - merge the backend and frontend sync PRs together, or the low-stock panel and the dashboard low-stock tile break.
- Other contract changes, all additive: storefront `GET /products/:slug` variants gain `inStock`/`lowStock`/`availableQuantity`; admin `GET /admin/products/:id` variants gain optional `inventory`; `GET /admin/inventory` accepts optional `stock=out|low`; adjust and bulk-update bodies accept optional `reason`; bulk-update and import-csv responses gain `batchId`; `GET /admin/inventory/history/:variantId` items gain the ledger columns.
- Note: reservation-aware filtering cannot be a single Prisma query (it compares two `Inventory` columns against a live aggregate over `CartReservation`), so the filtered endpoints resolve the complete match set via a bounded chunked scan before slicing the page - keeping `total` honest at the cost of one bounded scan per filtered request. Hard-capped at ~200k inventory rows; past that it wants a denormalised `availableQuantity` column.
- Storefront note: the per-variant fields are served by core, but wiring them into each client's own product selector, cards and cart page is **per-client theme work** (`components/product/**`, `components/cart/CartWorkspace.tsx`, `app/(storefront)/products/**` are outside `frontendCore`). Merging the sync PRs alone will not stop a sold-out variant looking buyable on a client storefront.
- Rollback: revert the commit, then `prisma migrate resolve --rolled-back 20261203010000_inventory_movement_ledger` and drop the two enums, the added columns and the check constraint. Ledger rows written in the meantime are lost, but no quantity is changed by the rollback itself.


## [0.5.8] - 2026-11-19

### Fixed
- **An order that ran ahead of its shipment had no repair path.** 0.5.6 made OUT_FOR_DELIVERY courier-driven, but orders already advanced by hand stayed there with the parcel still uncollected, and nothing could bring them back: `OUT_FOR_DELIVERY` only transitions to `DELIVERED`, and `mapShipmentStatusToOrderStatus` returns null for every pre-delivery shipment stage - so "Check courier", the designated repair path, answered "Status already up to date" while the order said out for delivery and the courier said booked.
  "Check courier" is an explicit operator action, so the courier's own tracking is now the authority on it and may walk the order back to the stage the shipment is actually at. The scope is deliberately narrow: a new `mapShipmentStatusToCourierOrderStage` (sync path only) reads BOOKED/PICKED_UP/IN_TRANSIT as order SHIPPED, while `mapShipmentStatusToOrderStatus` is left untouched so a late BOOKED webhook still cannot undo a genuine OUT_FOR_DELIVERY; `ORDER_COURIER_CORRECTIONS` allows `OUT_FOR_DELIVERY -> SHIPPED` and nothing else, and sits outside `ORDER_STATUS_TRANSITIONS` so neither a webhook nor a manual status change can reach it. DELIVERED is never walked back - notifications, COD capture and invoicing have already fired against it. A correction writes an `OrderStatusHistory` row (`triggeredBy: COURIER_SYNC_CORRECTION`) naming the provider status that justified it, and sends the customer nothing.

**Propagation:**
- Severity: NORMAL - Layers: backend core only (order state machine, webhook status mappers, orders service)
- Migration: NO - Flag: none - Breaking: NO - Design impact: none
- Contract change: none. `POST /admin/shipments/:id/sync` keeps its response shape; `synced` can now be true for a backwards correction, with the reason in `message`.
- No frontend change required: the admin fulfilment panel already renders the sync `message` and reloads on `synced`.
- Rollback: revert the commit

## [0.5.7] - 2026-11-18

### Fixed
- **A pickup the courier had already arranged was reported as a system failure.** Shiprocket rejects `/courier/generate/pickup` with HTTP 400 "Invalid Status for pickup generation" when the shipment is past the pickup-request stage - in practice because a pickup already exists for it (it sits in an open Pickup ID / manifest) or the parcel has been collected. That wording matches none of the already-scheduled phrasings in `pickup-detection`, so it fell through to a generic `INTERNAL_ERROR` and the operator was told "Something went wrong. Please try again." on an order where nothing was wrong and nothing needed doing.
  It is deliberately **not** folded into `isExistingPickupMessage`: the message does not prove a pickup exists - a cancelled or delivered AWB produces it too - and treating it as success would tick "Pickup scheduled" on a signal we cannot substantiate, which is the same class of mistake as the manual "out for delivery" flag removed in 0.5.6. It gets its own classifier (`isPickupNotApplicableMessage` -> `SchedulePickupResult.pickupNotApplicable`), never persists a pickup date, and surfaces as a 409 stating what happened, what it usually means, where to confirm it, and that nothing was changed.

**Propagation:**
- Severity: NORMAL - Layers: backend core (pickup detection, Shiprocket adapter, orders service) + frontend core (admin fulfilment panel)
- Migration: NO - Flag: none - Breaking: NO - Design impact: none (admin console)
- Contract change: schedule-pickup may now return 409 `INVALID_STATUS_TRANSITION` where it previously returned a 422/500 `INTERNAL_ERROR` for this provider state.
- Delhivery is unaffected: the classifier only runs on a provider error that matches the new patterns.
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

Platform hardening sweep: five parallel audits (money paths, security, reliability, admin/ops consoles, checkout engine), every finding re-verified in code before it was fixed, each fix with a regression test. Backend unit tests 1567 → 1750.

### Fixed — money paths
- **Paid order, then stock ran out:** a post-capture stock failure on a confirmed prepaid order now cancels it (CAS), releases reservations and coupon usage, notifies the customer and queues the full refund. `prepareCheckout` subtracts other carts' live reservations, like `createOrder`.
- **Inventory restored for stock that was never deducted:** new-flow PREPAID orders cancelled before `PREPAID_CONFIRMED` no longer add stock back (`restore-inventory-on-cancel.ts`).
- **Orphan captures** (money captured, no local order — tab closed, network drop, stale Razorpay order): the `payment.captured` webhook schedules `orphan-capture-check` (45 min, after the checkout session TTL); if still orphaned, `refunds:refund-orphan-capture` refunds it in full — **only** when the Razorpay order's notes prove our checkout created it (payment links / POS are never touched) — and alerts the merchant. Live webhooks arrive as the `deduct-inventory` alias; both paths schedule the check.
- **Coupon cap reached after payment:** the order is created as CANCELLED with a full refund instead of throwing after the money was taken. Coupon finalize is a true CAS on `usesCount`, re-checking `maxUsesTotal` and `maxUsesPerUser`. A replayed confirmation returns the existing order whatever its status.
- **A late `payment.failed` could overwrite a captured payment** (and send a "payment failed" message). Non-refund payment events now stop once the payment is CAPTURED / PARTIALLY_REFUNDED / REFUNDED.
- **Payment retry reuses the Razorpay order** while the amount is unchanged, instead of creating a new one each time.
- **A second credit note overwrote the first:** credit notes are keyed by `providerRefundId`; later notes get `CN-<year>-<seq>-N`.
- **The outbox row for confirmed prepaid orders** is written inside the order transaction (was after commit).
- **Refund double-send after an ambiguous timeout:** every refund job sends a stable receipt (`rf_` + sha256(job id)); retries and unknown outcomes look the refund up at Razorpay (`GET /payments/:id/refunds`, failed refunds ignored) and adopt it instead of re-sending. Lookup failures never send blind.
- **Checkout charged the cart's stale price snapshot:** checkout re-prices against live variant prices and fails with **`PRICE_CHANGED` (409)** listing the changed lines; the cart is already re-priced.

### Fixed — security
- Phone-OTP login is customer-only (admin phones get no OTP; the response is unchanged to avoid enumeration).
- 3 wrong OTP guesses on a phone within 15 minutes invalidate the live OTP and block new sends for the window (`otp:verify-fails:<phone>`).
- Refresh tokens are stored as `sha256:<hex>` (bcrypt matched other JWTs of the same user); existing bcrypt rows keep working until they expire.
- `DELETE /admin/users/:id/ban` refuses ADMIN targets (403), like ban.
- The admin invite setup OTP goes only to the invited email address.
- CSV exports neutralise formula cells (`common/security/csv-cell.ts`).

### Fixed — reliability
- Jobs were treated as terminal one attempt early (BullMQ increments `attemptsMade` before `failed`), so DLQ entries and alerts fired while a retry was still pending.
- The courier booking is saved in its own short transaction right after the provider call; compensating cancels use the right Shiprocket/Delhivery reference.
- Razorpay webhook processing after the event-id lock is wrapped so a failure releases the reservation for redelivery; inbox rows end in ENQUEUED.
- One shared Prisma client per worker process; API Redis `maxRetriesPerRequest=2`; "sent" notification log writes can never throw; the DLQ keeps the original job name/queue; repeatable queues have age caps; reconciliation pages through issues instead of an unbounded IN list.

### Added
- **Scheduled Razorpay capture reconciliation** (`reconciliation:razorpay-capture-reconcile`, every 30 min, last 48 h, at most 20 pages): heals captures whose webhook never arrived, queues orphan refunds (same provenance check), flags duplicate captures for manual review. Flag `RAZORPAY_RECONCILE_ENABLED` (ops DB overlay, default on when `PAYMENT_PROVIDER=razorpay`). Issue types `RAZORPAY_CAPTURE_WEBHOOK_MISSING`, `RAZORPAY_ORPHAN_CAPTURE` (auto-heal by default), `RAZORPAY_DUPLICATE_CAPTURE` (manual).
- **Courier bookings in flight during a crash are recovered:** a booking intent is recorded before the courier call; retries and the `reconcile-booking-intents` sweep (every 10 min) look the booking up at Shiprocket/Delhivery by order number and adopt it instead of double-booking. See `docs/SHIPMENT_BOOKING_LIFECYCLE.md`.
- **Stuck webhook inbox rows are re-driven:** inbox rows store the exact outbox message (`redriveSpec`); `reclaim-stuck-webhook-inbox` (every 5 min) re-drives rows stuck in PROCESSING for longer than `WEBHOOK_INBOX_RECLAIM_AFTER_MINUTES` (10), then FAILED + alert after `WEBHOOK_INBOX_RECLAIM_MAX_ATTEMPTS` (3). Rows without a spec go to FAILED for operator replay.
- A startup warning in production when `DATABASE_URL` has no `connection_limit`.

**Propagation:**
- Severity: **HIGH** (money loss / double refund / double booking paths) - Layers: backend `src/modules/{orders,payments,auth,users,admin,shipping,coupons}`, `src/common/**`, `queues/**`, prisma — pairs with frontend-core 0.5.0
- Migration: **YES, additive** — `20260820000000_webhook_inbox_reclaim` (`WebhookInboxEvent.redriveSpec` JSONB, `reclaimAttempts` INT default 0, `OutboxMessage(jobId)` index). Applied by the normal deploy (`prisma migrate deploy`).
- Flag: `RAZORPAY_RECONCILE_ENABLED` (default on for Razorpay) - Design impact: none - Breaking: behaviour only — new `PRICE_CHANGED` 409 (handled by frontend-core 0.5.0); `confirm-prepaid` may return a CANCELLED order; admin phones get no OTP
- **Ops action per client:** append `?connection_limit=10&pool_timeout=20` to `DATABASE_URL` in the VPS backend `.env` (a warning is logged until it is set).
- Rollback: revert the release; the migration is additive and can stay.


## [0.4.0] - 2026-10-21

### Fixed
- **Refunds that failed were abandoned silently.** The refunds worker wrote a "Refund initiated" history row *before* calling Razorpay, so every failed attempt left one behind (three rows, three failures, then BullMQ gave up after ~6 s) while the money stayed with the merchant. Commonest cause: the order is cancelled after the payment was settled to the bank, so Razorpay has too little balance to refund from. Now:
  - history is written only when the provider **accepts** the refund (`Refund sent to provider (N paise) — ref rfnd_…`);
  - a provider **refusal** (4xx, e.g. low balance) skips the pointless fast retries and goes onto a slow automatic schedule — 15 min, 1 h, 3 h, then every 6 h for ~3 days (`src/common/payments/refund-retry-policy.ts`); transient errors keep the 3 fast BullMQ attempts first;
  - one `Refund failed (…): <provider reason>. Retrying automatically…` note + one alert email when it first fails; after the window, `Refund still owed …` + a terminal alert;
  - the reservation is always released on failure, so the amount is refundable again; the CAS gate still makes a double refund impossible.
- **Refund history rows showed the pre-cancel status** ("Shipped" after "Cancelled" on courier-cancelled orders): refund rows are events and now use the order's *current* status.
- **`refund.processed` was ignored for captured payments**: the order-processing worker's duplicate-capture guard returned early for every refund event, so a refund Razorpay completed never set the payment/order to REFUNDED. Refund events now pass; the refund entity's own amount is used.
- **`refund.failed` is handled**: releases the reservation, notes it and re-queues the refund (auto-retry). Webhook dedupe for `refund.*` is now per refund id, so a second refund event on the same payment is not dropped.
- **A refund refusal no longer opens the payment circuit breaker** (which would also block checkout). Razorpay error bodies are parsed (`PaymentProviderError` with code + description) instead of a bare HTTP status.
- Customers never see merchant-side refund notes (provider errors, retries).

### Added
- **`POST /api/v1/admin/orders/:id/refund/retry`** (`orders:refund`, idempotent) — retry a refund that is still owed; 409 when nothing is owed.
- Admin order detail: **`refundOwed`** `{ amountPaise, autoRetrying, lastError, lastFailedAt }` (null when nothing is owed). "Owed" = cancelled, provider-paid, payment CAPTURED/PARTIALLY_REFUNDED with nothing pending (`src/modules/orders/refund-owed.ts`).
- `GET /admin/orders?refund=owed` and **`refundsOwed`** on `GET /admin/dashboard/action-queue` (same predicate — the count equals the list).

**Propagation:**
- Severity: **HIGH** (customer money owed with no visibility; refunds never finalised) - Layers: backend (`queues/workers/{refunds,order-processing}.worker.ts`, `modules/orders/**`, `modules/dashboard/**`, `modules/payments/**`, `common/errors/payment-provider-error.ts`, `common/payments/refund-retry-policy.ts`, policy registry, contract check, docs) — pairs with frontend-core 0.4.0
- Migration: NO - Flag: none - Design impact: none - Breaking: NO (additive fields/route/filter)
- **Ops action per client:** subscribe the Razorpay webhook to **`refund.failed`** (Dashboard → Webhooks) in addition to `payment.captured`, `payment.failed`, `refund.processed`.
- Existing stuck refunds (cancelled + captured + nothing pending) appear under "Refunds still owed" after deploy; retry them from the order page once the Razorpay balance allows.
- Rollback: revert the files; no data changes.

## [0.3.1] - 2026-10-21

### Fixed
- **`core-manifest.json` did not list the ops console.** `frontend/components/ops/**` was never core, so ops fixes (including the 0.3.0 rebuild) never reached clients through the sync — 0.3.0 had to be hand-carried. Now core, together with `frontend/components/maintenance/**`, `frontend/components/providers/**` and `frontend/contexts/**` (engine code that is already identical in every client).

**Propagation:**
- Severity: MEDIUM (sync coverage) - Layers: `core-manifest.json` only
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Note: the manifest change takes effect from the next release after this one (each client syncs against its previous manifest). Clients already on 0.3.0 have these files identical to core.
- Rollback: revert the manifest entries.

## [0.3.0] - 2026-10-21

### Fixed
- **`PATCH /admin/orders/:id/status` hung on every request.** Its `requireRefundPermission` preHandler was a plain synchronous function; Fastify treats a non-async hook as callback-style and waits for `done()`, which it never called. Every manual status change hung until the client timed out — only the 403 (refund without `orders:refund`) path ever completed. It went unnoticed because no admin screen called the route, which also meant **local-delivery orders could never be moved to Out for delivery / Delivered** (they have no courier webhooks). Now `async`; regression test drives it through a real Fastify request and fails on the old code.

### Added
- **`GET /admin/dashboard/action-queue`** (`dashboard:read`) — what needs the merchant now: `ordersToFulfil` (CONFIRMED), `ordersProcessing` (PROCESSING), `ordersAwaitingPayment`, `returnsToReview`, `reviewsToModerate`, `lowStockVariants` / `outOfStockVariants` (same available-stock rule as `/admin/inventory/low-stock`). Every count is a single filter, so it equals the list it links to.
- **`GET /admin/dashboard/order-status-counts`** (`orders:read`) — per-status counts for a window and the equal-length window before it, in one call (the orders overview previously made eight list calls). `byStatus` always carries all nine statuses.
- **`GET /ops/overview`** (`ops:read`) — one-call ops overview: load-shed state, config readiness (`missingRequiredKeys`, `restartPendingKeys`), per-queue counts + dead-letter breakdown, people/invite counts, failed audit entries in 24h, recent audit with actor, pending OTP challenges. Read-only, not audited.
- `GET /ops/audit/logs`: `actor { id, name, email }` per item (additive); `actionType` is validated against the `OpsActionType` enum — an unknown value is now 400 instead of a Prisma 500.
- `GET /ops/config/overview`: `restartPending` per item (additive) — a saved DB-overlay value differs from this process's env.

### Changed
- `GET /admin/dashboard/sales-chart` is **zero-filled**: every bucket in the range is returned (quiet days as 0), so charts space the x-axis by time. Ranges over 1000 buckets fall back to sparse points.

**Propagation:**
- Severity: **HIGH** (status-update hang blocks local-delivery fulfilment) - Layers: backend (`modules/dashboard/**`, `modules/orders/orders.routes.ts`, `modules/ops/**`, `common/auth/admin-endpoint-policy-registry.ts`, `scripts/admin-contract-check.js`, docs) — pairs with frontend-core 0.3.0
- Migration: NO - Flag: none - Design impact: none
- Breaking: NO — new routes and fields are additive. `sales-chart` returns more points (zero buckets) in the same shape; a consumer that treated "no point" as "no data" now sees explicit zeros.
- Rollback: revert the files; no data changes.

## [0.2.1] - 2026-08-19

### Fixed
- **Invoices billed by weight silently fell back to a piece count on any order placed before the weight snapshot existed.** `OrderItem.weightGrams` arrived in 0.2.0, but the invoice loader's variant `select` never included `ProductVariant.weight` — so for an older order there was no weight from ANY source and the line printed `1 pcs` for a 1 kg pack, with a per-piece rate on a tax invoice. The order-time snapshot still takes precedence wherever it exists (an invoice is a legal record; re-packing a product from 500 g to 1 kg must never rewrite invoices already issued), but a MISSING snapshot now falls back to the catalogue weight instead of printing the wrong unit. The precedence rule is stated once, in the exported `resolveInvoiceLineWeightGrams`, and covered by tests — including that a recorded `0` is kept rather than being treated as "unknown", since 0 means "not sold by weight".
- **Items-table columns collided.** Every numeric cell is right-aligned flush against its neighbour and the table had no gutter, so wide headers ran together — `QUANTITY` touched `RATE (EX-GST)` on live invoices. Added 5pt cell padding, eased header letter-spacing (0.8 → 0.5), and rebalanced all three layouts (plain / CGST+SGST / IGST) to widen ITEM, QUANTITY and RATE; each still sums to exactly 100%.

**Propagation:**
- Severity: **HIGH** (a wrong unit and a wrong rate basis on a GST document) - Layers: backend only (`modules/invoices/generate-invoice.ts`, `modules/invoices/invoice-pdf.ts` + tests) — no frontend change
- Migration: NO - Flag: none - Design impact: invoice PDF layout only - Breaking: NO
- **Invoices already issued are NOT rewritten** — generation is once-per-order and the stored PDF is immutable. To re-issue affected invoices, delete the `Invoice` row for those orders and let the next download regenerate; note this allocates a NEW sequential invoice number, so only do it for invoices not yet sent or reported.
- Rollback: revert the two files; behaviour returns to piece counts on legacy orders.

## [0.2.0] - 2026-08-17

### Fixed
- **A half-configured Turnstile took a storefront's ENTIRE auth surface down, silently.** With `TURNSTILE_SECRET_KEY` set, the API requires a challenge token on login, register, send-otp and forgot-password. The storefront decided *independently* whether to render the widget, from its own build-time `NEXT_PUBLIC_TURNSTILE_SITE_KEY`. On raghava-organics that variable was absent from the production build: no widget rendered, no token was sent, and **every one of those four endpoints returned `VALIDATION_ERROR` / "Challenge token is required"**. Health checks stayed green; neither side could detect the disagreement. Worse, a token-less request is recorded as a challenge FAILURE, so three customer retries locked that IP for 15 minutes — retrying escalated the outage.
  `GET /store/config` now publishes the contract — `authChallenge: { required, provider, siteKey }` — so the browser reads enforcement from the same place that enforces it and the two cannot disagree. `siteKey` comes from the new optional `TURNSTILE_SITE_KEY` (public by design; it already ships in the widget markup), which also means rotating the key no longer needs a frontend rebuild. Startup warns loudly when a secret is configured with no site key, rather than refusing to boot — deployments that set the key only on the storefront are still correct.

### Security
- **Password reset: five defects fixed.** (1) A trailing slash on `STOREFRONT_URL` produced `https://shop//reset-password?token=...`, a 404 in every reset email with nothing logged to explain it — the value is now normalised, as the CORS plugin already did. (2) `resetUrl` was interpolated into the email HTML unescaped, unlike every sibling template. (3) Invalid, already-used and expired tokens returned *distinguishable* codes (`INVALID_CREDENTIALS` vs `TOKEN_EXPIRED`), an oracle for probing whether a token — and therefore an account — ever existed; all three now return one indistinguishable rejection. (4) The raw reset token was written into the outbox payload alongside the URL that already contains it, doubling its exposure in a table that outlives delivery. (5) **A banned user could reset their password and recover the account** the merchant had deliberately locked out; the reset is now refused (with the same generic rejection, so the ban is not disclosed here either).

### Added
- **`OrderItem.weightGrams`** — per-unit net weight snapshotted at order time so invoices can bill by weight. Deliberately a snapshot, not a live read of `ProductVariant.weight`: an invoice is a legal record, and editing a product from 500 g to 1 kg must not silently rewrite the weight printed on every past invoice.
- **`common/units/line-quantity.ts`** — resolves how a line's quantity is printed. Weight-based lines show the TOTAL weight (2 x 500 g = `1 kg`) with a per-kg rate so `quantity x rate = taxable value` still reconciles; count-based lines are unchanged (`2 pcs`, per-piece rate). The unit travels per ROW because a catalogue mixes both, and a single "Quantity (kg)" column would state a kilogram figure against a bottle — false on a tax document. A zero/negative/unparseable weight falls back to a piece count rather than inventing one.

### Changed
- Invoice items table: `Qty` becomes `Quantity` (wider, to fit `0.5 kg`), `Unit Price` becomes `Rate (ex-GST)` with a `/kg` suffix on weight lines. The rate divisor now matches the printed quantity — dividing by unit count while printing kilograms would have relabelled a per-pack price as per-kg.

**Propagation:**
- Severity: **HIGH** (the challenge mismatch is a total auth outage; the reset defects are security) - Layers: backend (`common/auth/auth-turnstile.ts`, `common/units/**` new, `config/app.config.ts`, `modules/auth/auth.service.ts`, `modules/settings/**`, `modules/invoices/**`, `modules/orders/orders.service.ts`, notification templates, schema + migration) — pairs with frontend-core 0.2.0
- **Migration: YES** — `20260816000000_order_item_weight_grams` adds one nullable column to `OrderItem`. Additive; pre-existing orders print piece counts (there is nothing to backfill from — the variant's CURRENT weight is not evidence of what was sold).
- Flag: none - Design impact: none - Breaking: NO (`authChallenge` is additive; `TURNSTILE_SITE_KEY` is optional and the storefront falls back to its own env var)
- **Post-deploy action:** set `TURNSTILE_SITE_KEY` on any client whose backend holds `TURNSTILE_SECRET_KEY`. Verify with `curl <api>/store/config | jq .authChallenge` — `required: true` with `siteKey: null` means the storefront build must supply the key itself, or auth is down.
- Rollback: revert the files; the migration is inert if left in place.

## [0.1.99] - 2026-08-15

### Added
- **Gallery photos carry the date they were TAKEN, not just the date they were uploaded** — the backing data for the storefront's new timeline view (pairs with frontend-core 0.1.70). `GalleryImage` gains `capturedAt` (nullable, merchant-entered), plus `width`/`height` read from the image header at upload. The API exposes a server-computed `timelineDate` (`capturedAt ?? createdAt`) and orders newest-first by it, so no client re-derives the fallback or disagrees about ordering. A `capturedAt` in the future, or one that does not parse, is rejected with a 400 rather than silently landing at the top of the timeline.
- `modules/media/image-dimensions.ts` — dependency-free intrinsic-size reader for PNG / JPEG / GIF / WebP (all three VP8 variants), used so the storefront can lay photos out at their true aspect ratio instead of square-cropping every tile. Returns `null` on anything it cannot parse (never throws, never blocks an upload) and rejects implausible sizes. The JPEG path walks marker segments to the true SOF frame header and excludes the markers that merely look like one (DHT `0xC4`, JPG `0xC8`, DAC `0xCC`) — the classic way naive parsers read a Huffman table as image dimensions.

### Changed
- **CI now runs the frontend gates.** `reliability-ci.yml` gains a `frontend-gates` job (typecheck → lint → unit tests → **production build**) alongside the backend gates. The build step is the point: it is the same command the VPS deploy runs, so a frontend compile error now fails the PR instead of the deploy. Previously a client PR could go green with a frontend that did not compile — which is exactly what happened during the 0.1.98 sync. `.github/workflows/**` is NOT core-synced, so this file must be hand-carried into each client repo.

**Propagation:**
- Severity: NORMAL - Layers: backend (`prisma/schema.prisma` + migration, `modules/gallery/**`, `modules/media/image-dimensions.ts`) — pairs with frontend-core 0.1.70 - Plus **hand-carry**: `.github/workflows/reliability-ci.yml` (not core-synced)
- **Migration: YES** — `20260815000000_gallery_captured_at` adds three nullable columns + an index to `GalleryImage`. Additive and backward-compatible: existing photos keep working and fall back to their upload date. Runs automatically via the deploy script.
- Flag: none (the timeline replaces the grid on clients that ship the paired theme component; clients without a gallery page are unaffected) - Design impact: none in core - Breaking: NO (all new fields are additive; `capturedAt` is optional on write)
- **Post-deploy note:** older photos have no `capturedAt` and will group under their upload month. The merchant should set "Photo date" on them in the admin gallery for the timeline to read as a real journey.
- Rollback: revert the files; the migration can be left in place (nullable columns are inert).

## [0.1.98] - 2026-08-15

### Security
- **F-1 (High) — account takeover via mass assignment on `PATCH /users/me`.** The endpoint accepted `email` and `phone` as ordinary profile fields. Anyone holding a victim's access token could rebind the account to attacker-controlled identifiers; the uniqueness checks only proved a value was unused, never that the requester owned it. Password reset and phone-OTP recovery then pointed at the attacker — full takeover. **Both fields are removed from the profile schema** (`additionalProperties: false` makes an attempt a 400) and from `UpdateProfileInput`; the service also refuses them defensively, so a future schema slip cannot silently reopen the path.
  New verified flow — `POST /users/me/identifier/change/request` + `/verify`: a code goes to the identifier **already on the account** (the ownership proof a stolen token cannot satisfy — note that OTP'ing only the NEW value would be useless, since the attacker owns it) and, when setting a new value, a second code to that value so a typo cannot hand recovery to a stranger's mailbox. A phone-only account confirms by SMS and vice-versa. Commit re-checks the conflict, **revokes every session** (remediation #7), and emails an `AccountIdentifierChanged` security alert to the previous address. 10-minute challenges, 5-attempt cap, 60s resend cooldown, `authSensitive` rate limit, masked targets in responses, constant-time code comparison.
- **F-2 (Medium) — refresh-token reuse after rotation.** Rotation was implemented, but a deliberate 60-second concurrency grace (for browsers bursting parallel 401-retries on one shared cookie) accepted a just-rotated token — which the test replayed. The grace is now **10 seconds**, and the substantive fix: a replay **outside** the grace is treated as theft and **revokes the entire session family** (RFC 9700 §4.14.2) instead of merely 401-ing. Previously a thief who rotated a stolen token first kept a working session while the victim was quietly logged out. Covered on both the pre-check and the lost-CAS race path.

### Added
- `AccountIdentifierChanged` email template (email channel only — SMS/WhatsApp need provider-approved template names, so a phone-only account gets no alert; logged rather than hidden).
- `frontend/components/account/**` added to the frontend core manifest so the shared identifier-change dialog stays identical fleet-wide instead of being hand-carried.

**Propagation:**
- Severity: **HIGH (security)** — apply to every client - Layers: backend (`modules/users/*`, `modules/auth/auth.service.ts`, notification templates, `core-manifest.json`) — pairs with frontend-core 0.1.69
- Migration: NO - Flag: none - Design impact: none - **Breaking: YES (client-visible API)** — `PATCH /users/me` no longer accepts `email`/`phone`; any caller sending them gets a 400. The paired frontend release moves those to the verified flow. A client on an older frontend would lose email/phone editing until it syncs, and must not be left half-upgraded.
- Rollback: revert the files — restores the takeover path; do not roll back without compensating controls.

## [0.1.97] - 2026-08-10

### Fixed
- **Downloaded invoice files were named differently from the invoice number printed inside them.** The endpoints already send `Content-Disposition: attachment; filename="INV-<year>-<seq>.pdf"`, but browsers hide response headers from cross-origin JS unless they are explicitly exposed, so the storefront/admin could not read it and fell back to guessing from client state. `content-disposition` is now in the CORS `exposedHeaders` allowlist (pairs with frontend-core 0.1.68, which reads it). Also benefits the CSV export routes, which set the same header.

**Propagation:**
- Severity: NORMAL - Layers: backend (`common/plugins/cors.plugin.ts`) — pairs with frontend-core 0.1.68
- Migration: NO - Flag: none - Design impact: none - Breaking: NO (additive response-header exposure; no new origin is allowed)
- Rollback: revert the file (same-origin deployments keep working; cross-origin ones fall back to the caller's filename)

## [0.1.96] - 2026-08-10

### Fixed
- **A ₹650 line was taxed at 12% while the product editor showed 5% — the calculation, not just the label.** `resolveLineItemGstRatePercent` let the variant's stamped `gstRatePercent` win over the product's `attributes.gstRate`. The stamp is a denormalised copy: products saved before the GST-rate editor existed never stored `attributes.gstRate`, the editor displays its default ("5") for them, but their variants still carry the legacy pre-GST-2.0 default stamp of 12 — so invoice AND checkout-breakup math used 12%. Precedence is now: explicit `attributes.gstRate` (the value the editor shows and saves, including explicit 0 for NIL-rated goods) → variant stamp only when it holds a LIVE GST 2.0 slab (a 12/28 stamp with no explicit attribute rate can only be the dead legacy default and is never billed) → platform default 5%. No data migration needed — stale rows resolve correctly at runtime; re-saving a product still re-stamps its variants.

### Changed
- **Sequential invoice numbering reinstated** (explicit merchant decision — consecutive serials are what CAs/GST officers expect on the books): `INV-{YYYY}-{5-digit-seq}`, restarting each year, allocated exactly ONCE per order inside the Invoice-creating transaction as max(year sequence) + 1 — no counter table; the `invoiceNumber` unique constraint arbitrates concurrent allocations and a 3-attempt retry re-scans on the losing side. Regeneration/self-heal reuses the stored number, so the defect that motivated the 0.1.86 derived scheme (serials burned + gaps on re-render) cannot return. `deriveInvoiceNumber` and the `INVA-` collision series are removed; derived-era rows keep their numbers and are skipped by the scan.
- **Credit-note serials shortened to `CN-{YYYY}-{seq}`** (invoice number minus its `INV-` prefix): `CN-INV-YYYY-#####` was 17 characters, breaching the 16-character serial limit (CGST Rule 53 mirrors Rule 46(b)). The full original invoice number still prints on the credit note via `originalInvoiceNumber`.

**Propagation:**
- Severity: **HIGH** (the rate bug mis-taxed live orders on every surface — invoice + checkout breakup) - Layers: backend only (`common/shipping/product-tax-fields.ts`, `modules/invoices/generate-invoice.ts`, `queues/workers/order-processing.worker.ts`, `modules/orders/order-number.ts` comment, tests) — no frontend change (invoice number and tax figures are rendered verbatim from the API)
- Migration: NO (existing rows untouched; stale variant stamps resolve correctly at runtime) - Flag: none - Design impact: none - Breaking: NO
- **Post-deploy note:** invoices issued before this ships carry the old numbers/rates in their stored PDFs. Deleting an `Invoice` row makes the next download regenerate it with the corrected rate and a fresh sequential number.
- Rollback: revert the files (numbering returns to order-derived; the rate bug returns)

## [0.1.95] - 2026-08-10

### Changed
- **Delivery/shipping is no longer taxed and no longer appears as an invoice item row** (explicit merchant policy, reverting 0.1.92's composite-supply treatment). The delivery charge is an untaxed pass-through shown only in the totals section; the tax base everywhere (invoice AND checkout breakup) is goods only: `Σ(taxable + CGST + SGST + IGST) === items gross − discount`. `buildOrderGstTaxLines` drops its `shippingPaise` input; the delivery-rates `taxBreakup` reconciles against the goods total. If statutory composite-supply treatment is ever required, confirm with the client's CA before reinstating.
- **TAX INVOICE table redesigned to the standard trade format** (modelled on a real workshop invoice the merchant supplied): each goods row shows HSN, GST rate %, qty, **ex-GST unit price**, **taxable value**, the tax columns for the supply type (CGST+SGST within state, a single IGST column out of state — never both sets), and the row total (taxable + tax = what the customer paid for the line). Totals stack sums visibly: Taxable Value + CGST/SGST (or IGST) + Delivery/Shipping (untaxed) = Grand Total. The old presentation double-read: GST-inclusive unit prices alongside separate GST columns. Renderer takes an explicit `isInterState` (falls back to the has-IGST heuristic). Plain (non-GST) invoices are unchanged.
- Invoice numbering: intentionally NOT renumbering pre-derived-scheme invoices — legacy `INV-YYYY-#####` rows keep their issued numbers (merchant decision 2026-08-10); only orders invoiced after 0.1.86 use the derived `INV-<order-ref>` format. Both formats coexist by design.

**Propagation:**
- Severity: NORMAL - Layers: backend (`common/gst/inclusive-gst.ts`, `modules/invoices/{generate-invoice,invoice-pdf}.ts`, `modules/cart/cart.service.ts`, tests) — pairs with frontend-core 0.1.67 (checkout breakup copy)
- Migration: NO - Flag: existing GST billing toggle - Design impact: invoice PDF layout only - Breaking: NO (`taxBreakup` shape unchanged; its sum now equals the goods total instead of goods+shipping)
- Rollback: revert the files

### Fixed
- **Propagation gap documented + closed by hand:** the 0.1.92 `NGINX_AUTO_RELOAD` default lived in the template's `deploy.yml`, but `.github/workflows/**` is NOT part of `core-manifest.json` and client deploy workflows genuinely diverge per client — so the default never reached any client, and the 0.1.93 deploys resolved the vhost and detected drift yet still took the warning-only path. The env block was hand-carried into both client repos on 2026-08-10 (raghava `80bac03`, sbgs `6bc7a00`). **Rule: a change to any `.github/workflows/*` file must be hand-carried to every client repo** — the release train does not deliver it.

## [0.1.94] - 2026-08-10

### Added
- **Pincode-based intra/inter-state GST classification** (`@common/gst/pincode-state`, vendored dataset). Whether an order is CGST+SGST (within the state) or IGST (out of state) is now decided from PINCODES — the admin's pickup pincode vs the buyer's delivery pincode — via the industry-standard 3-digit PIN-prefix → state/UT mapping (ClearTax/India Post pattern), with GST state codes attached. Genuinely shared prefixes (244 UP/UK, 682 KL/Lakshadweep, 396 GJ/DNH&DD, 737 Sikkim-in-WB-range, 813 BR/JH, …) resolve dominant-first and are disambiguated by the typed state name; when neither pincode maps, the legacy case-insensitive state-name compare remains the fallback. Fixes misclassification when customers type "TS"/"Pondicherry"/misspellings (previously any string mismatch billed IGST).
- **Checkout tax breakup on `GET /cart/delivery-rates`.** When GST billing is enabled the response carries `taxBreakup { gstBillingEnabled, isInterState, taxableAmountPaise, cgstPaise, sgstPaise, igstPaise }` — the GST carved OUT of the GST-inclusive payable total (items − discount + shipping) with the exact invoice math, so checkout and invoice always reconcile: `taxable + CGST + SGST + IGST === payable total`, and the payable total never changes (₹600 at 5% → base 600×100/105). Merchant-fulfilled LOCAL delivery is intra-state by construction. Breakup computation is fail-open: any error logs a warning and omits the field — a tax display never blocks a quote. With GST billing off the field is absent (the price IS the base price).

### Changed
- GST carve-out math moved to `@common/gst/inclusive-gst` (`buildOrderGstTaxLines`, `computeInclusiveGstSplit`, `summarizeGstTaxLines`) so invoices and checkout share one implementation and one rounding policy; `generate-invoice.ts` re-exports the historical names. The effective GST-billing rule is likewise shared via `@common/gst/gst-billing` (`computeEffectiveGstBillingEnabled`, non-throwing `resolveGstCheckoutContext`). `SellerProfile` gains `pincode` (pickup-pincode chain: StoreSettings → ops overlay → env).
- Cart item reads select `product.attributes` (legacy per-product GST-rate fallback for the breakup; response schemas still strip it — never serialized to clients).
- Docs: `ROUTE_SURFACE_COMPLETE_REFERENCE.md` documents `taxBreakup` and drops the stale "`400` when GST invoicing is disabled" claim (untrue since 0.1.92); `BRD.md` BR-GST-02 amended to pincode classification + new BR-GST-02a (checkout breakup).

**Propagation:**
- Severity: NORMAL - Layers: backend (`src/common/gst/*` new, `modules/invoices/generate-invoice.ts`, `modules/cart/cart.service.ts`, `modules/cart/cart.schemas.ts`, tests) — pairs with frontend-core 0.1.66 (checkout breakup UI)
- Migration: NO - Flag: gated at runtime by the existing GST billing toggle (StoreSettings) — no new flag - Design impact: none - Breaking: NO (additive response field)
- Rollback: revert the files (classification falls back to raw state-string compare; checkout loses the breakup rows)

## [0.1.93] - 2026-08-10

### Fixed
- **The deploy script has never been able to find the live nginx vhost on any client VPS.** `resolve_nginx_live_conf` matched only filenames ending in `.conf` — in its candidate list AND in its `server_name` fallback greps — but Debian/Ubuntu's nginx convention, which both live client boxes use, has **no extension** (`/etc/nginx/sites-available/raghavaorganics.com`). Resolution therefore always fell through to the "first deploy" default `<domain>.conf`, a path that does not exist, so **every deploy logged "first deploy?" and silently skipped the nginx sync entirely** — which is why the 0.1.90 upload-exemption fix deployed green without ever reaching the edge. Worse, with `NGINX_AUTO_RELOAD=1` (new default in 0.1.92) the script would have CREATED `<domain>.conf` and symlinked it into `sites-enabled`, leaving two server blocks for the same `server_name` beside the real vhost. Matching is now extension-agnostic in both the candidate list and the discovery greps, and the genuine-first-deploy default follows whatever convention the box already uses.

### Changed
- Resolution moved to `scripts/lib/resolve-nginx-live-conf.sh` (honours `NGINX_ROOT`) so it is unit-testable, and covered by `src/common/plugins/nginx-conf-resolver.test.ts` — real bash against real directory fixtures, including the exact live-VPS layout (extension-less vhosts + `.bak` siblings + a `sites-enabled` entry), `.conf`-convention boxes, project-named files, `server_name` discovery of oddly-named files, a near-miss domain, and both first-deploy defaults.

**Propagation:**
- Severity: **HIGH** (nginx sync was a silent no-op fleet-wide; the 0.1.92 auto-reload default would have created duplicate vhosts) - Layers: backend (`scripts/vps-deploy.sh`, new `scripts/lib/resolve-nginx-live-conf.sh`, new test)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- **Deploy note:** the first deploy carrying this fix is the one that finally applies pending `nginx/client.conf.template` changes — expect "Nginx config drift detected" then "Nginx reload succeeded" in its log (a backup is taken first, and a failed `nginx -t` restores it).
- Rollback: revert the files (nginx sync silently stops working again)

## [0.1.92] - 2026-08-10

### Fixed
- **Turning GST invoicing OFF no longer disables invoicing entirely.** The flag hard-gated generation, the queue enqueue, the self-heal path, and BOTH download endpoints (customer 404, admin `400 "GST invoicing is disabled"`), so a merchant switching it off lost every invoice — including for orders already placed. The flag now controls only the DOCUMENT: on → "TAX INVOICE" with the GST breakdown, off → plain "INVOICE" with no tax columns. Every order keeps a downloadable invoice either way (a customer is always entitled to a bill). `SellerProfile.gstBillingEnabled` is now `gstInvoicingFlag && (merchantToggle ?? hasGstin)`; the two old flag-gate tests are inverted into regression guards.
- **GST was under-declared: the delivery charge was excluded from the tax base.** Under GST a delivery charge is part of a composite supply and attracts the rate of the PRINCIPAL supply — it is not tax-free. An invoice with ₹1,400 of goods + ₹167.70 delivery carved tax from ₹1,400 only. Shipping is now its own line row, classified (HSN + rate) after the largest item line.
- **GST was over-declared when an order carried a discount:** tax was carved from the pre-discount amount. The order-level discount is now apportioned across item rows (largest-remainder, exact to the paise) and rows print their NET amount — the consideration actually charged.
- New `buildInvoiceTaxLines()` guarantees the invariant **Σ(row taxable + CGST + SGST + IGST) === subtotal − discount + shipping**, property-swept across rates 5/12/18/28 and awkward shipping/discount amounts. Amounts stay GST-INCLUSIVE: tax is carved out, never added, so the grand total never moves.

### Changed
- **`NGINX_AUTO_RELOAD` now defaults to `1`** in `deploy.yml` (override per client with repository variable `NGINX_AUTO_RELOAD=0`), so an edge-config fix can no longer merge, deploy green, and silently not be live. `vps-deploy.sh` is hardened for that default: non-interactive `sudo -n` only (a runner without the grants degrades to the warning path instead of hanging or failing an otherwise-healthy deploy), a timestamped backup is taken before overwriting, and a failed `nginx -t` now **restores the backup** before failing — previously it left a broken vhost in place to detonate on the next unrelated reload.

**Propagation:**
- Severity: **HIGH** (invoicing lost when the GST toggle is off; tax figures wrong when shipping or discounts are present) - Layers: backend (`gst-invoicing-flag.ts`, `generate-invoice.ts`, `orders.service.ts`, `order-processing.worker.ts`, `scripts/vps-deploy.sh`, `.github/workflows/deploy.yml`, tests)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO for API shape. **Behavioural:** invoices now exist for every order regardless of the GST flag, and invoices generated from now on include shipping in the tax base. Already-issued invoices are immutable and unchanged; delete the `Invoice` row to re-render one under the same number.
- Frontend pairing: frontend-core 0.1.65
- Rollback: revert the files

## [0.1.91] - 2026-08-09

### Changed
- **Docs + agent rules capture the multipart/Nginx edge requirement** (docs-only; no runtime change). `CLIENT_VPS_SETUP_GUIDE.md` §11.1 gains the upload-exemption rule and the exact render+install+reload procedure for a live VPS (template lives under `backend/`, live vhosts have no `.conf` extension, `envsubst` is mandatory, back up + `nginx -t` before reload). `MASTER_DEPLOYMENT_PLAYBOOK.md` gains troubleshooting entry **H.0 — "Admin file upload returns 500 and nothing appears in the API logs"**, whose diagnosis is precisely the *absence* of a log line. `HARDENING_HISTORY.md` records the incident, the three occurrences, and the reusable "mystery 500" diagnostic playbook. `ROUTE_SURFACE_COMPLETE_REFERENCE.md` flags the edge requirement above the upload routes. The agent rules file (`frontend-agent-rules.md` + all mirrored IDE copies) gains a mandatory step so an agent adding a multipart endpoint updates the Nginx regex in the same change.

**Propagation:**
- Severity: LOW (documentation) - Layers: docs + agent rules (`docs/CLIENT_VPS_SETUP_GUIDE.md`, `docs/MASTER_DEPLOYMENT_PLAYBOOK.md`, `docs/HARDENING_HISTORY.md`, `docs/ROUTE_SURFACE_COMPLETE_REFERENCE.md`, `frontend-agent-rules.md`, root `CLAUDE.md` + `.agents`/`.cursor`/`.devin` mirrors)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Pairs with 0.1.90 (the code + CI guard for the same defect)
- Rollback: revert the docs

## [0.1.90] - 2026-08-09

### Fixed
- **Store-logo upload 500'd before the request ever reached the backend — nginx, not the API.** Routes under the generic `^/api/v1/admin/` nginx block carry `auth_request /_maintenance_gate`, which forces nginx to buffer the entire request body before running the subrequest; for multipart uploads that fails and nginx returns 500 (small files happen to slip through). `POST /admin/settings/store/logo` did not match the upload-exemption location, so both "Use storefront logo" and file picking failed with an untraceable "Something went wrong" and **no API log line at all**. The exemption regex now covers it.
- **`POST /admin/products/import-csv` had the identical latent defect** (found by the new drift guard, not by report): bulk CSV product import was silently 500-ing at nginx for anything but a tiny file. Now exempted too.
- **Framework/plugin CLIENT faults are no longer masked as 500s.** Fastify- and plugin-raised errors (multipart file-too-large, content-type parser faults, malformed bodies) carry an accurate 4xx `statusCode` but are not `AppError`s, so they fell through to the generic 500 branch — wrong status, useless message, **and a false internal-outage alert**. The handler now honours 4xx statuses with a safe whitelisted message (`FST_REQ_FILE_TOO_LARGE` → 413 "The uploaded file is too large…"), logs at `warn`, and fires no alert; 5xx-class framework errors are still masked and still alert.
- **Logo upload route hardening**: multipart read failures are caught and classified (413 for over-limit, 400 for unreadable) instead of escaping as unhandled 500s.

### Added
- **CI drift guard `multipart-nginx-coverage.test.ts`**: scans every `*.routes.ts` for handlers that read a multipart body and asserts each is covered by the nginx upload-exemption regex (and that ordinary admin routes are NOT). This class of bug is invisible in application logs, so it is now caught at build time — it is what surfaced the CSV-import defect.

**Propagation:**
- Severity: **HIGH** (admin uploads broken in production) - Layers: backend (`nginx/client.conf.template`, `src/common/errors/error-handler.ts`, `src/modules/settings/settings.routes.ts`, new + updated tests)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- **DEPLOY ACTION REQUIRED:** `nginx/client.conf.template` changes do NOT auto-apply. Either deploy with `NGINX_AUTO_RELOAD=1`, or on the VPS copy the rendered template to the live vhost and `nginx -t && systemctl reload nginx`. Until nginx is reloaded, admin uploads keep failing regardless of the app version.
- Frontend pairing: frontend-core 0.1.64 (right-sized logo upload + layout-safe preview)
- Rollback: revert the files (uploads break again)

## [0.1.89] - 2026-08-09

### Added
- **Invoice logo file UPLOAD, stored in the database row** (`StoreSettings.logoData`/`logoMimeType`, migration `20260811000000`) — replaces the URL-paste UX. `POST /api/v1/admin/settings/store/logo` (multipart, `settings:write`): PNG/JPG only via magic-byte sniff (declared mime never trusted), 2MB cap; original bytes stored as-is (original ratio + quality — the admin UI downscales oversized images client-side, so the server never re-encodes). `DELETE` clears. Public `GET /api/v1/store/logo` serves the stored bytes for the admin preview — registered unconditionally (independent of the media storage provider, works on R2 clients). Invoice AND credit-note rendering prefer the stored bytes (`SellerProfile.logoBytes` — read straight from the row the seller-profile query already makes, zero HTTP fetch, no STOREFRONT_URL/hairpin dependency); legacy `logoUrl` remains the fallback. `GET/PATCH /admin/settings/store` responses gain `hasUploadedLogo`.

**Propagation:**
- Severity: NORMAL - Layers: backend (`settings` module service/routes/schemas/types, `generate-invoice.ts` [`sniffLogoImageFormat`/`resolveInvoiceLogo`/`STORE_LOGO_MAX_BYTES`], `order-processing.worker.ts`, `admin-endpoint-policy-registry.ts`, prisma schema + migration, tests)
- Migration: YES - two nullable columns, no backfill - Flag: none - Design impact: none - Breaking: NO (`hasUploadedLogo` is additive; logoUrl mode unchanged)
- Frontend pairing: frontend-core 0.1.63 replaces the URL field with Upload / Use-storefront-logo / Remove controls
- Rollback: revert files + drop the two columns

## [0.1.88] - 2026-08-09

### Added
- **Store logo on invoices and credit notes, anchored at the far LEFT of the header** (brand row: logo beside the identity text, 54pt, contain-fit). Logo comes from `StoreSettings.logoUrl`; `fetchInvoiceLogo` now also accepts a SITE-RELATIVE path (`/images/logo.png`) resolved against `STOREFRONT_URL`, so merchants can point at an asset already served by their storefront — protocol-relative URLs (`//host/…`) are rejected, PNG/JPG magic-byte sniff and 2MB cap unchanged, any fetch failure still renders text-only. Credit notes now carry the same brand block (`CreditNotePdfPayload.storeDisplayName`/`logo`, passed by the order-processing worker, fetched outside the DB transaction). `PATCH /admin/settings/store` `logoUrl` now accepts `null` to clear (was string-only — the logo could never be removed).
- **Suggested GST rate per HSN code — vendored CBIC GST 2.0 rate rules** (`gst-rate-dataset.ts` + `suggestGstRateForHsn`, hand-curated from Notification 9/2025-CT(Rate) effective 22 Sept 2025; no official machine-readable feed exists, so the dataset ships in core like the WCO HSN dataset and updates via core releases). Longest-prefix lookup, 0/5/18/40 slabs (+3% precious metals); qualifier-dependent rates carry a `note` ("5% pre-packaged & labelled; 0% loose", apparel price bands). New route `GET /api/v1/admin/products/gst-rate-suggestion?hsn=` (`products:read`); `GET …/hsn-suggestions` items now also carry `gstRatePercent`/`gstRateNote` (nullable) so the editor fills HSN + GST rate in one click. Suggestion-only — never auto-applied server-side.
- **HSN suggestions v2**: plural/singular-insensitive matching ("Laddus" → laddu), single-token alias-key prefix matching (half-typed "cardam" already suggests cardamom), and a ~3× larger Indian/regional-terms alias map (dairy, sweets, snacks, spices, staples, personal care, household — incl. Telugu/Hindi trade terms like avakaya, bellam, atukulu, karpura).

### Fixed
- **Default GST rate fallback was the dead 12% slab** — GST 2.0 abolished 12%/28% on 22 Sept 2025. Products without an explicit rate now fall back to **5%** (the modal slab for packaged food/FMCG) in `readGstRatePercentFromProductAttributes`; BR-GST-03 amended. Products with an explicitly stored rate are unaffected.

**Propagation:**
- Severity: NORMAL - Layers: backend (`generate-invoice.ts`, `invoice-pdf.ts`, `order-processing.worker.ts`, settings schema/types, `products` module: new gst-rate-dataset/suggest + route + schema, `admin-endpoint-policy-registry.ts`, `product-tax-fields.ts`, `BRD.md`, `ROUTE_SURFACE_COMPLETE_REFERENCE.md`, tests)
- Migration: NO - Flag: none (logo renders only when set; rate suggestions are read-only) - Design impact: none - Breaking: NO (additive response fields; fallback-rate change only affects products that never set a rate — 12% was not a legal rate anymore)
- Frontend pairing: frontend-core 0.1.62 adds the Admin → Settings → Store "Invoice Logo URL" field and the product editor GST-rate autofill + inclusive-price breakup
- Rollback: revert the files

## [0.1.87] - 2026-08-09

### Fixed
- **An Invoice row whose stored PDF vanished from storage 404ed ("Invoice file not found") forever** — on-demand generation only triggers when NO row exists, so a lost file (container filesystem replaced before the 0.1.83 shared volume existed, host migration, manual delete) permanently bricked that order's download for both customer and admin. Downloads now SELF-HEAL: on a missing-file 404 the endpoint re-renders the PDF under the row's already-issued invoice number (`regenerateInvoicePdfForOrder` — the row is the legal record; the file is just a rendering of it), updates `pdfUrl`, and streams the fresh copy. Re-render uses current order data + store settings, so totals cannot drift (immutable order fields) while presentation follows the current GST-billing mode — a wrong-era PDF heals to the corrected layout on next download. Audience rules unchanged: admins see actionable 4xx config errors, customers get a plain 404, unexpected failures rethrow so ≥500 alerting fires. The render step is now shared (`renderInvoicePdfContent`) between first-time generation and self-heal.

**Propagation:**
- Severity: NORMAL - Layers: backend (`src/modules/invoices/generate-invoice.ts`, `src/modules/orders/orders.service.ts`, tests)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Pairs with 0.1.86 (stable derived numbers make re-rendering under the same serial exact) and 0.1.85 (healed PDFs pick up the corrected inclusive-GST math)
- Rollback: revert the two files (returns to permanent 404 on lost files)

## [0.1.86] - 2026-08-09

### Changed
- **Invoice numbers are now DERIVED from the order number instead of drawn from a global sequence** (`deriveInvoiceNumber`: order `ORD-AB2C-9XYZ` → invoice `INV-AB2C-9XYZ`). The sequence consumed a fresh serial on every (re)generation — deleting a bad Invoice row to re-render it burned a number and left a gap — and the counter leaked business volume (the same reason order numbers went random). Derived numbering is idempotent (regeneration always reissues the same number), globally unique via the order-number unique constraint, and within CGST Rule 46(b)'s 16-char serial format; credit notes (`CN-<invoice>`) land at exactly 16 chars. Collision fallback: a legacy sequence-era `INV-YYYY-#####` clashing with a derived number for a legacy sequential order ref falls to the `INVA-` series; a double collision throws an actionable 422. Migration `20260810000000` drops `invoice_number_seq`; already-issued invoices keep their stored numbers (Invoice rows are immutable). BR-GST-05 amended in `BRD.md`; `ECOM_MASTER.md` + `order-number.ts` notes updated.

**Propagation:**
- Severity: NORMAL - Layers: backend (`src/modules/invoices/generate-invoice.ts` + test, `src/modules/orders/order-number.ts` comment, new prisma migration, `BRD.md`, `ECOM_MASTER.md`)
- Migration: YES - `prisma migrate deploy` drops the now-unused `invoice_number_seq` (safe: nothing reads it after this version) - Flag: none - Design impact: none - Breaking: NO (existing invoice numbers unchanged; only newly issued numbers use the derived format)
- Rollback: revert `generate-invoice.ts` + re-create the sequence (`CREATE SEQUENCE IF NOT EXISTS invoice_number_seq START 1`)

## [0.1.85] - 2026-08-09

### Fixed
- **Invoice GST math was incoherent: CGST/SGST printed as if additive while the grand total never included them.** Catalog prices are GST-INCLUSIVE (checkout never adds tax), so the invoice now CARVES the GST out of the inclusive amounts — `computeInclusiveGstSplit` (unit-tested: taxable = amount×100/(100+rate), tax = amount−taxable, CGST/SGST split with SGST taking the rounding remainder, IGST inter-state) — and the totals box shows "Includes CGST/SGST (or IGST)" under a grand total that always equals what the customer paid.

### Added
- **Merchant "GST billing" toggle** (`StoreSettings.gstBillingEnabled`, migration `20260809010000`): when ON the invoice is a "TAX INVOICE" with the per-line GST columns and includes-GST breakdown; when OFF it renders as a plain "INVOICE" with no tax columns. Null = auto: on when a GSTIN is configured. Exposed on the COD-settings endpoint (`GET/PATCH /admin/settings/cod`, new required response field `gstBillingEnabled`).

**Propagation:**
- Severity: NORMAL - Layers: backend (`generate-invoice.ts`, `invoice-pdf.ts`, settings service/schemas, prisma migration + schema)
- Migration: YES - `gstBillingEnabled` column (nullable, no backfill needed) - Flag: none (runtime StoreSettings toggle) - Design impact: none - Breaking: NO (response gains a field; body accepts an optional new key)
- Frontend pairing: frontend-core 0.1.61 adds the admin toggle UI
- Rollback: revert files + drop the column

## [0.1.84] - 2026-08-09

### Fixed
- **Invoice generation failures can no longer hide behind a masked 500.** Two remaining failure modes are classified as actionable 422 config errors surfaced on the admin download button: (1) an unwritable invoice storage root (`EACCES`/`EPERM`/`EROFS`/`ENOENT` in the local storage adapter — classic cause: `INVOICE_STORAGE_ROOT` set via Ops Config to a host path that does not exist inside the containers, which overrides the 0.1.83 shared volume), and (2) a database role that cannot create `invoice_number_seq` (PostgreSQL 15+ revoked public schema CREATE). The sequence is now owned by a proper migration (`20260809000000_invoice_number_seq`, idempotent) so generation never needs schema privileges; the runtime CREATE remains as a back-compat fallback.

**Propagation:**
- Severity: NORMAL - Layers: backend (`src/modules/invoices/adapters/local-invoice-storage.adapter.ts` + new test, `src/modules/invoices/generate-invoice.ts`, new prisma migration)
- Migration: YES - `prisma migrate deploy` picks up `invoice_number_seq` (idempotent, safe where the runtime fallback already created it) - Flag: none - Design impact: none - Breaking: NO
- Pairs with 0.1.82 (audience-aware errors: admins see these 422 messages verbatim, customers still get a plain 404)
- Rollback: revert the two files + migration (returns to masked 500s)

## [0.1.83] - 2026-08-08

### Fixed
- **Invoice PDFs had no durable, shared storage under Docker — generation failed or files vanished.** Neither the backend nor the workers container mounted any volume: with `INVOICE_STORAGE_ROOT` pointed at a host path (as the VPS guide instructed) the path did not exist inside the containers and the non-root user got EACCES — a 500 on the on-demand download and silent dead-letters for every async generation job; unset, PDFs landed on each container's ephemeral private filesystem (lost on redeploy, unreadable across containers). Compose now mounts a shared named volume `${CLIENT_ID}-invoice-storage` at `/app/storage/invoices` in BOTH services, and the Dockerfile pre-creates the mountpoint before the chown so the volume initializes app-owned. `INVOICE_STORAGE_ROOT` should be UNSET under Docker (docs + .env.example + go-live checklist updated).

**Propagation:**
- Severity: HIGH - Layers: infra (`docker-compose.yml`, `Dockerfile`) + docs
- Migration: YES (operational) - after the sync deploys, `docker compose up -d` recreates both containers with the volume. **If the client's Ops Config sets `INVOICE_STORAGE_ROOT`, clear it** (Ops UI → Config, OTP flow) and restart - Flag: none - Design impact: none - Breaking: NO
- Pairs with backend-core 0.1.82 (which made storage failures surface as alertable 500s instead of masked config errors)
- Rollback: remove the volume mounts (returns to broken-but-quiet behaviour; not recommended)

## [0.1.82] - 2026-08-08

### Fixed
- **Invoice download 500 when GSTIN/FSSAI are not configured.** GSTIN and FSSAI are now OPTIONAL for invoice generation: the STORE_REQUIRES_FSSAI hard-block is removed (the env var is inert) and GSTIN is no longer production-mandatory — the PDF omits the registration segments when empty instead of printing placeholders (`formatRegistrationLine` in `invoice-pdf.ts`, now unit-tested). Only the seller identity (store/seller name, address, state) remains production-mandatory, and that failure is now a `VALIDATION_ERROR` (422) with actionable copy instead of a masked 500. `resolveOrGenerateInvoice` is audience-aware: admins receive the actionable message; customers never see config state (4xx config failures and the disabled-flag gate both surface as the plain 404 the endpoint returned historically) while UNEXPECTED failures (storage/renderer/DB) still rethrow so the >=500 error-handler path keeps firing technical-failure alerts.

**Propagation:**
- Severity: HIGH - Layers: backend (`src/modules/invoices/{generate-invoice,invoice-pdf}.ts` + new `invoice-pdf.test.ts`, `src/modules/orders/orders.service.ts`)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Fixes the production "Something went wrong" 500 on the Download-invoice button for merchants without a GSTIN/FSSAI. Frontend pairing: frontend-core 0.1.60 surfaces the 422 message on all admin download/print surfaces
- Rollback: revert the three files

## [0.1.81] - 2026-08-08

### Changed
- **Docs: invoice CTA contract aligned with on-demand generation (0.1.80).** (Entry backfilled — the 0.1.81 release shipped with the version bump but this changelog entry was lost to a CRLF-unaware edit.) Supersedes the "Invoice CTA must use `invoice.hasPdf` only" rule in `CLAUDE.md`, `frontend-agent-rules.md` + all synced rules copies, the NextJS integration guide, go-live checklist, dev-log template, `ECOM_MASTER`, `API_ENDPOINT_INDEX`, `ROUTE_SURFACE_COMPLETE_REFERENCE`; dated `DECISIONS.md` entry.

**Propagation:**
- Severity: LOW - Layers: docs/rules only (no runtime code)
- Migration: NO - Flag: none - Design impact: none - Breaking: NO
- Rollback: revert the docs

## [0.1.80] - 2026-08-08

### Added
- **On-demand invoice PDF generation.** `generateInvoiceForOrder` and its helpers are extracted out of the order-processing worker into a shared `src/modules/invoices/generate-invoice.ts`, and both download endpoints (`GET /orders/:id/invoice.pdf`, `GET /admin/orders/:id/invoice.pdf`) now resolve-or-generate: if the async pre-generation job has not produced a PDF yet - or dead-lettered - the endpoint generates it synchronously and streams it. Async pre-generation at order confirmation remains the primary path; this closes the window where an invoice-eligible order had no downloadable PDF. Generation is unique-race safe (concurrent requests for the same order produce one invoice), and eligibility uses a single shared status list (CONFIRMED, PROCESSING, SHIPPED, OUT_FOR_DELIVERY, DELIVERED).

**Propagation:**
- Severity: NORMAL - Layers: backend (`src/modules/invoices/generate-invoice.ts`, `src/modules/orders/orders.service.ts`, `queues/workers/order-processing.worker.ts`)
- Migration: NO - Flag: none (respects existing `FEATURE_GST_INVOICING_ENABLED`) - Design impact: none - Breaking: NO
- Frontend pairing: requires `frontend-core` 0.1.58 for the CTA change (see frontend CHANGELOG); backend is independently safe to take first
- Rollback: revert the three files; the async worker path is unchanged and keeps working


### Added
- **`docs/CREDENTIAL_ROTATION_RUNBOOK.md`** — recovery procedure for revoked/expired GitHub credentials, upstreamed from a real client outage (2026-08-08) in which **four independent credentials** were involved and **two failed silently**. Covers: symptom→credential table (VPS git auth, `TEMPLATE_READ_PAT`, `CORE_SYNC_PAT`, `CROSS_REPO_PAT`); PAT creation with the exact permissions each role needs; which repo each secret lives in; the SSH key model (account key vs per-repo deploy key, and why one deploy key cannot serve two repos); the HTTPS+PAT emergency fallback; and post-rotation verification for all four. Also records two traps hit during that recovery — `npm ci --prefer-offline` failing against a stale VPS registry cache, and the need to verify a regenerated lockfile against the **committed blob** rather than the working copy.

  Two findings worth surfacing because they cost hours: rewriting `~/.git-credentials` does **not** take effect on at least one VPS despite `credential.helper store` being configured globally (embed the credential in the remote URL instead), and `CORE_SYNC_PAT`/`CROSS_REPO_PAT` failures are invisible — a core PR can merge unvalidated, or a tagged core release can reach zero clients, with nothing going red.

  Pointers wired from `docs/GITHUB_CD_SELF_HOSTED_RUNNER_GUIDE.md` (troubleshooting table, 3 new rows), `docs/CLIENT_VPS_SETUP_GUIDE.md` (§19 failure patterns + §21 doc map), and `README.md` — the last of which previously recommended the `~/.git-credentials` path that does not work.

**Propagation:**
- Severity: NORMAL · Layers: docs only (`backend/docs/**`, `backend/README.md`) — **no code, no runtime behaviour**
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- **Not core-synced:** `backend/docs/**` is not in `core-manifest.json` `backendCore.include`, so this does **not** reach existing client repos via core-sync. New clients inherit it on clone. To give an existing client the runbook, copy it into `docs/clients/<client-id>/CREDENTIAL_ROTATION_RUNBOOK.md` and fill in that client's VPS values (sbgs + raghava-organics already have their copies).
- No version bump or tag: a docs-only change should not signal a core code release to clients.
- Rollback: delete the file and revert the pointer edits

## [0.1.79] — 2026-07-29

### Changed
- **Category listing hides empty categories** (`ProductsService.listCategories`): the storefront category query now returns only categories that contain at least one active product — either directly assigned, or (for parent categories) through a child category that itself has active products. Previously every active category was returned regardless of whether it had anything to show, producing empty category tiles/pages on the storefront. The existing search filter is preserved (now nested under an `AND` alongside the active-products constraint).

**Propagation:**
- Severity: NORMAL · Layers: backend (`src/modules/products/products.service.ts`)
- Migration: NO · Flag: none · Design impact: none (fewer empty categories surface) · Breaking: NO
- Rollback: revert the file

## [0.1.78] — 2026-07-24

### Changed
- **Local delivery is now all-or-nothing per cart — the two-order split is removed.** A checkout pincode on the whitelist means the merchant delivers the WHOLE cart at the local fee (flagged and unflagged items together, one order, no courier). A pincode NOT on the whitelist gives an ordinary courier order — unless the cart holds a `isLocalDeliveryOnly` product, which cannot be couriered, so checkout is blocked (`LOCAL_DELIVERY_ONLY_UNAVAILABLE`, `error.details.products` names what to remove). This replaces the mixed-cart split shipped in 0.1.75/0.1.77: under the new rule no cart shape can produce two orders, so the split machinery is deleted rather than left unreachable.

  | pincode whitelisted? | cart has a flagged product? | result |
  |---|---|---|
  | yes | (either) | whole cart → one LOCAL order |
  | no | no | ordinary courier order |
  | no | yes | BLOCKED — remove the flagged items |

### Removed
- Classifier `SPLIT` mode, `apportionPaise`, `computeSplitLegTotals`; `getSplitDeliveryRates` and the courier-leg quote cache scope in `cart.service`; multi-order creation in `createOrder`/`confirmPrepaid` (back to one order + one payment); the delivery-rates `split` field and the order `orderGroupId`/`groupOrders` response fields.
- **`Order.orderGroupId` column + index** — migration `20260724090000_drop_order_group_id`. Safe: no split order ever existed in production (no product was flagged during the brief split window), so every row was NULL.

### Note
- Weight/dimension engines need no per-leg logic: a `LOCAL` order skips cartonization (the merchant delivers it) and a courier order rates the whole cart as it always has — no item is ever hand-delivered while its neighbours are couriered. A stale multi-group prepaid session left over from the split window is rejected with a restart prompt rather than mis-created.

**Propagation:**
- Severity: MEDIUM (behaviour simplification correcting 0.1.75/0.1.77; no data loss) · Layers: backend (`common/shipping/local-delivery-split.ts` + tests, `modules/cart/{cart.service,cart.schemas}.ts`, `modules/orders/{orders.service,orders.schemas}.ts` + tests, `prisma/schema.prisma`) — pairs with frontend-core 0.1.57
- Migration: **YES** — `20260724090000_drop_order_group_id` (drops one nullable column + its index; every row was NULL). Additive-safe, no backfill.
- Flag: none · Design impact: none (engine only) · Breaking: NO
- Rollback: revert the files; re-add the column if needed (it was unused).
- Operator: none.

## [0.1.77] — 2026-07-23

### Fixed
- **A whitelisted local-delivery pincode delivers the WHOLE cart locally again.** 0.1.75 treated an unflagged product as courier-only, so a store with zero `isLocalDeliveryOnly` products never reached the local channel at all — a whitelisted pincode still quoted Delhivery/Shiprocket (reported live: pincode on the whitelist at a ₹30 fee was charged ₹85.72 by Shiprocket). That inverted the long-standing behaviour where the whitelist alone decided. An unflagged product now means "either channel is fine", not "courier only", so the whitelist pulls it local; the product flag only ever ADDS a restriction (never couriered) and never removes the whitelist's reach. Full table:

  | cart contents | pincode whitelisted | result |
  |---|---|---|
  | no flagged products | yes | `ALL_LOCAL` — **was `ALL_COURIER`, the bug** |
  | no flagged products | no | `ALL_COURIER` |
  | some flagged, some not | yes | `SPLIT` — two sibling orders |
  | some flagged, some not | no | `BLOCKED` — remove the flagged items |
  | all flagged | yes | `ALL_LOCAL` |
  | all flagged | no | `BLOCKED` |

  A store that has flagged nothing behaves exactly as it did before product-level flags existed, with no per-product configuration required.

### Verified (no change needed)
- **Weight / dimensions / packaging across a split are correct by construction.** The courier leg is rated on the courier items ONLY (new test asserts the rating call receives just those items), and because a split writes partitioned `OrderItem` rows, everything downstream that reads `order.items` — cartonization, packaging tare, AWB box dimensions, and the declared item list in `queues/workers/shipping.worker.ts` — excludes the hand-delivered goods automatically. The shipping worker additionally hard-drops any `create-shipment` job for a `LOCAL` order. Free-shipping coupons zero both legs. Admin new-order alerts select `AdminLocalOrder` vs `AdminNewOrder` per order, so a split emails the address-carrying template for the local leg only.

**Propagation:**
- Severity: HIGH (customers on whitelisted pincodes were quoted and charged courier rates instead of the merchant's local fee) · Layers: backend (`common/shipping/local-delivery-split.ts` + tests, `common/shipping/local-delivery.ts` doc, `modules/cart/cart.service.local-delivery.test.ts`, `modules/orders/orders.service.local-delivery-split.test.ts`, `docs/ROUTE_SURFACE_COMPLETE_REFERENCE.md`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO (restores pre-0.1.75 behaviour for unflagged carts)
- Rollback: revert the files
- **Operator: none — and the manual product-flagging that 0.1.75's operator note demanded is no longer required.** Stores with `localDeliveryEnabled = true` go back to delivering whitelisted pincodes themselves automatically. Flag a product only when it must NEVER be couriered.

## [0.1.76] — 2026-07-22

### Fixed
- **VPS deploy job no longer goes RED on every release that carries a migration.** `vps-deploy.sh` polled `/api/v1/health` 30 times at 2s intervals — a 60-second window. Backend boot does considerably more than start a server: it decrypts and applies the Ops DB config overlay, warms the Prisma engine, and on a migration release also waits behind migrate-on-boot. On a shared VPS that regularly exceeds 60s, so the script exited 1 and the deploy job failed **while the container became healthy moments later** — observed three times during the 0.1.75 rollout, on both clients, with production verified healthy and serving the new build each time. The real damage is not the red X: it is that a routinely-failing deploy trains operators to ignore deploy failures, and `Deploy to VPS` is `workflow_run`-gated elsewhere. Raised to 90 attempts (3 minutes). A genuinely broken deploy still fails, just two minutes later.

**Propagation:**
- Severity: MEDIUM (no production impact — deploys were succeeding; the signal was wrong, which is its own hazard) · Layers: backend (`scripts/vps-deploy.sh`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the file
- Operator: none. Takes effect on the next deploy, which runs the updated script it just pulled.

## [0.1.75] — 2026-07-22

### Added
- **Product-level local delivery with cart splitting.** New `Product.isLocalDeliveryOnly` flag: a flagged product is fulfilled by the merchant directly and is NEVER handed to Delhivery/Shiprocket, so it can only reach pincodes on the local-delivery whitelist. A cart is now classified into one of four shapes at checkout (`common/shipping/local-delivery-split.ts`, pure + unit-tested): `ALL_COURIER` (one courier order), `ALL_LOCAL` (one LOCAL order), `SPLIT` (TWO sibling orders — the local items and the courier items), `BLOCKED` (checkout refused; `error.details.products` names exactly what the customer must remove). Split siblings are linked by the new `Order.orderGroupId` and funded by ONE Razorpay payment: each sibling holds its own `Payment` row with its apportioned share, all sharing the same `providerOrderId` (refunds stay per-order; Razorpay accepts multiple partial refunds on one payment). The coupon is finalized once for the whole checkout, so a split never consumes two uses. Discount is apportioned pro-rata by subtotal using largest-remainder, so the combined total is paise-identical to the unsplit total; free-shipping-above, coupon minimums and store minimum-order are all evaluated on the WHOLE cart so a customer never loses a benefit because their cart divided. The courier leg is rated on the courier items ONLY and cached under a distinct quote scope, so a split can never be charged a whole-cart rate that included the locally-delivered items' weight.

### Fixed
- **Blocked-item details were silently stripped from API responses.** `errorDetailsSchema` is `additionalProperties: false`, so the `pincode`/`products` fields the error handler spreads were dropped at serialization — the storefront's blocking modal would have rendered an empty list. Both fields are now declared, with a route-level regression test (verified failing before the fix) and a schema-contract test pinning every field this feature depends on.
- **Legacy prepaid flow could strand an unpaid order.** `POST /orders` + `POST /payments/initiate` funds a single `orderId`, so a split cart there created two `PENDING_PAYMENT` orders and only ever paid for one. That path now rejects prepaid splits and directs to prepare-checkout (which funds both at once). COD is unaffected — each COD order carries its own payment.
- **`estimatedDays` is floored at 1** (the response-schema minimum) so a 0-day provider quote cannot turn a valid split into a 500.

**BEHAVIOUR CHANGE:** an unflagged product now ALWAYS ships by courier, even to a whitelisted pincode. Previously a whitelisted pincode routed the entire order LOCAL. The whitelist now gates only what local-delivery-only products can reach.

**Propagation:**
- Severity: MEDIUM (new capability; contains one deliberate behaviour change to existing local delivery) · Layers: backend (`common/shipping/local-delivery-split.ts` + tests, `common/errors/{error-codes,error-response.schema}.ts` + test, `modules/cart/{cart.service,cart.schemas}.ts`, `modules/orders/{orders.service,orders.schemas}.ts` + tests, `modules/products/{products.service,products.schemas,products.types}.ts`, `prisma/schema.prisma`) — pairs with frontend-core 0.1.56
- Migration: **YES** — `20260722090000_add_local_delivery_product_flag` adds `Product.isLocalDeliveryOnly` (default false) + `Order.orderGroupId` + its index. Additive and backfill-free; every existing product keeps its current courier behaviour.
- Flag: none (inert by default — `isLocalDeliveryOnly` defaults false on every product, so with no merchant action behaviour is unchanged EXCEPT the whitelist change below) · Design impact: none (engine only) · Breaking: NO
- Rollback: revert the files; the migration is additive and safe to leave applied.
- **Operator (REQUIRED before deploying to a store with `localDeliveryEnabled = true`):** verify with `SELECT "localDeliveryEnabled" FROM "StoreSettings";`. If true, flag the products that must stay local (Admin → Products → Local delivery only) BEFORE deploy — otherwise orders to whitelisted pincodes will start going to a courier. Stores with local delivery disabled need no action.

## [0.1.74] — 2026-07-19

### Fixed
- **Partial-refund cap now validates against the REMAINING refundable balance, not the full captured amount** (`modules/orders/orders.service.ts`, all 3 admin refund/cancel validation sites). Previously a `PARTIALLY_REFUNDED` payment could accept a `refundAmountPaise` up to the full `payment.amount` on each call, so cumulative partial refunds could in principle exceed 100% at the request layer. The refunds worker already atomically clamps to `amount − refunded − pending` (and Razorpay rejects over-refunds), so no over-refund was actually reachable — this is the earlier, clearer rejection (defense-in-depth), surfaced by a security audit.

**Propagation:**
- Severity: LOW (defense-in-depth; no reachable over-refund — worker + provider already cap) · Layers: backend (`modules/orders/orders.service.ts`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the file


## [0.1.73] — 2026-07-19

### Fixed
- **Shiprocket dashboard cancellations are now detected and fully propagated.** Shiprocket has NO trackable status for a cancelled AWB — its track endpoint fails with HTTP 500 "Ohh! This AWB has been cancelled." Our adapter threw on that error, the 3-min poll's per-shipment catch swallowed it, and the admin Sync button surfaced it as a raw INTERNAL_ERROR — so a cancellation made in the Shiprocket dashboard NEVER reached the site (the reported ORD-QA62-TCCU symptom). `trackShipment` now translates any /cancel/i track error into a `CANCELLED` tracking result, which flows through the existing poll/sync/webhook pipeline (order flip + customer notification + prepaid refund + inventory restore). `cancelShipment` is now idempotent too: cancelling an already-cancelled order returns success instead of dead-lettering compensating cancels.
- **Manual "Sync" now runs the same side-effects as the webhook/poll paths.** `adminSyncShipmentStatus` flipped the order status but skipped ALL side-effects. It now: runs cancellation side-effects (inventory restore + coupon release + captured-prepaid refund enqueue) when sync detects a courier cancel; captures COD payment on sync-detected delivery; and enqueues the delivered/cancelled customer notification. Outbox jobIds match the shipping worker's exactly, so whichever path runs first wins and the other dedups — no double notification/refund.
- **Mid-session "randomly logged out" on desktop (refresh-token race).** Refresh tokens are single-use + rotated, and all tabs/requests share one httpOnly cookie. When the access token expired, an admin page burst several parallel 401'd GETs → each called /auth/refresh with the SAME cookie → the first consumed+rotated it and every other call got "already consumed" → hard logout. Backend now has a **60s reuse grace** (industry-standard rotation reuse-interval, e.g. Auth0): a token consumed <60s ago — same device binding, bcrypt hash verified — can still mint tokens without re-consuming; replay beyond the window still 401s, so stolen-cookie protection is intact. A lost CAS race re-checks and falls into the grace path instead of failing.

**Propagation:**
- Severity: HIGH (courier cancellations invisible to the site; customers un-refunded; admins randomly logged out) · Layers: backend (`modules/shipping/adapters/shiprocket.adapter.ts` + test, `modules/orders/orders.service.ts`, `modules/auth/auth.service.ts` + mfa-refresh tests) — pairs with frontend-core 0.1.50 (single-flight refresh)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the files
- Operator: nothing required. Already-cancelled-at-courier orders self-heal on the next poll tick (≤3 min) or the admin Sync button.


## [0.1.72] — 2026-07-11

### Fixed
- **Shipment status changes now fire notifications AND run cancellation side-effects from EVERY path — webhook or background poll.** Two production incidents root-caused:
  1. **Missing "Delivered" notification.** The `poll-shipment-statuses` job updated order/shipment status silently with **no customer notification**, so whenever the background poll (not a webhook) detected a terminal status, the shopper never got the "delivered" message even though confirm/shipped went out. Fixed by routing both the webhook and poll paths through one shared `emitShipmentStatusNotification`, plus a "repair lane" that emits the missed notification when the order lagged behind an already-DELIVERED shipment.
  2. **Courier-dashboard cancellation didn't refund or notify.** When a courier (e.g. Shiprocket) cancelled a shipment, the order flipped to CANCELLED but the customer refund + inventory restore + coupon release were skipped (only the admin-cancel path ran them). New shared `runShipmentCancellationSideEffects` — wired into both webhook and poll paths — restores inventory, releases coupon usage, and enqueues a customer refund for captured prepaid payments (idempotent outbox jobId; refunds worker's atomic balance reservation prevents any double-refund). COD delivery capture also now fires from the poll/repair lanes.
  - **No-repetition dedup**: notifications only fire when the `Shipment.status` column actually transitions in that transaction, so webhook + poll never double-send (durable DB guard, not a fragile job-retention window).
- **Poll cadence 30 min → 3 min** so a courier-dashboard change (or a webhook that never arrived) propagates to the site, notifies the customer, and triggers refunds almost immediately. The stale 30-min repeatable is removed on boot so schedules don't overlap.
- **"Resend notification" always delivers now.** It already derived the template from the order's CURRENT status, but the status-scoped outbox jobId meant BullMQ deduped it against the earlier automatic send and silently no-op'd. It now appends a per-invocation token so every resend fires (accidental double-clicks still absorbed by the route's idempotency-key preHandler).
- **Admin/customer session no longer drops on network change ("logged out on reload", worst on mobile).** Refresh tokens were bound to `User-Agent | client IP` and any mismatch revoked the WHOLE session; mobile carrier NAT / Wi-Fi↔cellular handoff rotates the egress IP, so a reload hard-logged-out the user. Binding is now **User-Agent only** — IP stays a soft abuse signal, and the httpOnly single-use rotated token (with reuse-triggered revocation) remains the primary stolen-cookie defense.

**Propagation:**
- Severity: HIGH (delivered notifications silently missed; courier cancellations left customers un-refunded and un-notified; mobile users randomly logged out) · Layers: backend (`queues/workers/shipping.worker.ts` + test, `queues/workers/index.ts`, `modules/auth/auth.service.ts` + tests, `modules/orders/orders.service.ts` + retrigger test) — backend-only, no frontend-core bump (pairs with frontend-core 0.1.47)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the files. One-time effect on deploy: existing refresh sessions (hashed with the old UA|IP binding) are invalidated once, so users log in again after the first deploy — expected, not a regression.
- Operator: nothing required. The 3-min poll uses the existing shipping queue + provider credentials.

## [0.1.71] — 2026-07-11

### Fixed
- **Invoices no longer get stuck at "still being generated".** Root cause: `generateInvoiceForOrder` hard-threw when ANY order item lacked an explicit HSN code, so the generate-invoice job retried into dead-letter and the order stayed invoice-less forever (the reported ORD-TDY7-BF28 symptom). Three-part fix:
  1. **HSN is now OPTIONAL per product** — invoice lines render `N/A` when missing (the merchant remains responsible for codes where GST rules require them); courier shipment booking also no longer rejects missing HSN (carrier payloads already fall back to `DEFAULT_SHIPPING_HSN`, generic food preparation 2106).
  2. **FSSAI is now OPTIONAL** — the invoice/credit-note PDF omits the FSSAI segment instead of printing `FSSAI_NOT_CONFIGURED`; `STORE_REQUIRES_FSSAI` env still hard-enforces for clients that need it.
  3. **Self-heal re-enqueue**: `adminGetOrder` re-enqueues invoice generation for eligible orders with no invoice (Redis NX-throttled 5 min, no fixed BullMQ jobId so failed-job dedup can't swallow it). Combined with the admin panel's 5s poll, previously-stuck orders regenerate the moment the admin opens them.
  - Shipping worker's seller-GSTIN booking gate now uses the live `resolveGstInvoicingEnabled` (merchant toggle) instead of the boot-time env flag.

### Added
- **HSN autofill suggestions** — `GET /admin/products/hsn-suggestions?q=` (`products:read`, registry now 138 mappings): in-memory keyword search over a vendored WCO Harmonized System dataset (6,842 heading/subheading entries, openly licensed ODC-PDDL, github.com/datasets/harmonized-system) with an Indian-trade-terms alias layer (ghee→0405, jaggery→1701, kaaram/chilli→0904, namkeen/mithai→2106, …) and pack-size/generic-word stripping, so real product names ("Dried Whole Red Chilli 250gms") resolve to the right codes. No external API — works offline for every client. Tests: `hsn-suggest.test.ts`.

**Propagation:**
- Severity: HIGH (invoice generation broken for any order containing an HSN-less product) · Layers: backend (`queues/workers/{order-processing,shipping}.worker.ts`, `modules/orders/orders.service.ts`, `modules/invoices/invoice-pdf.ts`, `modules/products/{hsn-dataset,hsn-suggest}.ts` + routes/schemas, `common/auth/admin-endpoint-policy-registry.ts`) — pairs with frontend-core 0.1.47
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the files
- Note: stuck orders self-heal on the next admin order-detail view (self-heal enqueue + idempotent worker).

## [0.1.70] — 2026-07-11

### Added
- **GST invoicing is now a merchant Admin toggle** (no longer .env-only / restart-only). New nullable `StoreSettings.gstInvoicingEnabled` (migration `20260711090000_add_gst_invoicing_toggle`). New resolver `resolveGstInvoicingEnabled(prisma)` = **stored value wins once set, else inherit `FEATURE_GST_INVOICING_ENABLED` env default** — so a merchant can turn invoicing ON from the UI even when the env flag is off (or off when it's on), effective immediately with no backend restart. Wired into every gate: invoice generation + credit-note generation + side-effect enqueue (order-processing worker), customer/admin invoice-PDF download (`getMyInvoicePdf`/`adminGetInvoicePdf`), `GET /store/config.gstInvoicingEnabled`, and the admin `GET/PATCH /admin/settings/cod` (now carries `gstInvoicingEnabled`, returning the effective value). `serializeOrder`'s invoice CTA now gates on the invoice RECORD existing (created only when invoicing was enabled) rather than the env flag, so existing invoices stay downloadable even if invoicing is later turned off. Tests: `common/invoicing/gst-invoicing-flag.test.ts`.

**Propagation:**
- Severity: NORMAL · Layers: backend (`prisma`, `common/invoicing/gst-invoicing-flag.ts`, `queues/workers/order-processing.worker.ts`, `modules/orders/orders.service.ts`, `modules/settings/settings.{service,schemas}.ts`) — pairs with frontend-core 0.1.46
- Migration: YES (`20260711090000_add_gst_invoicing_toggle`, additive nullable column) · Flag: `StoreSettings.gstInvoicingEnabled` (null = inherit env `FEATURE_GST_INVOICING_ENABLED`) · Design impact: none · Breaking: NO
- Rollback: revert the files + drop the column; behaviour reverts to the env flag
- Operator: nothing required — existing deployments keep their current env-flag behaviour until a merchant flips the new toggle. Merchants enable it in Admin → Settings → Store.

## [0.1.69] — 2026-07-10

### Fixed
- **Analytics "Inventory alerts" now reflects CURRENT stock, not the historical alert log.** `getInventoryAlerts()` read `lowStockAlertEvent` (a log of past alerts, showing the quantity captured *at alert time*), so a variant restocked back to 100 still showed as a qty-0 alert forever — directly contradicting the live Inventory list. It now computes from live `Inventory` (on-hand minus active cart reservations) and filters `available <= lowStockThreshold`, exactly like `inventory.listLowStock()`, so alerts appear/clear in lockstep with real stock. Reported `quantity` is now AVAILABLE stock (matches the storefront out-of-stock gate). This also resolves the "inventory quantity looks wrong" confusion — the DB decrement (atomic guarded `updateMany`) and admin adjust were already correct; only this panel was stale.

### Added
- **`LocalOrderOutForDelivery` notification template** (email + SMS + WhatsApp `local_out_for_delivery`) — the courier-free variant of OutForDelivery for merchant-fulfilled local orders (no "courier"/"track your shipment" wording). `adminUpdateOrderStatus` routes a LOCAL order's SHIPPED **and** OUT_FOR_DELIVERY changes to it; `adminRetriggerNotification` swaps OrderShipped/OutForDelivery → LocalOrderOutForDelivery for LOCAL orders. Registered in `AdminRetriggerNotificationInput` + retrigger schema enum.
- **Neat multi-line WhatsApp bodies** for `admin_new_order`, `admin_local_order`, `local_out_for_delivery` (emoji + bold + line breaks, matching the merchant's requested format) — documented in `docs/WHATSAPP_TEMPLATE_REGISTRY.md`. Parameter count/order unchanged, so **no code change** — the operator just re-edits the body in WhatsApp Manager and re-submits.

**Propagation:**
- Severity: NORMAL · Layers: backend (`modules/analytics/analytics.service.ts` + test, `modules/orders/orders.service.ts` + `orders.types.ts` + `orders.schemas.ts`, `modules/notifications/sms-template-registry.ts` + `whatsapp-template-registry.ts`, `modules/notifications/templates/**` [per-client — hand-carry], `docs/WHATSAPP_TEMPLATE_REGISTRY.md`) — pairs with frontend-core 0.1.45
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the files
- Operator: to use WhatsApp for the new local out-for-delivery message, create + approve `local_out_for_delivery` in WhatsApp Manager (body in the registry doc). Email/SMS work immediately. The neat `admin_new_order`/`admin_local_order` bodies are optional re-edits of already-approved/new templates.
- Note: `notifications/templates/**` is per-client (excluded from sync) — the `LocalOrderOutForDeliveryEmail` component must be hand-carried to each client (verbatim for raghava; re-apply env-branding for sbgs).

## [0.1.68] — 2026-07-10

### Added
- **Merchant-fulfilled Local Delivery (opt-in per client, data-driven — no flag needed).** When the checkout pincode is on the merchant's whitelist, **Delhivery/Shiprocket are never invoked** (no serviceability calls, no quotes, no booking, no webhooks) and the merchant delivers the order himself:
  - **Schema** (migration `20260710090000_add_local_delivery`): `ShippingProvider` enum is **recreated** as `('DELHIVERY','SHIPROCKET','LOCAL')` — adds `LOCAL` and drops the never-used `SELF` in one step (Postgres has no `DROP VALUE`; both enum columns `Order.selectedShippingProvider` + `Shipment.provider` are re-typed with `USING` casts; `SELF` was never written by any code path, so the casts are safe on every existing row). `StoreSettings` gains `localDeliveryEnabled` (default off), `localDeliveryPincodes` (JSON `[{pincode, feePaise?}]`), `localDeliveryDefaultFeePaise` (default 2000 = ₹20), `localDeliveryFreeAbovePaise` (nullable), `localDeliveryEstimatedDays` (default 1).
  - **Settings**: new `GET/PATCH /admin/settings/local-delivery` (`settings:read/write`; endpoint-policy registry now 139 mappings). Per-pincode fee; empty fee falls back to the default fee; one global free-above-subtotal threshold. No weight/box/packaging computation is involved — the fee is purely pincode-based (`common/shipping/local-delivery.ts`).
  - **Quote/checkout**: `checkPincodeServiceability` + `getDeliveryRates` short-circuit before any courier resolution (quote persisted with `provider: LOCAL` so shown == charged); `createOrder` + `prepareCheckout` consume the local quote first (works even with zero couriers configured) and store `selectedShippingProvider = LOCAL`; stale cached LOCAL quotes are discarded when the pincode is de-whitelisted mid-checkout.
  - **Fulfilment**: `canShipNow` is always false for LOCAL orders ("Local delivery order — fulfil directly…"); `POST /admin/orders/:id/ship` hard-rejects with 422; no Shipment row is ever created. Order state machine now allows `CONFIRMED/PROCESSING → OUT_FOR_DELIVERY` (local orders skip the courier SHIPPED hop; harmless for courier orders — transitions remain webhook/admin-driven).
  - **Manual-status notifications**: `adminUpdateOrderStatus` on a LOCAL order fires the matching customer notification via `send-primary` (SHIPPED→OrderShipped, OUT_FOR_DELIVERY→OutForDelivery, DELIVERED→OrderDelivered, CANCELLED→OrderCancelled) — manual changes are the only status driver since no webhooks exist. Marking a local COD order DELIVERED **captures the payment** (cash collected at the doorstep) with an audit history row.
  - **Admin alerts**: new `AdminLocalOrder` template (email + SMS + WhatsApp `admin_local_order`, 5 params incl. the delivery address + phone line) replaces `AdminNewOrder` for LOCAL orders in the order-processing worker — the admin IS the courier. Body in `docs/WHATSAPP_TEMPLATE_REGISTRY.md` (needs Meta approval per client).
  - **Serialization**: `isLocalDelivery` on admin order detail/list/board + customer order detail (schemas updated); create-order schemas accept `selectedShippingProvider: LOCAL` (echoed quote — never trusted).
- **Invoice PDF redesigned (modern/clean).** `invoice-pdf.ts` rebuilt: brand header (store display name + optional logo — fetched best-effort outside the DB transaction, PNG/JPG only), right-aligned invoice meta, billed-to/place-of-supply cards, striped items table, right-aligned totals with CGST/SGST vs IGST shown contextually, grand-total emphasis, amount-in-words, fixed footer with GSTIN + computer-generated note. Credit note restyled to match. `SellerProfile` now carries `storeName` + `logoUrl`.

### Tests
- `common/shipping/local-delivery.test.ts` (parser, quote resolution, free-above, coupon, fail-safe settings load) and `modules/cart/cart.service.local-delivery.test.ts` (serviceability + rate short-circuit proving the courier API is NEVER called, quote persistence with `provider: LOCAL`, default-fee fallback, checkout quote parity).

**Propagation:**
- Severity: NORMAL (dormant until the merchant whitelists pincodes — empty whitelist = exact current behaviour) · Layers: backend (`prisma`, `common/shipping/local-delivery.ts`, `common/orders/order-state-machine.ts`, `modules/cart`, `modules/orders`, `modules/settings`, `modules/notifications`, `modules/invoices/invoice-pdf.ts`, `queues/workers/order-processing.worker.ts`, `common/auth/admin-endpoint-policy-registry.ts`) — pairs with frontend-core 0.1.44
- Migration: YES (`20260710090000_add_local_delivery`; enum recreate `DELHIVERY|SHIPROCKET|LOCAL` — drops unused `SELF` — plus additive StoreSettings columns) · Flag: `StoreSettings.localDeliveryEnabled` (DB, default off) · Design impact: none · Breaking: NO (`SELF` had zero rows and zero code references; pre-deploy check: `SELECT COUNT(*) FROM "Shipment" WHERE "provider"::text = 'SELF'` → 0)
- Rollback: revert the module edits; new columns are additive and harmless if unused (enum rollback would need another recreate)
- Operator: to use WhatsApp admin alerts for local orders, create + approve the `admin_local_order` template in WhatsApp Manager (body in `docs/WHATSAPP_TEMPLATE_REGISTRY.md`). Email/SMS work without any Meta step.

## [0.1.67] — 2026-07-09

### Fixed
- **`gallery.routes.test.ts` typecheck under client-strict settings** — the upload mock had no declared argument, so `mock.calls[0]` typed as an empty tuple and failed `tsc` on client repos (TS2493/TS2352). Test-only; no runtime change.

**Propagation:**
- Severity: LOW (test-only) · Layers: backend (`src/modules/gallery/gallery.routes.test.ts`)
- Migration: NO · Flag: none · Breaking: NO · Rollback: revert the file

## [0.1.66] — 2026-07-09

### Fixed
- **Orders no longer get stuck at SHIPPED after the courier delivers.** Three compounding bugs:
  1. The order state machine disallowed `SHIPPED → DELIVERED` — couriers frequently report delivery without an out-for-delivery scan ever reaching us (missed/skipped OFD webhook), so the DELIVERED webhook updated the **shipment** but `canTransitionOrder('SHIPPED','DELIVERED')` silently blocked the **order**, leaving admin + storefront showing SHIPPED forever. Now allowed (`order-state-machine.ts`).
  2. **Manual "Sync" couldn't repair it**: `adminSyncShipment` early-returned "already up to date" whenever the shipment status was unchanged — even when the order lagged behind. It now repairs a lagging order (promotes it per `mapShipmentStatusToOrderStatus`) even with no shipment change, and reports "Order status repaired: X → Y".
  3. **The 30-min auto-poll couldn't repair it either**: the poll query excluded terminal (DELIVERED) shipments entirely, and its loop skipped unchanged statuses. Added a repair lane — DELIVERED shipments whose order is not yet DELIVERED/CANCELLED/REFUNDED are selected and the order is promoted from local state (no provider call), with an `orderStatusHistory` entry (`Auto-poll repair`). Existing stuck orders in production self-heal within one poll cycle after deploy.

- **Category + gallery image uploads no longer die at the nginx edge.** The dedicated streaming upload `location` (skips the maintenance `auth_request` which forces full body buffering — nginx returned a raw 500 for larger bodies and the POST never reached the backend) only matched `.../images/upload` (products). Category upload lives at `.../image/upload` (singular) and gallery upload at `POST /admin/gallery` — both fell into the generic admin location and failed for any image big enough to matter, which is why "nothing uploads". The location regex is now `^/api/v1/admin/(.+/images?/upload|gallery)$` (`nginx/client.conf.template`). Verified against production: 3 MB body → products path 401 (reaches backend), category/gallery paths → raw nginx 500. Added `gallery.routes.test.ts` (real multipart injection through the actual multipart plugin + routes).

**Propagation:**
- Severity: HIGH (customer-visible wrong order status; blocks delivery notifications/returns eligibility; admin image uploads broken) · Layers: backend (`common/orders/order-state-machine.ts`, `modules/orders/orders.service.ts`, `queues/workers/shipping.worker.ts`, `nginx/client.conf.template`) — pairs with frontend-core 0.1.43
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the files
- Note: stuck orders self-heal via the next `poll-shipment-statuses` run (≤30 min after workers restart) or a manual admin "Sync" click. **Operator action per VPS:** the deployed nginx conf is rendered at setup — re-render/patch the upload `location` regex from the updated template and `nginx -t && systemctl reload nginx`, or category/gallery uploads keep failing at the edge regardless of this code deploy.
- Analytics note: no analytics code change needed — "Completed Orders" and revenue KPIs are status-driven (count DELIVERED), so they correct themselves as stuck orders are repaired.

## [0.1.65] — 2026-07-08

### Fixed
- **`core-manifest.json` excludes `frontend/app/(storefront)/gallery/**` from core** (carries the manifest change for frontend-core 0.1.42 — the manifest is a `backendCore` path, so it propagates on the backend layer). The per-client storefront gallery PAGE was otherwise caught by the broad `app/**/page.tsx` frontend-core include, tripping `core-drift` for any client that adds its own `/gallery` page.

**Propagation:**
- Severity: LOW (manifest-only) · Layers: `core-manifest.json`
- Migration: NO · Flag: none · Breaking: NO
- Rollback: revert the manifest line

## [0.1.64] — 2026-07-08

### Added
- **Store-wide Gallery feature (opt-in per client).** New `GalleryImage` model + `StoreSettings.galleryEnabled` flag (migration `20260708120000_add_gallery`, additive, default off). New `modules/gallery`: public `GET /gallery` (returns `{ enabled, items }` — active images ordered, empty when disabled) and admin CRUD under **`settings:write`** (`GET /admin/gallery`, `POST /admin/gallery` multipart upload, `PATCH /admin/gallery/:id`, `PATCH /admin/gallery/reorder`, `DELETE /admin/gallery/:id`). Images upload to the existing product-media storage (**Cloudflare R2** in prod, local disk in dev) via a new `saveGalleryImage` on the storage interface + both providers, keyed `‹client›/gallery/‹imageId›`; delete/serve paths recognise the gallery prefix. `galleryEnabled` is exposed on `GET /store/config` and editable via the COD settings endpoint. Endpoint-policy registry + admin-layer-drift updated (135 mappings). Tests: `gallery.service.test.ts`.

**Propagation:**
- Severity: NORMAL · Layers: backend (`prisma`, `modules/gallery`, `modules/media`, `modules/settings`, `common/auth/admin-endpoint-policy-registry`) — pairs with frontend-core 0.1.41
- Migration: YES (`20260708120000_add_gallery`, additive) · Flag: `StoreSettings.galleryEnabled` (default off) · Design impact: none · Breaking: NO
- Rollback: revert the module + `DROP TABLE "GalleryImage"` + drop the `galleryEnabled` column
- Operator: gallery images need R2 configured (same keys as product media). Merchant enables it from Admin → Gallery.

## [0.1.63] — 2026-07-08

### Changed
- **`GET /api/v1/wishlist` now returns card-ready products (MINOR).** The list response previously exposed only `id/name/slug/description/isFeatured` per product — not enough to render a product card, so a real wishlist page was impossible without an extra fetch per item. Each wishlist item's `product` is now the **same storefront product-list-item shape** used by `/products` (ordered `images`, active `variants` with price/compareAtPrice, `category`, derived `inStock`, and approved-review `rating`/`reviewCount` gated by the merchant reviews toggle). Per-variant inventory is stripped in the serializer so stock counts never leak. `POST /wishlist/items` is unchanged (still returns the minimal shape — the client only needs the id to toggle local state). Implemented by exporting the shared `productListItemSchema` from `products.schemas.ts` and reusing it as the wishlist list-item product schema.

**Propagation:**
- Severity: NORMAL · Layers: backend (`modules/wishlist/{wishlist.service.ts,wishlist.schemas.ts,wishlist.service.test.ts}`, `modules/products/products.schemas.ts` — `productListItemSchema` is now `export`ed) — the client-side `/wishlist` page + nav live in each client's theme layer (post-0.1.62 engine/theme split), so no frontend-core change is required
- Migration: NO · Flag: none (gated by the existing `wishlistEnabled` StoreSettings toggle) · Design impact: none
- Breaking: NO (additive to the response; existing `id/name/slug/description/isFeatured` fields remain) · Rollback: revert the three wishlist files and the `export` on `productListItemSchema`
- Tests: `wishlist.service.test.ts` extended — asserts card-ready shape (image, priced variant, derived `inStock`, review aggregate), that inventory never leaks, and that no review query runs when reviews are disabled.

## [0.1.62] — 2026-07-08

### Changed
- **Storefront + account moved OUT of core into the per-client theme (frontend engine/theme split — Phase 1: boundary).** The customer-facing storefront and account pages and their presentation are now each client's own, so a produce shop and a sweets shop can have entirely different layouts/copy — while the shared engine (behaviour) keeps syncing. `core-manifest.json` `frontendCore` now excludes: all storefront pages except checkout (`(storefront)/products|categories|search|cart|layout.tsx` + the already-excluded home/about/legal), all of `app/(account)/**`, and the presentation components `components/{product,layout,storefront,marketing}/**` + the cart-page components (`CartWorkspace`, `AddToCartButton`, `CartDropdown`). **Stays core (the engine):** `lib/stores/hooks/actions/types`, `components/ui`, **checkout + payment**, admin & ops consoles, auth, root `layout.tsx`/`middleware`/`next.config`, and the one shared cart display primitive the engine needs (`components/cart/CartLineProductDetails.tsx` — pure, used by checkout). No files move and no code changes — excluded paths simply stop syncing; each client already holds identical copies and now owns them.
- **New boundary guard** (`frontend/scripts/check-theme-boundary.mjs`, wired into `ci:reliability-gates` as `check:theme-boundary`): manifest-driven check that fails if any engine file imports a per-client theme file (design-layer config imports like `lib/constants`/`content` are allowed). Verified clean across 372 files. Template-CI tool (package.json isn't synced, and clients can't edit engine files anyway).

**Propagation:**
- Severity: NORMAL (governance/boundary; zero runtime code change) · Layers: `core-manifest.json` (syncs to clients) + template-only tooling (`frontend/scripts/check-theme-boundary.mjs`, `backend/package.json`, `frontend/package.json`)
- Migration: NO · Flag: none · Design impact: none yet (files unchanged) · Breaking: NO
- Rollback: revert the manifest change
- Operator note: after this syncs, each client fully owns its storefront + account theme (edits there no longer drift or get overwritten). Phase 2 will give raghava its produce theme and sbgs its sweets theme, and reset the template default to neutral. Pre-existing gap flagged separately: `components/ops` (both clients) and `components/auth` (sbgs) have drifted because they were never in the manifest — to be reconciled + added to core in a follow-up.

## [0.1.61] — 2026-07-07

### Fixed
- **Delhivery manifest declared every parcel at ~0 gm (weight-unit bug, direct merchant loss).** `cmu/create.json` reads `weight` in **grams** (the same unit as the rate API's `cgm`), but the adapter sent **kilograms** — a 2 kg parcel was declared as "2 gm", Delhivery billed the manifest on flyer volumetric, then re-weighed at the hub and re-billed the captured weight as a "weight mismatch" adjustment on every single shipment. The manifest now sends grams. Shiprocket verified unaffected (its API takes kg and receives kg).

### Added
- **Packaging (tare) weight in every quote and booking.** Couriers weigh the SEALED parcel; quoting/booking item weight alone under-declared by the carton + tape + void fill (~140 g observed), pushing slab-edge parcels into a higher 0.5 kg slab at re-weigh (production incident: 2000 g quoted ₹131.88, 2140 g captured ₹174.49). `cartonize()` now returns full parcel weight (`weightGrams` = items + `packagingWeightGrams`) with resolution: per-preset `boxWeightGrams` (merchant weighs the carton) → store-level flat override (new `StoreSettings.packagingWeightGrams`, additive migration `20260707100000`) → automatic surface-area estimate (`2(LW+LH+WH) × 0.055 g/cm² + 40 g`; calibrates to the observed 140 g for a 24×21×9 carton). Flows to cart quotes (`computeChargeableWeightGrams`), the AWB worker (books `carton.weightGrams` — both providers), and admin `packingBox` (new `packagingWeightGrams` field, schema updated). `GET/PATCH /admin/settings/box-presets` now carries optional per-preset `boxWeightGrams` + top-level `packagingWeightGrams` (omit = unchanged, null = clear to automatic).
- **Slab-edge guard on quotes.** Delhivery and Shiprocket both bill in 0.5 kg slabs. When the computed chargeable weight is within 50 g below — or exactly on — a 500 g boundary, the QUOTE weight is bumped just past it (`applySlabEdgeGuard`), so a hub re-weigh can no longer bill a higher slab than was quoted. Manifests still declare the true computed weight.

**Propagation:**
- Severity: HIGH (direct merchant money loss on every Delhivery shipment) · Layers: backend (`modules/shipping/adapters/delhivery.adapter.ts`, `common/shipping/{cartonize,chargeable-weight,select-box-preset}.ts`, `modules/cart/cart.service.ts`, `modules/settings/*`, `modules/orders/orders.{service,schemas}.ts`, `queues/workers/shipping.worker.ts`, `prisma/schema.prisma`) — pairs with frontend-core 0.1.37 (Box Presets panel weights UI + packing-box card)
- Migration: YES (additive — `StoreSettings.packagingWeightGrams INTEGER NULL`, `prisma migrate deploy`, no backfill) · Flag: none (accuracy fix; packaging estimate applies automatically) · Design impact: none · Breaking: NO
- Rollback: revert files + drop the column
- Operator note: no config required — the surface-area estimate applies immediately. For maximum accuracy, weigh one packed-but-empty carton per box preset and enter it in Admin → Settings → Shipping → Packing Box Presets (or set the flat packaging-weight override there). Expect customer-facing shipping quotes to rise slightly (they now reflect the real billed weight instead of the merchant eating the difference).

## [0.1.60] — 2026-07-07

### Fixed
- **Shiprocket "Schedule pickup" was not persisting.** The adapter read `status`/`pickup_scheduled_date` from the top level, but Shiprocket's `/courier/generate/pickup` nests them under `response` and signals success with top-level `pickup_status`. The result was `scheduled:false` with no date, so `adminSchedulePickup` never wrote `pickupScheduledDate` — the admin UI re-showed the "Schedule pickup" button on every refresh (Delhivery always returns a date, so it appeared to work). The adapter now reads both the nested and top-level shapes, IST-normalizes the returned slot time, and treats a returned token/date as success. `adminSchedulePickup` now persists `pickupScheduledDate` whenever the provider confirms the shipment is covered — including the "Already in Pickup Queue" case with no slot time (falls back to the action timestamp), which also resolves the "Scheduled (date not returned)" display.
- **Shiprocket "AWB Assigned" (and the rest of the pre-collection status master) was unmapped.** `mapShipmentWebhookStatus` returned `null` for `AWB Assigned`, `Label Generated`, `Pickup Scheduled/Generated/Queued`, `Out For Pickup`, `Pickup Rescheduled/Exception` — so those webhook scans produced no status update. All now map to `BOOKED` (booked, not yet collected). `Pickup Scheduled/Generated/Queued` were previously mis-mapped to `PICKED_UP`, overstating fulfilment on fresh shipments — corrected to `BOOKED`; only a real `Picked Up` scan (Shiprocket status 42) is `PICKED_UP`. Added `Misrouted`/`Delayed` → `IN_TRANSIT`, `Partial Delivered` → `DELIVERED`, `Lost`/`Damaged`/`Destroyed`/`Disposed Off` → `FAILED_DELIVERY`, `RTO NDR`/`RTO OFD` → `RTO_INITIATED`, `RTO Acknowledged` → `RTO_DELIVERED`, `Cancelled Before Dispatched` → `CANCELLED`. Numeric `current_status_id` codes are intentionally NOT hardcoded (public docs conflict — e.g. `20` is documented as both "In Transit" and "Pickup Exception"); Shiprocket webhooks always include the `current_status` text, which is authoritative.
- **Pincode serviceability no longer lets one provider's outage falsely block a deliverable pincode.** The dual-provider check (`checkPincodeServiceability` and `getDeliveryRatesMultiProvider`) already reported "not deliverable" only when every provider failed — but a provider that *errored* (timeout/5xx) was counted the same as one that explicitly said "no". Now an error is treated as "unknown": "not deliverable" (and `PINCODE_NOT_SERVICEABLE`) fires ONLY when every provider that could answer *explicitly* returned not-serviceable. Transient errors keep the pincode deliverable (and the rate path still attempts the errored provider's quote); a `CONFIG_NOT_READY` failure means that provider is unavailable and is excluded from the decision entirely (so it can't grant serviceability either). When no provider can answer at all, the check surfaces a 503 rather than silently reporting the pincode as undeliverable.

**Propagation:**
- Severity: NORMAL · Layers: backend (`modules/shipping/adapters/shiprocket.adapter.ts`, `modules/orders/orders.service.ts`, `common/orders/webhook-status-mappers.ts`, `modules/cart/cart.service.ts` + their tests)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the four source files + their test files
- Operator note: no dashboard/webhook config change required — the Shiprocket tracking webhook already posts `current_status`; this only corrects how those values are parsed and persisted. The pincode change is a no-config behaviour improvement; to actually widen coverage, ensure BOTH Delhivery and Shiprocket credentials are set in Ops config so both providers participate in the serviceability decision.

## [0.1.59] — 2026-07-04

### Docs
- **Documentation sweep for the 0.1.55–0.1.58 batch.** `API_ENDPOINT_INDEX.md`: added `GET/PATCH /admin/me/notification-preferences`, `POST /admin/categories/:id/image/upload`, noted optional `template` on the notification retrigger and the social-link fields on the store profile. `ROUTE_SURFACE_COMPLETE_REFERENCE.md`: new "Admin self-service" section (prefs routes + route-discipline exemption rationale + removal of the store-contact shipped alert), category image upload row, status-derived resend behaviour. `NEXTJS_FRONTEND_INTEGRATION_GUIDE.md` §4.3.1: per-admin new-order alerts (UI, API, dispatch, templates). `META_WHATSAPP_SETUP_GUIDE.md`: `admin_new_order` row + 2026-07-04 template readability overhaul note.

**Propagation:**
- Severity: LOW · Layers: backend (docs only) · Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: n/a

## [0.1.58] — 2026-07-04

### Fixed
- **0.1.57 failed the route-discipline gate** — the self-service prefs routes intentionally use only jwt+role guards (an adminPermissionGuard grant would wrongly gate personal opt-in); added them to the documented exemption list. Supersedes the 0.1.57 sync PRs.

**Propagation:**
- Severity: LOW · Layers: backend (scripts/route-discipline-check.js)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: n/a

## [0.1.57] — 2026-07-04

### Added
- **Per-admin opt-in new-order notifications.** New `User` columns `orderNotificationsEnabled` + `orderNotificationChannels` (additive migration `20260704150000_add_admin_order_notification_prefs`). Self-service endpoints `GET/PATCH /api/v1/admin/me/notification-preferences` (any active admin, no extra permission; validates a phone exists before enabling WhatsApp/SMS and an email before EMAIL). On every order confirmation (PREPAID capture + COD — both flow through `process-order-update`), the order-processing worker fans out an `AdminNewOrder` notification to each opted-in admin on exactly their selected channels (per-admin channels — deliberately NOT the store-wide `send-primary` routing). New `AdminNewOrder` template across email (React Email component), SMS registry, and WhatsApp registry (`admin_new_order`, params: store, order ref, customer, "amount - payment mode" line).

### Changed
- **Removed the store-contact "order shipped" alert** (`enqueueMerchantShipmentNotifications`) — admins were getting an OrderShipped message for shipments they had just created themselves. Replaced by the opt-in new-order alerts above.

### Fixed
- **Delhivery "Not Picked" tracking status now maps to BOOKED** (it is the manifested-awaiting-pickup state) — Sync no longer reports "has no mapped internal status" for freshly-booked AWBs.

**Propagation:**
- Severity: NORMAL · Layers: backend (`prisma` + migration, `modules/users/*`, `modules/notifications/*`, `queues/workers/order-processing.worker.ts`, `common/orders/webhook-status-mappers.ts`, `modules/orders/orders.service.ts`)
- Migration: YES (additive — two columns on "User", `prisma migrate deploy`, no backfill) · Flag: none (feature is per-admin opt-in, OFF by default) · Design impact: none · Breaking: NO
- Rollback: revert files + drop the two columns
- Operator note: the `admin_new_order` WhatsApp template must be created + approved in Meta WhatsApp Manager before the WHATSAPP channel delivers (EMAIL/SMS work immediately). See `docs/WHATSAPP_TEMPLATE_REGISTRY.md`.
- Pairs with frontend-core 0.1.35 (opt-in UI).

## [0.1.56] — 2026-07-04

### Fixed
- **0.1.55 failed client CI** — the admin-routes integration test mocked the OLD (wrong) sync response shape, so the corrected schema serialized it to a 500 in the gate. Mock now mirrors the real service return. Supersedes the 0.1.55 sync PRs.

**Propagation:**
- Severity: LOW · Layers: backend (test only)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: n/a (test fix)

## [0.1.55] — 2026-07-04

### Fixed
- **`POST /admin/shipments/:id/sync` 500'd on EVERY call** — the response schema declared `{ id, status, updatedAt }` but `adminSyncShipmentStatus` returns `{ synced, message, shipmentStatus, orderStatus }`; fast-json-stringify failed the required check AFTER the sync had committed, so the UI showed "Something went wrong" while the DB had actually updated. Schema now mirrors the real shape (which the frontend already consumed) + a serialization regression test (`orders.sync-schema.test.ts`).

**Propagation:**
- Severity: NORMAL · Layers: backend (`modules/orders/orders.schemas.ts`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the schema block


## [0.1.54] — 2026-07-04

### Fixed
- **Completed the admin rate-limit raise across every mirror the guardrails check:** `backend/nginx/rate-zones.conf.template` (api_admin 60r/m → 180r/m) and `client.conf.template` (api_admin burst 15 → 40, all three locations) now match `edge-policy.ts`; `backend/nginx/**` added to the core-sync manifest (it was unsynced — same trap as TRD.md in 0.1.53, so clients received the parity check but not the nginx templates it validates).

**Propagation:**
- Severity: LOW · Layers: backend (`backend/nginx/*`, `core-manifest.json`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Ops note: redeploy regenerates the live Nginx conf from the templates; if a client VPS has a hand-edited copy, update api_admin to 180r/m burst 40.
- Rollback: revert the two nginx templates + manifest line


## [0.1.53] — 2026-07-04

### Fixed
- **0.1.52 still failed the docs-runtime drift gate in client CI** — `backend/TRD.md` was never part of the core-sync manifest, so clients received the updated drift-check script but not the TRD it validates. Added `backend/TRD.md` to `core-manifest.json` backendCore includes; the sync now carries the doc with the script. Supersedes the 0.1.52 sync PRs.

**Propagation:**
- Severity: LOW · Layers: platform (`core-manifest.json`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: remove the manifest line


## [0.1.51] — 2026-07-04

### Added
- **Merchant-managed social links** (`StoreSettings.facebookUrl` / `instagramUrl`, additive migration `20260704120000_add_store_settings_social_links`). Editable in Admin → Settings → Store (`GET/PATCH /admin/settings/store` — profile schema + update body accept the new nullable fields; `null` clears), exposed on public `GET /store/config` for the storefront footer icons. WhatsApp intentionally has NO column — its footer link derives from the existing `contactPhone`.
- **Category image direct upload:** `POST /api/v1/admin/categories/:id/image/upload` (multipart, `categories:write`, idempotent, registered in the admin endpoint policy registry). Single optional image, validated and stored via the same provider as product images (local disk or Cloudflare R2 through `saveCategoryImage`); replacing deletes the previously hosted image. The existing URL-based `imageUrl` create/update path is unchanged.

### Fixed
- **Delhivery cancel finally lands in Delhivery's dashboard: the edit call was posted to `/api/p/edit/` (trailing slash).** The slashed path can 301-redirect, and `fetch` converts a redirected POST into a body-less GET — Delhivery received no cancellation payload at all, so packages stayed "Ready To Ship" while Shiprocket cancels (different endpoint) worked. Now posts to `/api/p/edit` (no slash), matching Delhivery's docs and every verified working integration.
- **Fresh Delhivery AWBs no longer show `FAILED_DELIVERY`.** Two compounding mistakes: (1) the status mapper treated Delhivery's `StatusType "UD"` as "Undelivered" — it is actually the bucket for the ENTIRE forward journey (Delhivery's own webhook sample pairs `Status:"Manifested"` with `StatusType:"UD"`); now maps to `IN_TRANSIT`. (2) `trackShipment` preferred the coarse `StatusType` over the precise human `Status` — order flipped, so Manifested→BOOKED, Undelivered→FAILED_DELIVERY, Cancelled→CANCELLED map exactly. Real NDRs still surface via `NDR`/`CC` codes and "Undelivered"/"Failed Delivery" text.
- **`POST /admin/shipments/:id/sync` 500:** provider scan timestamps that `new Date()` can't parse produced an Invalid Date that made Prisma throw mid-transaction. Unparseable timestamps now fall back to "now" instead of failing the whole sync.
- **"Resend notification" now sends the order's CURRENT status.** `POST /admin/orders/:id/notifications/retrigger` `template` is now optional — when omitted, the backend derives it from the live order status (CONFIRMED→OrderConfirmed, SHIPPED→OrderShipped, OUT_FOR_DELIVERY→OutForDelivery, DELIVERED→OrderDelivered, CANCELLED/REFUNDED→OrderCancelled, PAYMENT_FAILED→PaymentFailed) and enriches the payload with AWB + tracking URL when a shipment exists. Explicit `template` still works.
- **Admin console starved by the 60/min admin rate limit.** Analytics/dashboard pages fire 8–12 API calls each, so switching sections quickly tripped 429s that rendered "Something went wrong" on every panel (the dashboard/analytics panels were always correctly wired — the bursts were killing the calls). Admin edge class raised to 180/min (edge 180, burst 40); derived tiers scale with it (adminWrite 120, opsRead 90, opsCritical 54 — all permission/OTP-gated).

**Propagation:**
- Severity: NORMAL · Layers: backend (`prisma/schema.prisma` + migration, `modules/settings/*`, `modules/products/*`, `common/auth/admin-endpoint-policy-registry.ts`, `common/security/edge-policy.ts`)
- Migration: YES (additive, two nullable TEXT columns — `prisma migrate deploy`, no backfill) · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert files + drop the two columns
- Ops note: if Nginx/Cloudflare mirror the edge rate numbers, update the admin class there to 180/min too.
- Pairs with frontend-core 0.1.33 (footer icons + admin fields + category upload UI + 429 retry).

## [0.1.50] — 2026-07-04

### Fixed
- **BullMQ silently rejected our colon-separated custom jobIds — the root cause of "Delhivery cancel never reaches the provider" AND "no OrderShipped notification".** BullMQ 5.x throws `Custom Id cannot contain :` for any custom jobId whose colon-split length ≠ 3 (a legacy repeatable-job compat quirk). Ids like `cancel-shipment:<orderId>` (2 segments) and `shipping:primary:<orderId>:shipped` (4 segments) therefore failed EVERY `queue.add`, dead-lettering the outbox rows: cancel-shipment jobs never ran (order cancelled in our DB, still live at the courier) and OrderShipped mails never sent — while 3-segment ids (`analytics:x:y`) passed, which is why other notifications kept working. Fixes: (1) the outbox dispatcher sanitizes `:` → `-` before every `queue.add` (also heals existing stuck rows and dead-letter replays), (2) the shipping + order-processing worker enqueue helpers sanitize both branches, (3) auth/ops invite + OTP + maintenance-activation jobIds normalized to hyphens at construction.
- **Delhivery cancel verification now accepts "Returned"/RT tracking statuses.** Per Delhivery's Cancel Order API docs, a successful cancellation moves a *pickup* package to "Cancelled" but a forward *Prepaid/COD* package to **"Returned"** — the 0.1.47 verification only matched "Cancelled"/CN and would have false-failed legitimate prepaid/COD cancellations.

**Propagation:**
- Severity: HIGH · Layers: backend (`queues/workers/{outbox-dispatch,shipping,order-processing}.worker.ts`, `modules/auth/admin-invites.service.ts`, `modules/ops/ops.service.ts`, `shipping/adapters/delhivery.adapter.ts`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the six files (returns the silent-drop behavior)
- Ops note: previously dead-lettered `cancel-shipment` / `send-primary` outbox rows can now be replayed successfully from the ops dead-letter surface.

## [0.1.49] — 2026-07-03

### Fixed
- **0.1.48 failed the ops-config-contract drift gate in client CI** — `SHIPPING_NOTIFICATION_SURCHARGE_PAISE` was added to the ops contract but not to `scripts/env-runtime-contract.js` (requiredEnv + envExampleRequired + compose-parity lists). Added to all three; drift, parity, and guardrail script tests green. Supersedes the 0.1.48 sync PRs.

**Propagation:**
- Severity: LOW · Layers: backend (`scripts/env-runtime-contract.js`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert with the 0.1.48 contract entry

## [0.1.48] — 2026-07-03

### Added
- **`SHIPPING_NOTIFICATION_SURCHARGE_PAISE` is now operator-tunable via the Ops config panel** (shipping domain, `mutableViaOps: true`, `requiresRestart: true`, DB-overlay eligible). The Ops UI derives its fields from the backend contract, so the key appears automatically as an editable text field with the explanatory note — no frontend change required. Documented in `docs/ENV_VS_DB_CONFIG_REFERENCE.md` §Shipping.

**Propagation:**
- Severity: LOW · Layers: backend (`modules/ops/ops-config-contract.ts`, docs)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the contract entry (env var keeps working)

## [0.1.47] — 2026-07-03

### Fixed
- **Delhivery cancellations could silently no-op while we reported success.** Two guards added to `DelhiveryAdapter.cancelShipment`: (1) a bare waybill echo in the `/api/p/edit/` response no longer counts as a positive signal — Delhivery echoes the waybill even when it ignores the cancellation (e.g. package already picked up), which left orders "cancelled" in our DB but live in Delhivery's dashboard; (2) after a positive edit response, the adapter verifies via the track API that the package actually moved to Cancelled (one retry after 3 s). A definitive live status fails loudly (422, retried by the outbox job + ops alert, with dashboard/support remediation in the message); a track-API hiccup is inconclusive and keeps the positive edit result. Shiprocket cancels (by Shiprocket order id) were unaffected.

### Added
- **₹5 WhatsApp-notification surcharge folded into the customer-facing shipping charge** (`src/common/shipping/notification-surcharge.ts`, applied in `cart.service.ts` at both quote choke points — multi-provider winner + single-provider/noop compute — so quotes, checkout totals, payment capture, and invoices all carry it as plain "shipping cost" with no separate line). Applied AFTER cheapest-provider selection (never skews the comparison), never applied on ₹0/free-shipping charges. Override/disable via `SHIPPING_NOTIFICATION_SURCHARGE_PAISE` (documented in `.env.example`).

**Propagation:**
- Severity: NORMAL · Layers: backend (`shipping/adapters/delhivery.adapter.ts`, `common/shipping/notification-surcharge.ts`, `cart/cart.service.ts`, `.env.example`)
- Migration: NO · Flag: env-tunable (`SHIPPING_NOTIFICATION_SURCHARGE_PAISE`, default 500) · Design impact: none · Breaking: NO (shipping totals rise ₹5 on paid-shipping orders by design)
- Rollback: revert the three source files, or set `SHIPPING_NOTIFICATION_SURCHARGE_PAISE=0` to disable the surcharge without a code rollback

## [0.1.46] — 2026-07-03

### Fixed
- **Applied coupon never showed on the admin order detail ("No coupon applied" even when one was used).** The serializer emits a `coupon` object, but the admin/customer order-detail schema only declared `couponCode` — `additionalProperties: false` stripped `coupon` entirely, and nothing ever set `couponCode`. Fixed both: the schema now declares the nullable `coupon` object (code-only on customer reads, full fields on admin reads), and the serializer also emits a flat `couponCode` for chip-style surfaces. FREE_SHIPPING coupons (₹0 discount) were already finalized into `CouponUsage` on every payment path — display-only bug.
- **`POST /admin/orders/:id/notifications/retrigger` sent the internal UUID as the order reference** on all three channels — now selects + passes `orderNumber` (completes the 0.1.44 orderNumber sweep).

**Propagation:**
- Severity: NORMAL · Layers: backend (`modules/orders/{orders.service.ts,orders.schemas.ts}`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO (additive schema property)
- Rollback: revert the two files
- Pairs with frontend-core 0.1.31. NOTE: cartonization was evaluated for further tightening (pairwise-sum footprints find mathematically smaller boxes) but intentionally NOT changed — the suite pins merchant-verified realistic packs (stacked-on-base over flat-spread), and the candidate change regressed those expectations.

## [0.1.45] — 2026-07-03

### Security
- **Closed the residual 5xx leak gaps around 0.1.44's generic-500 fix.** (1) **502/504** AppErrors still spread the throw-site `details` object (and `kind`/`hintKey`) into responses — now every >500 status EXCEPT 503 keeps its crafted in-house message but sends only `retryable`/`remediation`, with the full detail logged server-side. **503 is deliberately exempt**: all hintKey-bearing 5xx contracts (`ops_audit_chain_lock_timeout`, `ops_restart_*`, OTP-deliverability guidance) are 503s that ops/admin UIs consume — verified and covered by a regression test. (2) **Shiprocket adapter no longer embeds raw provider response bodies in error messages** (the "Shiprocket API HTTP 400: {json…}" strings — thrown as 422, so the 5xx sanitizer never saw them). It now extracts only Shiprocket's human-readable `message` field ("Order is already canceled"), or a bare `HTTP <status>` when the body isn't parseable. Delhivery's messages were audited — already curated (specific `remarks`/key names only).

**Propagation:**
- Severity: HIGH (information disclosure follow-up) · Layers: backend (`common/errors/error-handler.ts` + tests, `modules/shipping/adapters/shiprocket.adapter.ts`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO (503 contract byte-identical; 502 messages unchanged)
- Rollback: revert the two files
- Completes 0.1.44's generic-500 hardening.

## [0.1.44] — 2026-07-03

### Security
- **500 responses no longer leak internal fields to callers.** The global error handler previously (a) sent `details.kind`/`details.hintKey` on every 500 and (b) — worse — spread a 500-class `AppError`'s entire throw-site `details` object AND its message into the response (e.g. `Server: Shiprocket API HTTP 400: {...}` reached unauthenticated browsers). Now every 500 returns a generic body — `code: INTERNAL_ERROR`, message `"Something went wrong. Please try again later."`, details limited to `retryable`/`remediation` — while the full error (code, message, details) is logged server-side only. 4xx/503 contracts unchanged (`kind`/`hintKey` still sent; storefront OTP-hint logic is 4xx-only). Schema: `errorDetailsSchema` now requires only `retryable`/`remediation`. Regression tests: unexpected-error 500, AppError-500 with fake secrets (nothing leaks, hintKey IS in the server log), 409 keeps kind/hintKey.

### Fixed
- **Notifications rendered the internal order UUID instead of the order number.** WhatsApp/SMS templates fill `{{orderId}}`; enqueue sites pass both `orderId` (uuid) and `orderNumber`, but the registries forwarded the uuid. Both `composeTemplateData()`s now prefer `orderNumber` — customers see `ORD-G343-TRCN`, never `947f0937-…`. Also added the missing `orderNumber` to the merchant OrderShipped alert and the customer OrderCancelled enqueue. Registry regression test added.
- **Admin order search now matches shipment AWB / tracking numbers** (both admin order-list queries) in addition to order number, customer name/email/phone.
- **Fulfilment actions blocked on terminal orders.** `adminSchedulePickup` / `adminPrintLabel` now 409 (`INVALID_STATUS_TRANSITION`) when the order is CANCELLED/REFUNDED or the shipment is CANCELLED — previously they'd call the courier API and surface provider errors (e.g. Shiprocket "Order is already canceled").

**Propagation:**
- Severity: HIGH (500 detail leak = information disclosure) · Layers: backend (`common/errors/{error-handler.ts,error-response.schema.ts}`, `modules/notifications/{whatsapp,sms}-template-registry.ts`, `modules/orders/orders.service.ts` + tests)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO (4xx contract unchanged; 500 consumers must not rely on kind/hintKey — none did)
- Rollback: revert the listed files
- Pairs with frontend-core 0.1.30 (generic-500 message suppression, fulfilment button gating, viewport fixes).

## [0.1.43] — 2026-07-03

### Fixed (docs-only — brings every WhatsApp/notification/pointer doc up to date with 0.1.30–0.1.42)
- **`META_WHATSAPP_SETUP_GUIDE.md`**: added `return_request_update` to the Utility template table (+ note that `{{3}}` carries the stage wording so one template covers the whole return lifecycle); time-budget count 6→7 utility templates.
- **`THIRD_PARTY_INTEGRATIONS_SETUP_AND_KEY_MANAGEMENT_GUIDE.md`**: rewrote the per-template channel section — it still described the OLD single-primary model ("13 templates", "no fallback", "merchant UI removed"). Now documents the multi-channel SET model, the deliverable-filter + email fallback, phone-required skip, the `OTP_WHATSAPP_ENABLED` gate, and the re-added Admin → Settings → Notifications panel.
- **`ENV_VS_DB_CONFIG_REFERENCE.md`**: `OTP_WHATSAPP_ENABLED` note claimed "Admin login OTP is unaffected (email-based)" — stale since 0.1.33; now covers customer + admin login + admin invite setup with the email security floor.
- **`MASTER_DEPLOYMENT_PLAYBOOK.md`**: staging notification-routing test updated to array values + fan-out/fallback semantics ("13 templates"/"no fallback" removed); sample order shape now shows the random `ORD-XXXX-XXXX` reference.
- **`CLIENT_HANDOFF_INDEX.md`**: WhatsApp pointer now says 7 utility templates incl. `return_request_update`.
- **`API_ENDPOINT_INDEX.md`**: annotated `PATCH /users/me` (phone add/update/remove + last-identifier guard), return-request create (toggle gate + open-request 409), admin return PATCH (enforced transitions + customer notification), and `GET /store/config` (merchant toggles incl. `returnsEnabled`).
- **`NEXTJS_FRONTEND_INTEGRATION_GUIDE.md`**: store-config field table — `reviewsEnabled` corrected to DB merchant toggle (was "Backend FEATURE_REVIEWS_ENABLED") and `returnsEnabled` row added.
- **Root `docs/clients/raghava-organics/VPS_INPUTS.template.md`**: new "Meta WhatsApp (Ops UI)" section — all 9 Ops keys with go-live guidance, webhook URL/fields, and the 8-template approval checklist.

**Propagation:**
- Severity: LOW (documentation) · Layers: backend docs only
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the doc files

## [0.1.42] — 2026-07-03

### Changed
- **Return-request updates now route through the merchant's multi-channel toggles (`send-primary`) instead of a hard-coded email.** `adminUpdateReturnRequest` enqueues `send-primary` with BOTH the customer's email and phone plus a composed `returnStatusLine` — so the decision can fan out to Email + WhatsApp + SMS per `primaryNotificationChannels['ReturnRequestUpdate']` (defaults to `['EMAIL']` for merchants whose stored routing predates the template; worker default-seeding verified).
- **WhatsApp:** registry maps `ReturnRequestUpdate` → Meta Utility template **`return_request_update`** (`{{1}}` storeName, `{{2}}` orderId, `{{3}}` returnStatusLine — one approved template covers approved/declined/picked-up/refunded). ⚠️ **Operator action:** the template must be created + approved in WhatsApp Manager (canonical body in `docs/WHATSAPP_TEMPLATE_REGISTRY.md`) before enabling the WhatsApp toggle for this row; until then keep it Email-only.
- **SMS:** default `ReturnRequestUpdate` text added to the SMS template registry.

**Propagation:**
- Severity: NORMAL (channel routing for an existing notification) · Layers: backend (`modules/orders/orders.service.ts`, `modules/notifications/{whatsapp-template-registry.ts,sms-template-registry.ts}` + tests, `docs/WHATSAPP_TEMPLATE_REGISTRY.md`)
- Migration: NO · Flag: merchant per-template channel toggles (Email default) · Design impact: none · Breaking: NO
- Rollback: revert the listed files
- Pairs with frontend-core 0.1.28 (routing row in the notifications panel).

## [0.1.41] — 2026-07-03

### Changed
- **Order numbers are now random and unguessable (`ORD-XXXX-XXXX`), not sequential.** `ORD-2026-00039`-style sequential numbers leaked business volume (two orders reveal the sales rate) and made references enumerable. New format follows large-marketplace practice: `crypto.randomInt` over an unambiguous 31-char alphabet (no I/L/O/0/1 — phone-readable), grouped `ORD-XXXX-XXXX`, ~8.5e11 space; pre-insert uniqueness check (5 attempts, fails loudly) on top of the DB `@unique` constraint. New `modules/orders/order-number.ts` + tests; both checkout paths (COD `createOrder` + prepaid `confirmPrepaid`) migrated off the Postgres `order_number_seq` (sequence left in place, unused; existing orders keep their old numbers — both formats coexist under the same unique column). **Audited every consumer:** nothing parses the format — Razorpay `receipt` (≤40 chars ✓), Shiprocket `order_id`/fallback `sku`, Delhivery order ref, webhooks (resolve via `providerOrderId`/AWB, never the order number), emails/WhatsApp (display-only), admin search (substring). **GST invoice numbers (`INV-YYYY-#####`) intentionally remain SEQUENTIAL** — CGST Rule 46(b) requires consecutive invoice serials; only the customer-facing order reference is randomized.

### Added
- **Merchant returns toggle + hardened return flow** (see also frontend-core 0.1.27):
  - `StoreSettings.returnsEnabled` (migration `20260703120000`, default **true**) — editable in Admin → Settings; exposed in `GET /store/config`; enforced server-side in `createReturnRequest` (400 when off).
  - **One open return per order:** new request → 409 `CONFLICT` while an earlier one is `REQUESTED`/`APPROVED`/`PICKED_UP` (a `REJECTED` request may be retried).
  - **Status transition guard:** `REQUESTED→APPROVED/REJECTED`, `APPROVED→PICKED_UP/REJECTED`, `PICKED_UP→REFUNDED`; `REJECTED`/`REFUNDED` terminal — otherwise 409 `INVALID_STATUS_TRANSITION`.
  - **Customer decision emails:** new `ReturnRequestUpdate` template (per-status copy for approved/declined/picked-up/refunded + store note with `[admin:…]` markers stripped) enqueued best-effort on every real transition.
  - **Customer visibility:** `GET /orders/:id` now returns `returnRequests` (sanitized notes) so the storefront shows return status and suppresses duplicate filing.

**Propagation:**
- Severity: HIGH (security posture of order references + complete returns control) · Layers: backend (`modules/orders/{order-number.ts,orders.service.ts,orders.schemas.ts}`, `modules/settings/**`, `modules/notifications/templates/**`, `prisma/schema.prisma` + migration, tests, `docs/ROUTE_SURFACE_COMPLETE_REFERENCE.md`)
- Migration: YES — `20260703120000_add_store_settings_returns_enabled` (additive column, default true; auto-applied by deploy) · Flag: `StoreSettings.returnsEnabled` (DB-backed merchant toggle, default ON = behaviour unchanged) · Design impact: none · Breaking: NO
- Rollback: revert the listed files (existing random order numbers remain valid strings)
- Pairs with frontend-core 0.1.27.

## [0.1.40] — 2026-07-03

### Added
- **Customer order detail items are enriched for the storefront UI.** `GET /api/v1/orders/:id` items now carry `productSlug`, `imageUrl` (first product image, `null` when none) and `isPurchasable` (variant AND product still active) — loaded via the variant→product relation on the customer path only. Admin order paths keep the exact legacy item shape (`orderItemSchema` gains the three fields as optional). The raw Prisma `variant` relation is explicitly mapped away so it can never leak into the payload (regression-tested).

**Propagation:**
- Severity: NORMAL (additive response fields) · Layers: backend (`modules/orders/{orders.service.ts,orders.schemas.ts}` + security test)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the listed files
- Pairs with frontend-core 0.1.26 (order detail redesign: item thumbnails deep-linking to `/products/<slug>?variant=<id>` + invoice-style table).

## [0.1.39] — 2026-07-03

### Added
- **Customers can add / update / remove their mobile number** via `PATCH /api/v1/users/me` (`phone: string | null`; format `^\+?[0-9]{10,15}$`). Guards: a number already linked to another account → **409** ("This mobile number is already linked to another account."); removal is refused with a clear **400** when the account has no email — the phone would be the customer's ONLY OTP sign-in identifier. Pairs with the redesigned account Settings page (frontend-core 0.1.24). Unit tests for set/conflict/remove/last-identifier.

**Propagation:**
- Severity: NORMAL (additive profile capability) · Layers: backend (`modules/users/{users.schemas.ts,users.types.ts,users.service.ts}` + `users.service.profile.test.ts`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the listed files
- Note: the new number is accepted without OTP-verifying it first (the session itself is already authenticated). OTP-verify-the-new-number is a possible hardening follow-up.

## [0.1.38] — 2026-07-03

### Fixed
- **A deactivated product/variant could still be PURCHASED through a stale cart.** Checkout (`createOrder` AND `prepareCheckout`) validated only stock — never `isActive`. A merchant-pulled product sitting in a customer's cart from before deactivation sailed straight through to a paid order. Both paths now reject inactive lines with a clear, actionable message (`"<product>" is no longer available. Remove it from your cart to continue.`). Found during the cross-surface security/logic audit.
- **Deactivation now removes the item from live carts immediately.** `PATCH …/variants/:variantId` with `isActive: false` and `DELETE /admin/products/:id` (product deactivate) purge the affected variants' `CartItem` rows AND `CartReservation` stock holds, so shoppers neither see nor carry a pulled item. Existing ORDERS are untouched — they snapshot the variant and keep flowing through packing/delivery. (Checkout guard above remains as defense-in-depth for race windows.)

### Security audit (cross-surface, this release)
Verified clean, no changes needed: customer order/invoice/cancel routes are scoped `{ id, userId }` (no IDOR); local media serving sanitizes segments, rejects `..`, and enforces root containment + extension allowlist; Razorpay + Meta webhook signatures use HMAC-SHA256 with `timingSafeEqual`; cart quantities are schema-bounded (1–1000); cart session tokens are `crypto.randomUUID`; no `dangerouslySetInnerHTML` anywhere in the frontend. The two findings above were the real gaps.

**Propagation:**
- Severity: HIGH (deactivated items purchasable; merchant pull not reflected in carts) · Layers: backend (`modules/products/products.service.ts`, `modules/orders/orders.service.ts`, + tests incl. new `orders.service.create-order.inactive-item.test.ts`), docs (`ROUTE_SURFACE_COMPLETE_REFERENCE.md`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO (new 400 replaces silently-wrong success)
- Rollback: revert the listed files
- Pairs with frontend-core 0.1.23 ("Deactivate instead?" flow on the variant-delete 409).

## [0.1.37] — 2026-07-03

### Fixed
- **Deleting a product variant 500'd instead of succeeding (or returning a clean error).** `adminDeleteProductVariant` did a bare `prisma.productVariant.delete()`. `CartItem.variant` and `OrderItem.variant` are both `onDelete: Restrict`, so any variant that was sitting in a cart or an order made the delete throw an unhandled Prisma P2003 foreign-key error → `500 INTERNAL_ERROR` (seen in the admin product editor). Now: (1) if the variant appears in any **order**, return a clean **409 CONFLICT** ("Cannot delete a variant that appears in existing orders. Deactivate it instead.") — its order history/invoices must be preserved; (2) otherwise clear the transient **cart lines** in the same transaction before deleting (Inventory, InventoryAdjustment and CartReservation already cascade). Added regression tests for the 409 path and the cart-cleanup path.

**Propagation:**
- Severity: HIGH (variant delete unusable whenever the variant was ever carted/ordered) · Layers: backend (`modules/products/products.service.ts` + `products.service.variant-delete.test.ts`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO (adds a 409 for the order-history case that previously 500'd)
- Rollback: revert the two files

## [0.1.36] — 2026-07-02

### Fixed
- **Refresh-token cookie `SameSite=Strict` → `Lax` (session dropped on mobile / after arriving from an external link).** With `Strict`, the browser withholds the refresh cookie on a top-level navigation that arrives from **another site** — which is how most mobile users open the store (a link in Google results, a WhatsApp/Instagram in-app browser, an email). On that first cross-site arrival the session-restore call had no cookie, so the user looked logged out; desktop users who type the URL or use a bookmark (same-site) kept their session — exactly the "fine on desktop, drops on mobile" report. `Lax` sends the cookie on top-level navigations while still withholding it on cross-site sub-requests (fetch/XHR/POST), so the POST-only, HttpOnly, rotated `/auth/refresh` keeps its CSRF protection. This also makes the refresh cookie consistent with the guest-cart cookie, which was already `Lax` for the same "survive navigations" reason. Updated both the set- and clear-cookie headers (clear must mirror attributes to match) + tests. Ops session cookie stays `Strict` (single-origin admin tool, never entered cross-site).

**Propagation:**
- Severity: HIGH (customers/admins silently logged out on mobile & external-referral entry) · Layers: backend (`modules/auth/auth-cookies.ts` + test)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO (existing `Strict` cookies keep working until they next rotate to `Lax`)
- Rollback: revert `auth-cookies.ts`
- Pairs with frontend-core 0.1.18 (restore-deadline + retryable-timeout so slow mobile networks don't spuriously clear a valid session).

## [0.1.35] — 2026-07-02

### Fixed
- **WhatsApp sends silently used Graph API v21.0 instead of v25.0.** Both `MetaWhatsAppAdapter` instantiations in `notifications.worker.ts` (OTP path + order-notification path) passed `META_WHATSAPP_API_VERSION ?? 'v21.0'` — a stale fallback missed in the v25.0 upgrade. Because the version was passed **explicitly**, it overrode the adapter's own `v25.0` default, so every WhatsApp message hit `/v21.0/` whenever ops hadn't set `META_WHATSAPP_API_VERSION`. Changed both fallbacks to `'v25.0'`. Added an adapter regression test asserting the constructor default is v25.0 when no version is supplied.
- **Docs: WhatsApp OTP cost default was documented as 12 paise but the code default is 14.** Corrected the `WHATSAPP_OTP_COST_PAISE` note in `ops-config-contract.ts` and the header comment in `whatsapp-otp-cost.ts` to `14 (~₹0.115 + 18% GST)`, matching `DEFAULT_WHATSAPP_OTP_COST_PAISE` and `.env.example`.

**Propagation:**
- Severity: NORMAL (WhatsApp delivery used an older API version; no outage, but drifting from the pinned v25.0 and any v25-only template behaviour) · Layers: backend (`queues/workers/notifications.worker.ts`, `modules/notifications/adapters/meta-whatsapp.adapter.test.ts`, `common/notifications/whatsapp-otp-cost.ts`, `modules/ops/ops-config-contract.ts`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: revert the listed files
- Follow-up to the v25.0 upgrade (0.1.x) and multi-channel work (0.1.30–0.1.34). Operator: optionally set `META_WHATSAPP_API_VERSION` in Ops → Config to pin explicitly; otherwise the default is now v25.0.

## [0.1.34] — 2026-07-02

### Fixed
- **Type error in the 0.1.33 admin-setup OTP fan-out test.** The new test indexed `mock.calls.map((c) => c[0])` on a `vi.fn()` whose args aren't typed, so `tsc` (which includes `*.test.ts`) failed with `TS2493: Tuple type '[]' … has no element at index '0'` — caught by client `reliability-gates` Typecheck. Replaced with `toHaveBeenCalledWith('send-email' | 'send-whatsapp', …)` assertions like the sibling tests. No runtime/behaviour change; supersedes 0.1.33's sync PRs.

**Propagation:**
- Severity: LOW (test-only typecheck fix) · Layers: backend (`modules/auth/admin-invites.service.test.ts`)
- Migration: NO · Flag: none · Design impact: none · Breaking: NO
- Rollback: n/a (roll up with 0.1.33). Merge this sync PR instead of the 0.1.33 one.

## [0.1.33] — 2026-07-02

### Fixed
- **Multi-channel notification save was silently rejected with 400 (`VALIDATION_ERROR`).** The 0.1.30 multi-channel change updated the `GET /admin/settings/notifications` *response* schema to accept array-valued `primaryChannels` (`{ OrderConfirmed: ['EMAIL','WHATSAPP'] }`), but the `PATCH` *body* schema was missed — it still only allowed a single string per template. So the Admin → Settings → Notifications panel (which always PATCHes arrays) failed every save with "Please check the highlighted fields and try again", including when merely enabling WhatsApp. Fixed the update body schema to accept string OR array (`anyOf`), matching the response schema. Added route-level regression tests (array save persists as array; legacy single-string still accepted).
- **Admin setup/signup OTP was never migrated to multi-channel (overseen in 0.1.30).** `AdminInvitesService.sendSetupOtp` still resolved a single channel via the old `resolvePrimaryOtpChannel` path, so an admin completing signup only ever got their OTP on ONE channel — inconsistent with admin *login* OTP, which fans the same OTP to email **and** WhatsApp. Rewrote it to mirror `requestAdminLoginOtp`: `resolveOtpDeliveryChannels({ preferEmail: true })` (email is always a delivery floor), WhatsApp/SMS only when `OTP_WHATSAPP_ENABLED` is on AND the invitee supplied a phone, hard error only if the primary channel needs a phone the invitee lacks. Same OTP, one hash, verified identically. Added a fan-out test.

**Propagation:**
- Severity: HIGH (multi-channel notification settings were unsaveable end-to-end) · Layers: backend (`modules/settings/settings.schemas.ts`, `modules/auth/admin-invites.service.ts`, `+` tests)
- Migration: NO · Flag: `OTP_WHATSAPP_ENABLED` still gates OTP-over-WhatsApp · Design impact: none · Breaking: NO (single-string bodies still accepted)
- Rollback: revert the two source files
- Follow-up to 0.1.30 (multi-channel routing). No operator action — merchants can now save channel toggles; admin signup OTP now fans out like admin login.

## [0.1.32] — 2026-07-02

### Fixed
- **Build-cache cap was silently ineffective — `docker buildx prune` → `docker builder prune`.** `docker compose build` fills the dockerd-integrated BuildKit cache; the deploy + daily-cron cleanups were trimming it with `docker buildx prune`, which can target a different builder and leave the real cache uncapped. Result: ~18 GB of build cache accumulated on the shared host despite a "keep 3–5 GB" step, eventually filling the disk (100%). Switched both `scripts/vps-deploy.sh` (pre- and post-build) and `scripts/vps-cleanup-template.sh` (daily cron) to `docker builder prune --keep-storage`, so the cache is actually capped every deploy and every night.
- **Deploy now fails LOUDLY on low disk instead of a cryptic mid-build error.** After the pre-build reclaim, if free space on the Docker root is still under `PREBUILD_HARD_FLOOR_GB` (default 3), `vps-deploy.sh` aborts with a clear "insufficient disk / free it and re-run" message before building — no more half-written images or opaque "no space left on device" layer-extract failures.

**Propagation:**
- Severity: NORMAL (deploy reliability) · Layers: backend (`scripts/vps-deploy.sh`, `scripts/vps-cleanup-template.sh`)
- Migration: NO · Flag: `PREBUILD_MIN_FREE_GB` (default 8) + `PREBUILD_HARD_FLOOR_GB` (default 3) env · Design impact: none · Breaking: NO
- Rollback: revert the two scripts
- **Operator: (1) ensure the daily cron cleanup is installed per client — `sudo bash backend/scripts/install-vps-cleanup.sh` (writes `/etc/cron.daily/vps-cleanup-<client>`); (2) after this syncs, the next deploy's pre-build prune keeps the cache capped automatically.** Follow-up to 0.1.31 (pre-build reclaim).

## [0.1.31] — 2026-07-02

### Fixed
- **VPS deploy no longer wedges on "no space left on device".** On small/shared multi-client hosts the Docker layer extract could fail with a full disk mid-build; because the existing image/BuildKit prune only ran AFTER a successful build, a near-full disk deadlocked every subsequent deploy (build dies → cleanup never runs). Added a **pre-build reclaim** step to `scripts/vps-deploy.sh`: always prune stopped containers + dangling images + cap the BuildKit cache (keep 3 GB), trim GitHub Actions runner `_diag/*.log` (which grow unbounded on the same volume), and — when free space on the Docker root is under `PREBUILD_MIN_FREE_GB` (default 8) — hard-purge all unused images + the entire build cache. Never touches running containers, in-use images, or named volumes (Redis/Postgres data safe).

**Propagation:**
- Severity: NORMAL (deploy reliability) · Layers: backend (`scripts/vps-deploy.sh`)
- Migration: NO · Flag: `PREBUILD_MIN_FREE_GB` env (optional, default 8) · Design impact: none · Breaking: NO
- Rollback: revert the pre-build block
- **Operator (one-time, if a host is already wedged):** manually reclaim first — `docker container prune -f && docker image prune -af && docker buildx prune -af`, delete old `~/actions-runner/_diag/*.log`, then re-run the deploy; the new pre-build step keeps it clean afterward. Consider adding host swap on very small boxes.

## [0.1.30] — 2026-07-02

### Changed
- **Per-template notification routing is now MULTI-channel.** `StoreSettings.primaryNotificationChannels[template]` changed from a single channel (`'EMAIL'`) to a **set** (`['EMAIL','WHATSAPP']`) — a notification fans out to EVERY selected channel. No migration: it's a `Json` column; the service/worker normalize legacy single-string values to `[value]`, and the API accepts string OR array (`anyOf`).
  - **Order notifications:** the `send-primary` worker handler wraps its existing per-channel delivery in a `deliverOne(channel)` loop over the configured array. Single channel keeps the original retry/unrecoverable semantics; multi-channel is best-effort per channel (each already logs + alerts) so one failing channel neither blocks the others nor triggers a whole-job retry that would duplicate the ones that already sent.
  - **OTP (customer + admin):** `resolveOtpDeliveryChannels` now reads the configured channel set (∩ deliverable). **WhatsApp for OTP keeps the ops `OTP_WHATSAPP_ENABLED` kill-switch** — a merchant can select WhatsApp for OTP, but it only actually sends when ops has that flag on (paid-feature gate). Admin login OTP (`preferEmail`) always includes email when deliverable (security floor) plus any configured extras — so the same OTP goes to email **and** WhatsApp when configured + gated on. Registry now also maps **`OtpVerification` → `otp_verify`** (admin OTP over WhatsApp).
  - **Email fallback ("if WhatsApp isn't set up / is off, send to email anyway"):** the order worker filters the configured set to currently-deliverable channels and falls back to `['EMAIL']` when none can deliver, so a WhatsApp-only mapping still notifies via email when WhatsApp is off. OTP falls back to the first deliverable channel (email-first would strand phone-only signups that have no email address).
  - **WhatsApp/SMS require a phone on file:** deliverOne skips WhatsApp/SMS for any recipient without a phone number (order recipients, and admin/merchant users — admin login OTP only fans to WhatsApp when the admin has `user.phone`).
- `providerAvailability.otpWhatsappEnabled` added to `GET /admin/settings/notifications` so the panel can flag "WhatsApp OTP won't send until ops enables it".

**Propagation:**
- Severity: NORMAL (feature; multi-channel is opt-in per template, defaults unchanged = email) · Layers: backend (`queues/workers/notifications.worker.ts`, `common/notifications/otp-deliverability.ts`, `modules/auth/{otp-channel.ts,auth.service.ts}`, `modules/notifications/whatsapp-template-registry.ts`, `modules/settings/**`)
- Migration: NO (`Json` column; values normalized on read/write) · Flag: `OTP_WHATSAPP_ENABLED` still gates OTP-over-WhatsApp · Design impact: none · Breaking: NO (single-string configs still work)
- Rollback: revert the listed files (stored arrays still read fine as sets)
- Pairs with frontend-core 0.1.17 (per-template on/off channel toggles). Merchant enables channels in Admin → Settings → Notifications; each notification sends to all enabled+provisioned channels.

## [0.1.29] — 2026-07-02

### Changed
- **Core TEST files and the committed `.env.example` now sync automatically (manifest change) — no more manual hand-delivery to each client.** Root cause of the recurring "deliver the changed test file / add the env key to every client by hand" toil: `core-manifest.json` excluded `**/*.test.ts`/`*.spec.ts` and `backend/.env.*` from sync, so a core change that altered test expectations or added an env key shipped source-only and each client's CI went red until patched by hand — unworkable at 10+ clients. Now: core test files live inside the already-core paths and are no longer excluded (so `sync-core.mjs` delivers them with their source AND `check-core-drift.sh` keeps them in lockstep); `backend/.env.example` is an explicit core include. Real secret env files (`.env`, `.env.local`, `.env.*.local`) are gitignored/untracked and are never synced regardless. Client-specific tests are excluded via the client-extension paths (`src/modules/client/**/*.test.ts`, `frontend/{components/client,app/(client)}/**/*.test.*`). `check-core-purity` already skips `*.test.*`/`*.spec.*`, so template test sample data doesn't trip the brand guard. **First sync per client wholesale-aligns all test files** to bring drift green in one shot; deltas after that.
- **OTP WhatsApp template renamed `otp_verification` → `otp_verify`.** Meta enforces a 30-day cooldown on reusing a deleted template name and blocks re-registering `otp_verification` under a different category during that window, so the original name is unusable now. `otp_verify` is a fresh name that registers as Authentication immediately. Files: `whatsapp-template-registry.ts` (+ test), `adapters/meta-whatsapp.adapter.test.ts`, `docs/WHATSAPP_TEMPLATE_REGISTRY.md`.

**Propagation:**
- Severity: NORMAL (infra: sync-completeness) · Layers: backend (`core-manifest.json`, `modules/notifications/whatsapp-template-registry.ts`)
- Migration: NO · Flag: n/a (manifest) / `OTP_WHATSAPP_ENABLED` (rename, unchanged) · Design impact: none · Breaking: NO
- Rollback: restore the manifest excludes + revert the rename
- **From this release on, core test + `.env.example` changes propagate through core-sync with zero manual delivery.** Operator: create the `otp_verify` Authentication template (Copy-code button, English, sample 123456) and approve before enabling `OTP_WHATSAPP_ENABLED`.

## [0.1.28] — 2026-07-02

### Changed
- **Customer OTP WhatsApp template switched from Utility to AUTHENTICATION** (Meta rejects verification-code content in Utility — the "Category does not match" dialog forces Authentication). `CustomerOtpVerification` now resolves with `authentication: true` and a **single** param (the code); the store name is no longer a body param (Authentication templates forbid custom copy — the store name shows as the message sender). The adapter (`meta-whatsapp.adapter.ts`) now builds the Authentication send payload: the code in BOTH a `body` component param AND a `button` component (`sub_type: 'url'`, `index: 0`) that echoes it (required by Meta for auth templates). `WhatsappTemplateDescriptor`/`ResolvedWhatsappTemplate` gained an `authentication` flag; ordinary templates keep the plain body-params path. Supersedes 0.1.27's utility-template mapping. Files: `whatsapp-template-registry.ts` (+ test), `adapters/meta-whatsapp.adapter.ts` (+ test), `docs/WHATSAPP_TEMPLATE_REGISTRY.md`.

**Propagation:**
- Severity: NORMAL (feature correction, still gated by `OTP_WHATSAPP_ENABLED` OFF) · Layers: backend (`modules/notifications/whatsapp-template-registry.ts`, `modules/notifications/adapters/meta-whatsapp.adapter.ts`)
- Migration: NO · Flag: `OTP_WHATSAPP_ENABLED` (unchanged) · Design impact: none · Breaking: NO
- Rollback: revert to 0.1.27 (utility mapping) — but that template will not get approved by Meta
- **Operator: create the `otp_verification` template with category AUTHENTICATION (Copy-code button, English, sample code 123456) and wait for Approved before enabling `OTP_WHATSAPP_ENABLED`.** Deliver the changed `whatsapp-template-registry.test.ts` + `meta-whatsapp.adapter.test.ts` to clients (excluded from core sync).

## [0.1.27] — 2026-07-02

### Added
- **WhatsApp OTP template wired into the registry** — `CustomerOtpVerification` now maps to the Meta **Utility** template `otp_verification` with positional params `[otp, storeName]` (`{{1}}` = code, `{{2}}` = store name, bolded via `*{{2}}*` in the body). This is the piece that makes `OTP_WHATSAPP_ENABLED=true` actually deliver: before this the customer OTP template was unmapped and fell through to the legacy raw-name path (Meta 132001). No special authentication-template payload needed — it's an ordinary body-params utility template, so the existing adapter path handles it. Approved body: *"Your verification code is {{1}}. Use this code to log in or sign up with \*{{2}}\*. For your security, do not share this code."* (reworded from a variable-leading form because Meta forbids a body starting/ending with a variable). Files: `whatsapp-template-registry.ts` (+ test), `docs/WHATSAPP_TEMPLATE_REGISTRY.md`.

**Propagation:**
- Severity: NORMAL (feature completion, still gated by `OTP_WHATSAPP_ENABLED` OFF) · Layers: backend (`modules/notifications/whatsapp-template-registry.ts`)
- Migration: NO · Flag: `OTP_WHATSAPP_ENABLED` (unchanged) · Design impact: none · Breaking: NO
- Rollback: revert the registry entry (customer OTP falls back to unmapped)
- **Operator: create the `otp_verification` Utility template in WhatsApp Manager (exact name + body + `{{1}}`/`{{2}}` samples) and wait for Approved BEFORE enabling `OTP_WHATSAPP_ENABLED`.** Deliver the changed `whatsapp-template-registry.test.ts` to clients alongside the source (excluded from core sync).

## [0.1.26] — 2026-07-02

### Added
- **OTP-over-WhatsApp (opt-in) + Ops cost meter.** Two new DB-overlay Ops config keys in the `notifications` domain: `OTP_WHATSAPP_ENABLED` (default `false`) and `WHATSAPP_OTP_COST_PAISE` (default `14`). When `OTP_WHATSAPP_ENABLED=true` **and** WhatsApp is deliverable, customer signup/login OTP (`CustomerOtpVerification`) is now sent to WhatsApp **in addition to** the primary channel (usually email) — same OTP, one hash, verified unchanged. New `resolveOtpDeliveryChannels()` (`common/notifications/otp-deliverability.ts`) returns the de-duplicated channel set; `auth.service.sendOtp()` loops over it. Admin login OTP is intentionally unchanged (email-based). New read-only Ops endpoint `GET /api/v1/ops/notifications/whatsapp-otp-cost` (`ops:read`) returns a cost estimate (all-time + current calendar-month cycle) computed from `NotificationLog` WhatsApp OTP sends × the configured per-message rate — surfaced as a small card on the Ops → Config page (frontend-core).
- Meta Graph API default bumped `v21.0` → **`v25.0`** (`meta-whatsapp.adapter.ts` default + `META_WHATSAPP_API_VERSION` fallback in `notification-provider.ts`).

### Notes
- **Not yet wired:** actual WhatsApp OTP delivery needs an approved Meta **AUTHENTICATION** template mapped as `CustomerOtpVerification` in `whatsapp-template-registry.ts` (a utility template cannot carry an OTP). Until that lands, turning the toggle on will enqueue a WhatsApp job that Meta rejects (email still sends). Auth-template support + forgot-password-over-WhatsApp are a follow-up.

**Propagation:**
- Severity: NORMAL (feature, OFF by default) · Layers: backend (`common/notifications/otp-deliverability.ts`, `common/notifications/notification-runtime-config.ts`, `common/notifications/whatsapp-otp-cost.ts` [new], `modules/auth/auth.service.ts`, `modules/ops/{ops-config-contract.ts,ops.routes.ts}`, `common/auth/admin-endpoint-policy-registry.ts`, `scripts/env-runtime-contract.js`, `.env.example`, adapters) + frontend (`lib/ops-client-api.ts`, `components/ops/OpsConfigPagePanel.tsx`)
- Migration: NO · Flag: `OTP_WHATSAPP_ENABLED` (DB-overlay, default off) · Design impact: none · Breaking: NO
- Rollback: revert the listed files; the two Ops keys become inert
- Pairs with frontend-core (Ops cost card). **Operator: create a WhatsApp AUTHENTICATION template before enabling the toggle; set `WHATSAPP_OTP_COST_PAISE` to your BSP's per-message rate for an accurate estimate.**

## [0.1.25] — 2026-07-02

### Fixed
- **Serial VPS build: list the buildable services explicitly (`backend workers`) instead of `docker compose config --services`.** Refines 0.1.24. `config --services` also returns image-only services (`redis`; `postgres` is profiled out), and `docker compose build redis` on an image-only service could abort the deploy under `set -e`. The two `build:` services are backend + workers, so name them directly — matches exactly what the original parallel `docker compose build` produced, with zero chance of an image-only service failing the loop.

**Propagation:**
- Severity: NORMAL (deploy reliability) · Layers: backend (`scripts/vps-deploy.sh`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the hunk (returns to 0.1.24 behavior)

## [0.1.24] — 2026-07-02

### Fixed
- **VPS deploy OOM-killed the Docker build on small/shared hosts (`npm run build` exit 255 ~2-3 min in).** `vps-deploy.sh` ran `docker compose build` with no service arg, which builds every service **in parallel** — so the backend and workers images each ran a memory-heavy `tsc`/esbuild compile at the same time and exhausted RAM (fatal on the shared Hetzner box where two clients also co-build). Now builds services **one at a time** (loop over `docker compose config --services`), roughly halving peak build memory; shared base layers stay cached so the second build is still fast. Image-only services (postgres/redis) are skipped automatically. Same commit built fine in CI and on the uncontended client — this is purely a build-time memory fix.

**Propagation:**
- Severity: NORMAL (deploy reliability) · Layers: backend (`scripts/vps-deploy.sh`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the one hunk
- Also recommended (VPS-side, not code): add swap on the host to absorb cross-client build spikes.

## [0.1.23] — 2026-07-01

### Changed
- **Storefront reviews are now a merchant toggle in the admin UI, not the `FEATURE_REVIEWS_ENABLED` env flag.** New `StoreSettings.reviewsEnabled` column (migration `20260701140000_add_store_settings_reviews_enabled`, additive, default `false`) + `isStorefrontReviewsEnabled(prisma)` helper (`common/reviews/reviews-feature.ts`, mirrors `isStorefrontCouponsEnabled`). All storefront review gating — product rating aggregates, PDP reviews include, `POST /reviews`, `/reviews/product`, `/reviews/recent`, `/reviews/eligible` — now reads the DB toggle instead of `featureFlags.reviews`. Exposed + writable via the existing `GET`/`PATCH /admin/settings/cod` (added `reviewsEnabled`), surfaced in the store config `reviewsEnabled`. Admin moderation endpoints are intentionally NOT gated (moderators work even when the storefront toggle is off). Merchants flip reviews on/off from Admin → Settings with no redeploy.

**Propagation:**
- Severity: NORMAL · Layers: backend (`prisma/schema.prisma` + migration, `common/reviews/reviews-feature.ts` [new], `modules/products/products.service.ts`, `modules/reviews/reviews.service.ts`, `modules/settings/settings.{service,schemas}.ts`)
- Migration: **YES** — `prisma migrate deploy` adds `StoreSettings.reviewsEnabled BOOLEAN NOT NULL DEFAULT false`. Run `prisma generate` after. · Flag: replaced by DB toggle (env `FEATURE_REVIEWS_ENABLED` no longer gates storefront reviews) · Design impact: none · Breaking: NO (default off preserves current behavior)
- Rollback: revert the listed files + drop the column
- Pairs with frontend-core 0.1.14 (admin toggle). **Operator: enable reviews in Admin → Settings (COD & Sign-up) → "Enable Customer Reviews" — no env change / redeploy needed.**

## [0.1.22] — 2026-07-01

### Added
- **Product review aggregates + write-review eligibility (full reviews feature).** Storefront product **list and detail** now return `rating` (avg, 1 dp) + `reviewCount` from approved reviews, so product cards and the PDP header can show stars without fetching every review — computed via a single batched `review.groupBy` for the list page (resilient: a review-aggregate error degrades to no-stars, never breaks the catalogue) and from the approved-reviews set on detail. New customer endpoint `GET /api/v1/reviews/eligible?orderId=` returns the distinct, active, not-already-reviewed products from one of the caller's **DELIVERED** orders — drives the storefront "write a review" UI (the existing `POST /reviews` verified-purchase create was already present but had no UI). All gated by the existing `FEATURE_REVIEWS_ENABLED` flag; aggregates are 0/0 and the endpoint returns `[]` when off.

**Propagation:**
- Severity: NORMAL (new feature) · Layers: backend (`modules/products/products.{service,schemas}.ts`, `modules/reviews/reviews.{service,schemas,routes}.ts`)
- Migration: NO (uses existing `Review` model) · Flag: `FEATURE_REVIEWS_ENABLED` (OFF by default; set `true` + restart API/workers to activate) · Design impact: none · Breaking: NO
- Rollback: revert the listed files
- Pairs with frontend-core 0.1.13 (ProductCard stars + order-page write-review UI). Operator: enable `FEATURE_REVIEWS_ENABLED` per client that wants reviews.

## [0.1.21] — 2026-07-01

### Fixed
- **Guest cart: blank `cart_session` cookie could collide all guests onto one shared cart.** Follow-up to 0.1.20. `resolveOrCreateCart` guarded the new-cart token with `sessionToken ?? randomUUID()`, but `??` only catches null/undefined — an empty/whitespace token (e.g. an empty `cart_session=` cookie) passed through and was stored as `sessionToken: ''`, so every blank-cookie guest resolved to the same `''` cart row (cross-guest cart bleed). The earlier lookup used a truthy check, so the two branches disagreed on what counts as a token. Now the token is normalized once (`sessionToken?.trim() || undefined`) and that single value is reused for both the `findUnique` lookup and the `upsert` key; blank/whitespace tokens fall back to a fresh UUID instead of `''`.

**Propagation:**
- Severity: NORMAL (guest cart correctness / isolation) · Layers: backend (`modules/cart/cart.service.ts`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the listed file
- Pairs with / hardens 0.1.20.

## [0.1.20] — 2026-07-01

### Fixed
- **Guest carts never persisted (and post-login merge always found nothing).** `CartService.resolveOrCreateCart` created a new guest cart with a **fresh random `sessionToken`** instead of the token the route supplies (the value it writes back to the `cart_session` cookie). So on every first-touch the cookie token never matched any cart row: each request minted a new empty cart, items added as a guest vanished on the next read, the guest cart always appeared empty, and `POST /cart/merge` found no guest cart to merge. Fixed by keying the created cart to the supplied `sessionToken` (`sessionToken ?? randomUUID()`), and switching the create to an `upsert` on `sessionToken` so the first-touch path is race-safe when two concurrent requests share a freshly-issued token. Verified live against prod (same cookie token now returns a stable cart that accumulates items). The merge path was already additive (`existing.quantity + guestItem.quantity`) and deletes the guest cart afterward — it simply never had a guest cart to find before this fix.

**Propagation:**
- Severity: HIGH (guest cart + guest→account merge were completely non-functional) · Layers: backend (`modules/cart/cart.service.ts`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the one method change
- Regression test: `modules/cart/cart.service.guest-session.test.ts` (asserts the created guest cart uses the supplied token).

## [0.1.19] — 2026-06-30

### Added
- **WhatsApp template registry — outbound WhatsApp notifications now actually match approved Meta templates.** Previously the Meta adapter sent the internal PascalCase template name (e.g. `OrderShipped`) straight to the Cloud API and built body parameters by **alphabetically sorting** the data keys. Both are wrong for Meta: template names must be lowercase+underscores (mismatch → Meta error 132001 "template does not exist") and body params are **positional** (`{{1}}..{{n}}`) so order/count must match the approved template (mismatch → error 132000). New `modules/notifications/whatsapp-template-registry.ts` maps each internal template → `{ metaName, language, ordered params }` and the adapter now builds the payload from it; `storeName` is injected at both worker send sites exactly like the SMS path (`WhatsappTemplateRegistry.composeTemplateData`). Mapped templates: `OrderConfirmed→order_confirmed`, `OrderShipped→order_shipped`, `OutForDelivery→out_for_delivery`, `OrderDelivered→order_delivered`, `OrderCancelled→order_cancelled`, `PaymentFailed→payment_failed` (all language `en`, UTILITY category). Unmapped templates fall back to the legacy raw-name behavior (no regression). The merchant must create the matching templates in WhatsApp Manager — canonical bodies + sample values in `docs/WHATSAPP_TEMPLATE_REGISTRY.md`.

**Propagation:**
- Severity: NORMAL (WhatsApp notifications were non-functional before this) · Layers: backend (`modules/notifications/whatsapp-template-registry.ts` [new], `modules/notifications/adapters/meta-whatsapp.adapter.ts`, `queues/workers/notifications.worker.ts`, `docs/WHATSAPP_TEMPLATE_REGISTRY.md` [new])
- Migration: NO · Flag: gated by existing `NOTIFY_WHATSAPP_ENABLED` (OFF by default) · Design impact: none · Breaking: NO
- Rollback: revert the listed files
- **Operator action required (per client that enables WhatsApp):** create the 6 UTILITY templates in WhatsApp Manager with the exact names/params/language above and wait for Meta approval before routing any template to the WHATSAPP primary channel. To send a template over WhatsApp, set its entry in the notifications `primaryChannels` config to `WHATSAPP`.

## [0.1.18] — 2026-06-30

### Fixed
- **Register the new variant-reorder endpoint in the admin policy registry.** `admin-endpoint-policy-registry.ts` was missing the mapping for `PATCH /api/v1/admin/products/:id/variants/reorder` (added in 0.1.17), so `assertAdminPolicyRegistryIntegrity()` (and its unit test) failed with *"Missing endpoint policy mapping …"*. Added the entry (`products:write`, layer A). No behavior change — the route was already permission-guarded; this just satisfies the registry-completeness invariant.

**Propagation:**
- Severity: NORMAL (CI gate / follow-up to 0.1.17) · Layers: backend (`common/auth/admin-endpoint-policy-registry.ts`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the one line

## [0.1.17] — 2026-06-30

### Added
- **Manual variant ordering (drag-and-drop).** New `ProductVariant.sortOrder` column + `PATCH /admin/products/:id/variants/reorder` (`{ variantIds: [...] }`, `products:write`) which sets each variant's `sortOrder` to its position. All variant reads (admin editor, product detail, product cards / listings) now order by `[{ sortOrder: 'asc' }, { price: 'asc' }]` instead of price only, so the admin-chosen order is what customers see. New variants append to the end; `adminReorderProductVariants` validates the payload lists every variant of the product exactly once.

**Propagation:**
- Severity: NORMAL (new feature) · Layers: backend (`prisma/schema.prisma`, `modules/products/products.{service,schemas,routes}.ts`)
- Migration: **YES** — `20260630120000_add_variant_sort_order` adds `sortOrder INT NOT NULL DEFAULT 0` and **backfills each product's variants by current price order** (so existing catalogs look unchanged until reordered) + adds a `(productId, sortOrder)` index. Run `prisma migrate deploy` + `prisma generate`.
- Flag: n/a (additive; default order = old price order until an admin drags) · Design impact: none · Breaking: NO
- Rollback: revert the listed files + drop the column/migration
- Pairs with frontend-core 0.1.12 (drag-and-drop UI).

## [0.1.16] — 2026-06-30

### Fixed
- **`sync-core.mjs` no longer breaks the core-sync PR on a CHANGELOG conflict.** The 3-way `applyDelta([changelog])` reliably conflicted (clients diverge from the core changelog) and left `backend/CHANGELOG.md` **unmerged in the index**, which failed the workflow's `git checkout -B` with *"you need to resolve your current index first / backend/CHANGELOG.md: needs merge"*. The CHANGELOG is append-only, core-owned documentation, so the sync now takes it **wholesale from the tag** (`git checkout <tag> -- <changelog>`) instead of 3-way-merging it — never conflicts.

**Propagation:**
- Severity: NORMAL (CI/automation reliability) · Layers: backend (`backend/scripts/sync-core.mjs`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the script change
- Note: clients pick this up on their next sync; existing failed core-sync runs go green on re-run (downgrade guard no-ops once the client is already at the tag).

## [0.1.15] — 2026-06-30

### Fixed
- **"Compare-at price must be greater than the price" error when the field is empty (legacy `0` data).** The pre-0.1.14 bug wrote `compareAtPrice = 0` (`Math.floor(null)`) onto variants. After 0.1.14 those stored zeros made every edit-save fail: the form re-sent `0`, and `assertValidCompareAtPrice` rejected it (`0 <= price`). Now `compareAtPrice <= 0` is treated as **"none"** everywhere: `assertValidCompareAtPrice` ignores `<= 0`, and create/update **normalize `<= 0 → null`** so the stale `0` is cleaned on the next save. A genuine positive compare-at price below the selling price is still rejected.

**Propagation:**
- Severity: NORMAL (unblocks product editing on affected catalogs) · Layers: backend (`modules/products/products.service.ts`)
- Migration: NO (self-heals — zeros are rewritten to null on save) · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the service change
- Pairs with frontend-core 0.1.11 (form shows `0` as empty and never re-sends it).

## [0.1.14] — 2026-06-29

### Fixed
- **`compareAtPrice` is now truly optional and clearable (was effectively mandatory on edit).** The admin edit form sends `compareAtPrice: null` when the field is blank, but the variant schema only allowed an integer → schema rejected it as "must be integer", and `assertValidCompareAtPrice(price, null)` also threw "must be greater than price" (since `null <= price`). Net effect: you couldn't save a product/variant edit without entering a valid compare-at price. Now: the variant `compareAtPrice` schema accepts `integer | null`; `assertValidCompareAtPrice` ignores `null`/`undefined` and only validates a positive value (`> price`); and the create/update write-sites map `null → null` (clears the column) instead of `Math.floor(null) → 0`. Error message reworded to "Compare-at price must be greater than the price".

**Propagation:**
- Severity: NORMAL (admin UX bug fix) · Layers: backend (`modules/products/products.schemas.ts`, `products.service.ts`, `products.types.ts`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO (additive — `null` now accepted where it was rejected)
- Rollback: revert the three files
- Pairs with frontend-core 0.1.9 (Compare-at-Price marked optional; `weightGrams→weight` add-variant fix; store-address always editable).

## [0.1.13] — 2026-06-28

### Added
- **Per-variant `keepUpright` packing constraint.** New `ProductVariant.keepUpright` boolean (default `false`) for fragile / "this side up" / liquid items. When set, the cartonization packer only rotates the item about its vertical axis (its configured height stays the height) so the computed box reflects how the parcel actually ships. Wired through products schemas/types/service (create + single variant create/update), the admin product editor (checkbox on add + edit rows and the primary-variant card), the shipping worker, and the cart chargeable-weight quote.
- **Recommended packing box on the admin order detail** (`GET /admin/orders/:id` → `packingBox`). `adminGetOrderById` now runs the live `cartonize` engine over the order's variant dimensions + configured box presets and returns the exact L×W×H + weight + source/boxName used to rate the order, so the merchant sees which carton to pack into. Optional field (only on the detail route; other order responses omit it).

### Changed
- **Cartonization model is now stable flat-stacking instead of pure min-volume.** `computeBoundingBox` pre-orients every free item to its stable flat orientation (largest face down, smallest dimension vertical) and packs with vertical-axis rotation only. This fixes a latent **under-billing** risk where the old min-volume search could stand a large item on its end to find an unrealistically tight "thin column" box (smaller than the parcel the merchant actually ships). Candidate footprints now also include the actual item dimensions, and ties are broken by **smallest footprint then smallest longest side**, so the packer finds the realistic stacked box for the common "large item fills the floor, smaller items stack on top" pack (e.g. base 15×10×4 + two 10×5×2 → exactly 15×10×6, not the equal-volume 15×15×4; base 38×25×10 + two 25×13×5 → 38×25×15).
- **Default safety padding reduced from +2 cm to +1 cm** per dimension (`DEFAULT_PACKING_PADDING_CM`), better matching tight-packing merchants while still never undersizing.

**Propagation:**
- Severity: NORMAL (shipping accuracy + new optional fields) · Layers: backend (`common/shipping/cartonize.ts`, `chargeable-weight.ts`, `queues/workers/shipping.worker.ts`, `modules/products/products.{schemas,types,service}.ts`, `modules/cart/cart.service.ts`, `modules/orders/orders.{service,schemas}.ts`, `prisma/schema.prisma`)
- Migration: **YES** — `20260628120000_add_variant_keep_upright` adds `ProductVariant.keepUpright BOOLEAN NOT NULL DEFAULT false` (non-breaking; backfills `false`). Run `prisma migrate deploy` + `prisma generate` on each client.
- Flag: n/a (additive; defaults to old free-rotation behavior when `keepUpright=false`) · Design impact: none · Breaking: NO
- Rollback: revert the listed files + the migration (drop the column).
- Ops note: pairs with frontend-core 0.1.8 (admin editor keepUpright checkbox). Padding change slightly lowers computed box sizes — re-quotes remain quote==billed.

## [0.1.12] — 2026-06-22

### Added
- **Store identity/contact in the public store config.** `GET /store/config` (`getPublicStoreConfig`) now returns `storeName`, `storeAddress` (from `StoreSettings.sellerAddress`), `storeState`, `contactEmail`, `contactPhone` so the storefront can render a merchant-managed address/contact (footer, contact surfaces) without admin auth. All merchant-editable in Admin → Settings → Store; no schema change (reuses existing fields).

**Propagation:**
- Severity: NORMAL (additive public-config fields) · Layers: backend (`modules/settings/settings.service.ts`, `settings.schemas.ts`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO (purely additive)
- Rollback: revert the two settings files
- Ops note: pairs with frontend-core 0.1.7 (footer reads these). Address shown = `StoreSettings.sellerAddress`.


## [0.1.11] — 2026-06-22

### Removed
- **Dead `selectBestFitBox`** (volume-only box picker) deleted from `common/shipping/select-box-preset.ts` — superseded by the 3D `cartonize` engine (0.1.9). `parseBoxPresets` + the `BoxPreset` type remain (used by cart/worker/settings). Its volume-only tests were dropped; 3D box selection is covered by `cartonize.test.ts`.

### Changed
- **`shiprocket.adapter.ts`**: clarified the `15×15×10` dimension fallback is a last-resort guard only (the AWB worker always passes cartonized dimensions now).
- **Docs**: integration guide §6.0 documents shipping cartonization (variant dims → box presets / bounding box → volumetric billing; quote == billed).

**Propagation:**
- Severity: LOW (dead-code removal + comments/docs; no behavior change) · Layers: backend (`common/shipping/select-box-preset.ts`, `modules/shipping/adapters/shiprocket.adapter.ts`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO (no remaining callers of `selectBestFitBox`)
- Rollback: restore the function

## [0.1.10] — 2026-06-22

### Added
- **`core-manifest.json`**: `backend/queues/**` added to `backendCore.include`. The BullMQ workers/queues are shared core but were never core-synced — so the 0.1.9 cartonization wiring in `queues/workers/shipping.worker.ts` could not propagate. Now they're in scope (clients verified identical to template before enabling, zero drift). This + the 0.1.9 `components/admin/**` inclusion close the two remaining "core code that wasn't core-synced" gaps.

**Propagation:**
- Severity: NORMAL (manifest scope only) · Layers: `core-manifest.json` + `backend/queues/**` now in scope
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the manifest include line
- Ops note: because `queues/**` and `components/admin/**` were newly added to scope, the 0.1.9→0.1.10 worker + admin-editor files were delivered to existing clients by a one-time deterministic `git checkout <tag> -- <file>` (version-delta sync can't retroactively pull files for a path that wasn't in the client's manifest when the change shipped). Future changes in these paths propagate normally.

## [0.1.9] — 2026-06-22

### Added
- **Multi-item box cartonization** (`src/common/shipping/cartonize.ts`) — computes the ACTUAL shipping box for an order so the dimensions sent to Shiprocket/Delhivery match the parcel couriers bill on (volumetric weight = L×W×H ÷ 5000). A conservative 3D Extreme-Point first-fit-decreasing packer (never undersizes): uses the smallest Ops **catalog box** the items physically fit into, else a **computed bounding box**, then adds +2 cm safety padding. Returns L×W×H + total weight.
- **`core-manifest.json`**: `frontend/components/admin/**` added to `frontendCore.include` so the admin console is now core-synced (it was the only admin path missing — `app/(admin)` pages, `actions/`, `hooks/` were already core). Verified both clients' admin was already identical to template (zero divergence) before enabling.

### Changed
- **AWB worker** (`queues/workers/shipping.worker.ts`) now sends cartonized dimensions on every shipment (was: volume-only best-fit that only set dims when presets existed, else the adapter's `15×15×10` default).
- **`chargeable-weight.ts`** routes through the same `cartonize` engine, so the cart rate quote's volumetric weight equals what the courier later bills (quote == billed).

**Propagation:**
- Severity: NORMAL (shipping accuracy + manifest scope; no breaking API change)
- Layers: backend (`common/shipping/cartonize.ts` [new], `chargeable-weight.ts`, `queues/workers/shipping.worker.ts`), `core-manifest.json`
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the three shipping files + the manifest include line
- Ops note: per-variant box dimensions (length/width/height) drive accuracy — ensure variants have them set (now fully editable in the admin product editor, frontend-core 0.1.5). Optional: configure standard carton sizes as box presets in Ops to switch to catalog cartonization.

## [0.1.8] — 2026-06-22

### Added
- **Client extension layer for frontend components.** `core-manifest.json` now excludes `frontend/components/client/**` — the canonical home for per-client component variants (alongside the existing `frontend/app/(client)/**` for pages and `backend/src/modules/client/**` for backend). Client-only UI that previously had to live in core paths (`components/cart`, `components/layout`, …) now has a non-core home and won't trip the drift gate.

### Changed
- **`check-core-drift.sh` failure message** now spells out the full client extension layer (pages → `app/(client)/**`, components → `components/client/**`, backend → `src/modules/client/**`) so the fix path is obvious when the gate fires.

**Propagation:**
- Severity: NORMAL (manifest/tooling; no runtime/API change)
- Layers: `core-manifest.json` [core], `backend/scripts/check-core-drift.sh` [core]
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the manifest exclude + script message
- Ops note: existing clients that built client-only UI into core paths should move it to `components/client/**` / `app/(client)/**` (URLs unchanged for route-group page moves). See guide §1.1.

## [0.1.7] — 2026-06-22

### Fixed
- **`check-core-drift.sh` false positives across layers.** The gate built one combined backend+frontend pathspec and diffed it against *each* tag. Since tags are full-repo snapshots, that cross-checked frontend files against the backend tag (and vice-versa) → spurious "drift" whenever backend and frontend are pinned to different commits (e.g. backend 0.1.6 / frontend 0.1.4). Now each layer is diffed against **its own** tag (`backendCore`→`backend-core-v*`, `frontendCore`→`frontend-core-v*`). Verified green on raghava at 0.1.6/0.1.4.

**Propagation:**
- Severity: NORMAL (gate correctness; no runtime/API change)
- Layers: backend (`scripts/check-core-drift.sh`)
- Migration: NO · Flag: n/a · Design impact: none · Breaking: NO
- Rollback: revert the script
- Ops note: re-enable the gate per client with Variable `CORE_DRIFT_ENABLED=true` once this lands.

## [0.1.6] — 2026-06-22

> Note: tags `0.1.3`–`0.1.5` were cut without CHANGELOG/`package.json`/`PLATFORM_VERSION` bumps on main; this entry realigns those markers and supersedes the `sync-core.mjs` engine introduced in `0.1.2`.

### Changed
- **`backend/scripts/sync-core.mjs` rewritten as a cruft/copier-style THREE-WAY MERGE engine.** Instead of `git checkout <tag> -- <paths>` (a wholesale overwrite that silently discarded client-local edits and could regress markers), it now applies the **delta** between the client's currently-pinned core tag and the requested tag via `git apply --3way`. Result: client-local edits to unrelated lines survive; only genuine overlaps produce conflict markers (which fail CI → resolved in the PR); **file deletions and renames between versions are now applied** (the old engine could not); `PLATFORM_VERSION` only ever advances (downgrade guard); first-time syncs (no baseline tag) fall back to wholesale checkout.
- **`backend/scripts/check-core-drift.sh` is now a true HARD GATE.** Adds `CORE_DRIFT_STRICT=true` mode (CI): a missing prerequisite (jq / `template` remote / pinned tag) becomes a build FAILURE instead of a silent skip; local dev still skips cleanly. Also now actually honors `approved-divergence` (previously read but unused — those paths are excluded from the gate).

### Added
- **`.github/workflows/core-drift.yml`** (infra, per-client) — runs the strict drift gate on every PR/push: wires the template remote + jq and fails the build on unsanctioned core drift. Self-guards to client repos (inert where `TEMPLATE_REPO` var is unset); opt-out via repo Variable `CORE_DRIFT_ENABLED=false`.
- **`.github/workflows/core-sync.yml`** (infra, per-client) hardened: gates on OPEN PRs only (a closed/merged PR no longer blocks a fresh one); always regenerates the branch from current main (strictly-ahead → clean FF, no stale merge); never reopens (avoids head-desync); sets `delete_branch_on_merge` best-effort; labels PRs `core-sync` / `has-conflicts` and surfaces conflict files in the body.

**Propagation:**
- Severity: NORMAL (process/tooling hardening; no runtime/API change)
- Layers: backend (`scripts/sync-core.mjs`, `scripts/check-core-drift.sh`) [core-synced] · workflows `core-sync.yml`+`core-drift.yml` [infra, copy per repo]
- Migration: NO
- Flag: n/a (gate opt-out via `CORE_DRIFT_ENABLED=false`)
- Design impact: none
- Breaking: NO — but after adopting, clients MUST keep core files identical to the pinned tag (the new gate enforces it); pre-existing drift must be upstreamed or recorded as `approved-divergence` before the gate goes green
- Rollback: revert the two scripts + remove `core-drift.yml`
- Ops note: workflows are infra (not core-synced) — copy `core-sync.yml`+`core-drift.yml` into each client once. The engine (`sync-core.mjs`, `check-core-drift.sh`) propagates via the normal core sync.

## [0.1.2] — 2026-06-21

### Added
- **`backend/scripts/sync-core.mjs`** — core-sync engine: pulls core files for a release tag into a client (`git checkout <tag> -- <core paths>`, design/client/approved-divergence excluded), refreshes the layer CHANGELOG, bumps `PLATFORM_VERSION`. Exposed as `npm run sync:core`.

### Changed
- **`check-core-drift.sh` / `check-token-contract.sh`** now skip cleanly (exit 0) when there is no `template` remote or `jq` is absent, and are wired into `ci:reliability-gates` — so CI stays green everywhere and the gates self-activate where the prerequisites exist.

**Propagation:**
- Severity: NORMAL
- Layers: backend (`scripts/sync-core.mjs` [new], `scripts/check-core-drift.sh`, `scripts/check-token-contract.sh`, `package.json` scripts)
- Migration: NO
- Flag: n/a
- Design impact: none
- Breaking: NO
- Rollback: revert the scripts; remove the `sync:core` alias
- Ops note: the `release-train.yml` (template) + `core-sync.yml` (client) workflows are infra, bootstrapped per repo (not auto-synced). Install `jq` on the runner to activate the gates.

## [0.1.1] — 2026-06-20

### Fixed
- **Guest cart lost in production (vanished on refresh/navigation + post-login merge found nothing):** the `cart_session` cookie was issued `SameSite=Strict` and cart responses carried no `Cache-Control`. Two compounding causes:
  1. **`SameSite=Strict`** is the wrong policy for a guest cart session — it is dropped on top-level navigations (external-link arrivals, payment/redirect returns, the login→checkout round-trip), orphaning the guest cart and leaving the post-login `POST /cart/merge` with no guest session to merge. Now `SameSite=Lax` (same-origin XHR unaffected).
  2. **No `Cache-Control` on cart responses** — behind a CDN/edge (Cloudflare) a GET cart response could be cached and have its `Set-Cookie` stripped, serving a stale/empty cart to all guests and dropping the session (prod-only, no edge locally). Now every cart route sends `Cache-Control: no-store`.
  Cookie logic extracted to a tested `cart-cookies.ts` helper that also makes `Secure` environment-aware (omitted in dev/test for local http), mirroring `auth-cookies.ts`.

**Propagation:**
- Severity: NORMAL
- Layers: backend (`src/modules/cart/cart-cookies.ts` [new] + test · `src/modules/cart/cart.routes.ts`)
- Migration: NO
- Flag: n/a
- Design impact: none
- Breaking: NO
- Rollback: revert the cart cookie helper + routes change (restores `SameSite=Strict` and drops `no-store`)
- Ops note: no infra change required — `no-store` is sent by the origin; if a Cloudflare Cache Rule force-caches `/api/v1/cart*`, exclude it so origin `Cache-Control` is honoured

- **Product image upload reliability (three independent bugs that compounded into intermittent 400/500/"sometimes uploads but errors"):**
  1. **Response serialization 500** — the `/admin/products/:id/images/upload` handler returned the raw Prisma row (with `createdAt`/`updatedAt`); the `oneOf` response schema (`additionalProperties:false`) made `fast-json-stringify` throw `"The value of '#' does not match schema definition"` → 500 **after** the image was already saved to R2 + DB (hence "uploaded but errored"). Now maps to the declared DTO shape.
  2. **Declared-MIME false rejection** — uploads 400'd with `"Image content does not match declared file type"` when the browser/OS MIME differed from the actual bytes (renamed files, non-standard `image/jpg` vs `image/jpeg`, phone exports). The magic-byte–detected type is now authoritative; the untrusted declared MIME is ignored for acceptance (storage already used the detected type). Only true JPEG/PNG/WebP/GIF accepted — security preserved.
  3. **Nginx upload path** — `auth_request` (maintenance gate) on `/api/v1/admin/` buffered the whole multipart body before the subrequest and 500'd on larger images (the POST never reached the backend). Added a dedicated `^/api/v1/admin/.+/images/upload$` location that skips the gate and streams the body (`proxy_request_buffering off`).

**Propagation:**
- Severity: NORMAL
- Layers: backend (`src/modules/products/products.routes.ts`, `src/modules/media/product-media.validation.ts` + test) · infra (`nginx/client.conf.template`)
- Migration: NO
- Flag: n/a
- Design impact: none
- Breaking: NO
- Rollback: revert the three changes; for nginx, remove the upload `location` block and re-render
- Ops note: the nginx change must be applied to each client's live `/etc/nginx/sites-available/<domain>` (re-render from template or hand-insert) + `nginx -t && systemctl reload nginx`

---

## [0.1.0] — 2026-06-19
Baseline. First versioned backend core (raghava-organics + sbgs in production).

**Propagation:**
- Severity: NORMAL
- Layers: backend (full baseline)
- Migration: baseline schema (`prisma migrate deploy`)
- Flag: n/a (baseline feature set governed by existing `FEATURE_*` + Ops config)
- Design impact: none
- Breaking: n/a (baseline)
- Rollback: n/a (baseline)

<!--
TEMPLATE — copy for each new entry:

## [X.Y.Z] — YYYY-MM-DD
### Added | Changed | Fixed | Security | Removed
- <one-line summary of the change>

**Propagation:**
- Severity: NORMAL | SECURITY | CRITICAL
- Layers: backend(routes/service/migration) · docs(<which>)
- Migration: NO | YES → `npx prisma migrate deploy` (expand-contract, additive-first)
- Flag: <FLAG_NAME> (default OFF — enable per client via Ops) | n/a
- Design impact: none | requires frontend-core >= A.B.C
- Breaking: NO | YES (<what breaks + upgrade note>)
- Rollback: <down-migration available? revert to tag vX.Y.Z>
-->
