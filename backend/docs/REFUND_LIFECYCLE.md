# Refund Lifecycle (Razorpay and cash on delivery)

> Canonical reference for how a prepaid refund moves from "order cancelled" to "money back with the customer", how failures are retried, and what the merchant sees. **Since backend-core / frontend-core 0.4.0 (2026-10-21).** Earlier behaviour is described under [History](#history-why-this-exists) so old order timelines make sense.

## 1. The money problem this solves

Razorpay pays refunds out of the merchant's **Razorpay balance** (captured money that has not yet been settled to the bank). It does **not** pull money back from the bank account.

Razorpay settles captured payments to the bank on a T+N schedule (typically ~2 working days). An order cancelled **after** settlement (courier cancels, customer cancels a slow order, admin cancels) can therefore hit a balance that is too low, and Razorpay **refuses** the refund (4xx, e.g. *"Your account does not have enough balance to carry out the refund operation."*).

That is a business answer, not an outage. The balance recovers when:
- new payments are captured, or
- the owner adds funds in the Razorpay Dashboard.

The customer is still owed the money in every case. The platform's job is to **never drop it silently**: keep retrying, show the merchant it is owed and why, and let them retry once they have topped up.

## 2. Flow

```
cancel (admin / customer / courier webhook / manual courier sync)
  └─ enqueue  refunds:initiate-razorpay-refund   (outbox → BullMQ)
       └─ refunds worker
            ├─ CAS gate: reserve amount  (payment.refundPendingAmountPaise += amount)
            │     only if payment CAPTURED/PARTIALLY_REFUNDED and refundable balance > 0;
            │     a job with recordedOwed also never reserves more than refundOwedPaise − pending;
            │     the same transaction records which job holds the amount (see §3)
            ├─ POST Razorpay /payments/:id/refund
            │     ├─ accepted → history "Refund sent to provider (N paise) — ref rfnd_…"
            │     │              … later webhook refund.processed → payment REFUNDED, order REFUNDED,
            │     │                                                  credit note queued
            │     │              … or webhook refund.failed → release reservation, note,
            │     │                                          re-queue (back to the top)
            │     └─ failed   → refused (4xx): release reservation (amount is refundable again);
            │                    no answer: keep it until Razorpay has been asked again (see §3)
            │                    ├─ transient (timeout / 5xx / breaker open) and fast attempts left
            │                    │      → rethrow; BullMQ retries in seconds (3 attempts total)
            │                    └─ refusal (4xx) or fast attempts exhausted
            │                           → slow automatic retry (see §3)
            └─ gate finds nothing refundable (already refunded / already with Razorpay) → job ends quietly
```

### Key files
| Concern | File |
|---|---|
| Worker (gate, provider call, retry schedule, notes, alerts) | `backend/queues/workers/refunds.worker.ts` |
| Retry schedule + note vocabulary + customer-hidden notes | `backend/src/common/payments/refund-retry-policy.ts` |
| Which refund job holds which amount | `backend/src/common/payments/refund-reservation.ts` |
| Refunds that wait for days without an answer (see §8) | `backend/queues/workers/refund-pending-check.ts` |
| Provider error type (code + description, `rejected` = 4xx) | `backend/src/common/errors/payment-provider-error.ts` |
| Razorpay adapter (parses error body) | `backend/src/modules/payments/adapters/razorpay.adapter.ts` |
| Circuit breaker (refusals do **not** trip it) | `backend/src/modules/payments/payment-provider.ts` |
| Webhook intake (refund entity id/amount, per-refund dedupe) | `OrdersService.processPaymentWebhook` in `backend/src/modules/orders/orders.service.ts` |
| `refund.processed` / `refund.failed` handling | `backend/queues/workers/order-processing.worker.ts` (`payment-webhook` job) |
| Orphan / missed-webhook captures (see §9) | `backend/queues/workers/razorpay-capture-reconcile.ts`, `refunds.worker.ts` (`refund-orphan-capture`) |
| "Refund still owed" rule (detail + Prisma where) | `backend/src/modules/orders/refund-owed.ts` |
| Credit notes | `backend/src/modules/invoices/generate-credit-note.ts` (`generate-credit-note` job) |
| Admin retry action | `OrdersService.adminRetryRefund`, route `POST /api/v1/admin/orders/:id/refund/retry` |
| Record a refund paid by hand (COD) | `OrdersService.adminRecordManualRefund`, route `POST /api/v1/admin/orders/:id/refund/manual` |
| Admin UI | `frontend/components/admin/AdminOrderRefundOwedNotice.tsx`, `AdminOrderManualRefundNotice.tsx`, `AdminOrderTimelinePanel.tsx`, `AdminOrdersList.tsx` (Refund filter), `AdminDashboardPanels.tsx` (Needs attention) |
| History labels | `frontend/lib/order-history-event.ts` |

### Credit notes

Every refund that has gone through gets one credit note against the order's invoice.

- **One per refund.** The job payload's `providerRefundId` is the key (`rfnd_…` from the gateway, `manual-…` for a refund recorded by hand). `CreditNote.refundKey` is unique, so a redelivered or concurrent job returns the existing note.
- **Number.** `CRN-<year>-<5 digits>`, one consecutive series per store. Notes issued before this series keep their `CN-…` number.
- **Content.** Based on what the invoice recorded when it was issued: its GST rates, HSN codes, GSTIN, supply type and GST mode, plus the invoice number and date (CGST Act s.34, CGST Rule 53). A refund for an approved return credits the returned items. A cash-on-delivery refund recorded by hand counts as one only when that is certain: it settled the whole debt, all money that went back was for returns, and exactly one return was priced at that amount. A refund that pays for several returns at once credits their items too, when it brings the credits to exactly what all completed returns were priced at. Any other refund is spread over the invoice in proportion. The credits never exceed the invoice. A refund beyond it is shown as "Other refund", without tax. An invoice issued without GST gets a plain note without tax columns.
- **Storage.** The row and its number are written in a short transaction. The PDF is rendered and uploaded after it, and a failed upload is finished by the job's retry under the same number.
- **Download.** `GET /orders/:id/credit-notes/:creditNoteNumber/pdf` for the owner, and the same path under `/admin` with `orders:read`.
- **Before this change** notes existed only as text in the order history. The migration copied what that text recorded into `CreditNote`. The workers repeat that copy at every start (`adoptLegacyCreditNotes`), because the previous release's workers can still issue notes between the migration and their stop. Their stored PDFs are served as they are. A missing file is rebuilt from current records and marked as a reissued copy.

## 3. Automatic retry schedule

After a provider refusal, or once the 3 fast attempts are used up, the **same BullMQ job** is moved to delayed (`job.moveToDelayed` + `DelayedError`, `autoRetryRound` in job data):

| Round | Delay |
|---|---|
| 0 | 15 min |
| 1 | 1 h |
| 2 | 3 h |
| 3–13 | every 6 h |

That is ~70 h in total (labelled "3 days"). Change it only in `REFUND_AUTO_RETRY_DELAYS_MS`.

- **First failure (round 0):** one history note, `Refund failed (N paise): <provider reason>. Retrying automatically for up to 3 days.`, plus one non-terminal technical alert email to Ops + Admin, telling the owner to top up or wait for sales.
- **Later rounds:** silent. No note and no alert.
- **After the last round:** `Refund still owed (N paise) — automatic retries stopped after 3 days. Last error: <reason>. Retry from the order page.` plus a **terminal** alert. The job completes; nothing else retries it. If it is still not known whether Razorpay has the refund, the note and the alert say so instead: the amount stays reserved, and a person checks the payment in the Razorpay Dashboard.
- **Database or Redis down:** when the fast attempts are used up, the job is tried again every 5 minutes for up to 3 days, with one alert.
- **Success at any point:** `Refund sent to provider …`. The `refund.processed` webhook finalises it.

**Double-refund safety:** every run goes through the CAS gate. If an admin retry, a `refund.failed` re-queue and a delayed automatic retry all exist at once, only the run that wins the reservation calls Razorpay. The others find a refundable balance of 0 and end. The reservation is recorded per refund job, under the receipt that is sent to Razorpay (an `IdempotencyRecord` with scope `refund-reservation:<orderId>`, kept for 90 days):
- **A job that was cut off** (worker killed, database gone) finds its own reservation when it runs again. It waits until 60 seconds have passed since the reservation, then asks Razorpay by receipt. If the refund is there, nothing is sent. If it is not, the amount is given back and the job reserves and sends again under the same receipt.
- **A refund call without an answer** keeps its amount reserved. The job asks Razorpay again after 60 seconds at the earliest, and gives the amount back only when Razorpay then has no such refund. Meanwhile the order counts as "with Razorpay": it is not listed as owed and **Retry refund** answers 409.
- **A job whose refund Razorpay has settled or failed** ends without sending, however late it runs.
- **A webhook that is processed twice** changes the payment once.

On an order that was **not** cancelled only part of the balance is owed, so the balance alone cannot stop a late retry: those jobs carry `recordedOwed: true` and are capped by the recorded debt.

**Jobs queued before debts were recorded** have no `recordedOwed` and may wake days after the update. The queue does not need draining. On an order that was not cancelled, such a job:
- pays when the payment has no refund at all (nothing refunded, in flight or owed). It then records its amount as owed, so every later attempt is capped;
- otherwise sends nothing, writes `Refund not sent (N paise) …` and raises one terminal alert. Another refund was made or requested since, and it may be the same money. A person checks the Razorpay Dashboard and, if the customer is still owed, refunds it from the order page.

## 4. "Refund still owed"

Two rules, one predicate (`refundOwedWhere` / `buildRefundOwed`).

**Cancelled, provider-paid orders: derived.** The whole remaining balance is owed, so no extra column is needed:

```
order.status = CANCELLED
payment.providerPaymentId IS NOT NULL                     (provider-paid)
payment.status IN (CAPTURED, PARTIALLY_REFUNDED)           (not fully refunded)
payment.refundPendingAmountPaise = 0                       (nothing currently with Razorpay)
```

Plus a 10-minute grace period after the cancel, so the normal refund job (which runs within seconds) never appears as owed.

**Every other order: recorded.** An approved return or an admin refund owes only part of the balance. Deriving it would over-report, and an over-reported debt is how a second payout happens. `Payment.refundOwedPaise` holds the exact outstanding amount and `refundOwedSince` when it last grew:

| Event | Effect on `refundOwedPaise` |
|---|---|
| Return request → `REFUNDED` | + the invoiced (after-discount) value of the returned units, capped at what the payment can still give back, in the same transaction. A coupon limited to some products lowers only those lines. The price of each line is kept in `ReturnRequest.items[].refundPaise` and its credit note credits exactly that; parts of one line add up to its invoiced value (`src/modules/invoices/return-pricing.ts`). If the whole payment is already refunded or owed, nothing is added and nobody is asked to refund again: the history says `Return completed`. The same goes for returned items that the discount made free |
| Admin sets status `REFUNDED` on an order that is not cancelled | + the amount. **409** while an earlier debt is still open, so a double-click cannot owe it twice |
| `refund.processed` (also for refunds made in the Razorpay Dashboard) | − the amount that moved |
| `refund.failed` / provider refusal | unchanged: still owed |
| Admin records a COD refund (§5) | − the amount paid |

It is listed when nothing is in flight and the debt is older than 10 minutes. **COD debts (`providerPaymentId` null) are listed at once**, because only a person can pay them. Existing rows start at 0, because nothing recorded whether past COD returns were already paid by hand. The exception is a refund that was with Razorpay when the migration ran: that amount is recorded as owed, so its later `refund.processed` settles itself and not a newer debt.

The migration runs shortly before the new workers start. If Razorpay confirms such a refund in that gap, the old worker does not lower the recorded debt. After this release, check any entry under **refunds still owed** that dates from the deploy in the Razorpay Dashboard before retrying it.

A **full** refund of a `SHIPPED` or `OUT_FOR_DELIVERY` order is refused with 409, because those orders cannot become `REFUNDED`: cancel a shipped order instead. Part refunds are allowed at any stage.

**A full refund stops the shipment.** While the whole remaining payment is owed or with the provider, the order cannot be shipped: `canShipNow` is false with a reason, `POST …/ship` answers 422, and a local delivery order cannot be moved to `SHIPPED`, `OUT_FOR_DELIVERY` or `DELIVERED` (409). The shipping worker checks again before it books. If the refund was requested while the courier was being called, it cancels that booking at the courier and leaves the order where it was.

Where it surfaces:
- **Admin order detail:** `refundOwed: { amountPaise, channel: GATEWAY | MANUAL, autoRetrying, lastError, lastFailedAt } | null`. `autoRetrying` and `lastError` come from the latest refund failure note.
- **`GET /api/v1/admin/orders?refund=owed`:** the same predicate (`refundOwedWhere()`).
- **`GET /api/v1/admin/dashboard/action-queue` → `refundsOwed`:** the same predicate, so the count always equals the list it links to.
- **Admin UI:**
  - a banner on the order page, amber while retrying and red once retries have stopped, with **Retry refund**;
  - "refunds still owed" under Needs attention;
  - a *Refund* filter on the orders list;
  - cancelled-but-paid orders labelled "Not refunded yet" in the list.

A cancellation always refunds the whole remaining balance, whichever admin route made it (`POST …/cancel` or `PATCH …/status` with `CANCELLED`).

## 5. Admin retry

`POST /api/v1/admin/orders/:id/refund/retry`:
- requires `orders:refund` and an idempotency key;
- returns 409 `CONFLICT` when nothing is owed and 404 for an unknown order;
- returns 409 for cash on delivery (`channel: MANUAL`): there is no online payment to refund;
- writes `Refund retry requested (N paise) [admin:<id>]` and queues a job with a unique id (`…:admin-retry:<uuid>`).

If that attempt fails it starts a fresh 3-day automatic schedule.

### Cash on delivery: record a refund paid outside the gateway

`POST /api/v1/admin/orders/:id/refund/manual` with `{ amountPaise, method: CASH | UPI | BANK_TRANSFER | OTHER, reference }`:
- requires `orders:refund` and an `Idempotency-Key` header (**400** without one). A repeated key returns the first result; the same key with other details is a 409;
- COD only, and only for cash that was collected. Nothing is sent to Razorpay, and the COD adapter refuses `initiateRefund`;
- one conditional `UPDATE … WHERE refundOwedPaise >= amount` pays the debt, so concurrent calls can never record more than is owed (409);
- can be used in parts. When the whole payment has been returned, the payment and the order become `REFUNDED` and the coupon use is released;
- writes a `ManualRefund` row (who, when, how, reference), a history row the customer can see, and queues a credit note.

## 6. History rows

Refund rows are **events, not status changes**: `fromStatus = toStatus = the order's status at the time` (normally `CANCELLED`). The admin History panel labels them by what happened to the money:

| Note prefix | Label |
|---|---|
| `Refund sent to provider` | Refund started |
| `Refund failed` / `Refund failed at provider` | Refund failed |
| `Refund still owed` | Refund still owed |
| `Refund not sent` | Refund not sent (see §3) |
| `Return completed` | Return completed: nothing (more) to refund (see §4) |
| `Stock not returned` | Stock not returned (see §7) |
| `Refund retry requested` | Refund retried |
| `Refund paid outside the gateway` | Refund paid by hand |
| `Partial refund processed` | Partial refund |
| `Razorpay Dashboard refund failed` | A refund somebody made in the Dashboard failed. The store's own refund goes on (see §7) |
| `Duplicate payment refund processed` / `… failed at provider` | Duplicate payment refunded / refund failed (this order's own payment did not move, see §7) |
| `Refund initiated` (pre-0.4.0) | Refund attempted (it does **not** prove the money moved) |
| `Refund processed` (status change → REFUNDED, or an event with the status unchanged when a shipped order's payment went back in full) | Refunded |

`buildOrderJourney` ignores rows where `from === to`, so a refund note never re-dates a passed stage.

**Customers never see merchant-side notes** (failures, retries, still-owed, legacy "Refund initiated"); see `isMerchantOnlyRefundNote`. They see the cancellation, then the refund once Razorpay confirms it.

## 7. Webhooks (required Razorpay subscriptions)

Required: `payment.captured`, `payment.failed`, `refund.processed`, **`refund.failed`**. Optional: `payment.authorized` (no-op).

- `refund.*` payloads carry `payload.refund.entity`; its `id` and `amount` are forwarded to the worker.
- **Which payment was refunded matters.** One Razorpay order can hold two captures. When the webhook's payment id is not the one stored on `Payment.providerPaymentId`, the order, its coupon, its debt and its credit notes stay untouched: the refund is noted on the order. If the payment entity's `amount_refunded` shows it went back in full, the open `RAZORPAY_DUPLICATE_CAPTURE` / `RAZORPAY_ORPHAN_CAPTURE` issue for it is closed. If that refund **fails**, the issue is opened (or kept open) with the failed refund id, and one alert `CaptureRefundFailedAtProvider` is sent: refund the payment in the Razorpay Dashboard.
- **Which refund failed matters too.** The webhook job carries the receipt of refunds this platform sent (`refundAttemptId`). A `refund.failed` releases only that refund's own amount, queues one retry and sends one alert `RefundFailedAtProvider`. The reservation also keeps the Razorpay refund id: a late `refund.failed` of an earlier try changes nothing when the same job has sent the refund again since. When it carries no receipt and the store's own refunds account for the whole amount in flight, it was made in the Razorpay Dashboard: the history says so, and nothing is released or retried.
- **A Dashboard refund can stand for a store refund nobody knows the outcome of.** When a `refund.processed` without the store's receipt is exactly as large as a reservation that has no Razorpay refund id yet, that reservation is closed and its job sends nothing more. A Dashboard refund of another amount is not matched, so do not refund in the Dashboard while the order shows a refund in progress.
- **Stock.** When a full refund moves a `CONFIRMED` or `PROCESSING` order to `REFUNDED`, its items go back on the shelf once, under the ledger key a cancel uses. The webhook and the reconciliation heal share this rule (`common/orders/restock-on-full-refund.ts`). It never restocks an order placed without delivery or one whose parcel the courier has: the history then says `Stock not returned`, and a person adds the items back in Inventory if they are still in the store.
- Redis/inbox dedupe for `refund.*` is keyed by **event + refund id**, so a failed refund followed by a retried one on the same payment are both processed.
- If the API dies between claiming the inbox row and writing the outbox row, the row stays `PROCESSING` and the provider's retry is acked as a duplicate. The `reclaim-stuck-webhook-inbox` sweep (reconciliation queue, every 5 min) re-drives rows stuck longer than `WEBHOOK_INBOX_RECLAIM_AFTER_MINUTES` (default 10) from the `redriveSpec` stored at claim time. The outbox `jobId` is per event (`payment-webhook-<hash(event#refundId:paymentId)>`), so a re-drive never double-enqueues. After `WEBHOOK_INBOX_RECLAIM_MAX_ATTEMPTS` (default 3) the row goes `FAILED` with an alert.

## 8. Operating it

- **"Refunds still owed" is non-zero:**
  1. Open each order; the banner shows the reason. For a COD order, pay the customer and click **Record refund paid**; the steps below are for online payments.
  2. For a low balance, add funds in Razorpay → *Account & Settings / Balances* (or wait for new sales).
  3. Click **Retry refund**.
- **Alert email "Refund for order … failed":** nothing to do if you are happy to wait. It retries for 3 days on its own.
- **Alert email "still owed after 3 days":** a person must act, as above.
- **Alert email "Razorpay accepted a refund … but could not complete it" (`RefundFailedAtProvider`):** it is sent again automatically. If the email comes back for the same order, the customer's bank may be refusing the money: arrange another way to pay.
- **Issue `REFUND_PENDING_TOO_LONG` (one alert `RefundPendingTooLong`):** a refund has been with Razorpay for more than 5 days without an answer. While it waits it is not listed as owed. The hourly check only reports it; it never gives the amount free. Look at the payment in the Razorpay Dashboard. If the refund was processed, resend its webhook; if there is none, refund it there. The issue closes itself once nothing is pending.
- **Planned restart from the Ops console:** the refunds queue stays paused until the new worker starts, so no refund begins just before the process exits.
- **To prove a refund went through:** the Razorpay Dashboard → Refunds, or the order turning **Refunded** (from `refund.processed`).
- **Local/dev:** `PAYMENT_PROVIDER=noop` cannot send refunds (`supportsRefunds: false`), so every refund is refused and goes straight to the slow schedule, the same path as a Razorpay refusal.

## 9. Captures the platform never recorded (orphans and missed webhooks)

A captured payment can exist at Razorpay with no matching state in the store:
- **Orphan capture:** the customer paid, but checkout never created a local `Payment` row (tab closed, network drop, stale Razorpay order).
- **Missed `payment.captured`:** a local `Payment` row exists but is still `CREATED`/`FAILED`, because the webhook that would have confirmed it never arrived.

Two paths catch these.

**Webhook-driven (fast).** A `payment.captured` webhook with no local `Payment` row (live webhooks arrive as the `deduct-inventory` alias; reconciliation heals use `payment-webhook`, and both schedule it) → `order-processing:orphan-capture-check`, delayed 45 min (outlives the 30-min checkout session so a late `confirm-prepaid` always wins) → still orphaned → `refunds:refund-orphan-capture`. The scheduled reconciliation below is the backstop for webhooks that never arrive.

**Scheduled reconciliation (catches what the webhook never delivered).** `reconciliation:razorpay-capture-reconcile` runs every **30 min** (job scheduler `reconciliation:razorpay-capture-reconcile`, registered by `bullmq.plugin.ts`). It pages Razorpay `GET /v1/payments?from=&to=&count=100&skip=…` over the **last 48 h** (`to` fixed per run; consecutive windows overlap), at most **20 pages** per run, keeping only payments whose Razorpay status is still `captured`:

| Local state | Action | Issue type (`ReconciliationIssue`, `aggregateRef = <pay_id>:<type>`) |
|---|---|---|
| `Payment` (by payment id, else by Razorpay order id) is `CAPTURED` / `PARTIALLY_REFUNDED` / `REFUNDED` | skip | none |
| …same, but matched by order id and recorded against a **different** payment id | skip, alert `RazorpayDuplicateCapture` once | `RAZORPAY_DUPLICATE_CAPTURE` (manual review, never auto-refunded) |
| `Payment` is `CREATED` / `FAILED` | enqueue `order-processing:payment-webhook` with a synthetic `payment.captured` (jobId `rzp-reconcile-captured-<pay_id>-<hour>`); `process-order-update`'s CAS gate makes duplicates no-ops | `RAZORPAY_CAPTURE_WEBHOOK_MISSING` (`manual_review` when the order is no longer awaiting payment, e.g. already cancelled) |
| no `Payment`, has a Razorpay order, older than 45 min | enqueue `refunds:refund-orphan-capture` (jobId `refund-orphan-capture-<pay_id>`, the same id the webhook path uses) | `RAZORPAY_ORPHAN_CAPTURE` |
| no `Payment`, younger than 45 min, or no Razorpay order | skip (picked up by a later run / cannot be ours) | none |

`refund-orphan-capture` always re-checks for a local `Payment` and refunds **only** Razorpay orders whose notes prove this platform created them (`notes.userId` / `notes.orderId`); payment-link / POS captures are left alone. It alerts `OrphanPaymentCapture` after refunding. If Razorpay refuses the refund or cannot be reached, the job follows the retry schedule in §3, with one alert at the first failure and a terminal one when the schedule ends.

**Wrong amount captured.** Razorpay's `payment.captured` payload (`payload.payment.entity.amount`, paise) and the scheduled reconciliation are both compared with `Payment.amount` and `Order.total`. A difference raises one critical `CAPTURED_AMOUNT_MISMATCH` issue and one alert. The captured payment and the order are kept: compare them in the Razorpay Dashboard, then refund or collect the difference. Exactly "order + reported gateway fee" is not flagged.

Issue resolution: `RAZORPAY_CAPTURE_WEBHOOK_MISSING` resolves only when the local `Payment` now carries that capture (leaving the window is not a fix). Orphan and duplicate issues resolve on the `refund.processed` webhook that returns the whole payment (§7), or when a **complete** (non-truncated) scan no longer sees them although the payment is still inside the window (refunded, or recorded after all). An issue whose payment is older than the window stays open, except an orphan whose Razorpay order did not come from this store.

Controls:
- `RAZORPAY_RECONCILE_ENABLED` (Ops UI → Config, restart to apply). Default `true`, and only ever active when `PAYMENT_PROVIDER=razorpay`. `false` removes the schedule; the worker also re-checks at run time.
- `RECONCILIATION_AUTO_HEAL_ISSUES` keys `RAZORPAY_CAPTURE_WEBHOOK_MISSING` (heal) and `RAZORPAY_ORPHAN_CAPTURE` (refund) are in the default set. Remove them to keep detection + issue rows but stop the automatic action. A finding then becomes an issue 75 min after the payment at the earliest and is emailed once (`RazorpayCaptureNotRecorded`, `RazorpayOrphanCapture`; not for payment links or POS sales).
- A run that hits the 20-page bound alerts `RazorpayCaptureReconcileTruncated` (older captures in the window were not checked that run).
- A Razorpay error or open circuit breaker fails the job; BullMQ retries it, and the next scheduled run covers the same window.

Files: `backend/queues/workers/razorpay-capture-reconcile.ts` (logic), `backend/queues/workers/reconciliation.worker.ts` (job routing), `backend/src/common/payments/razorpay-capture-reconcile-config.ts` (flag + schedule), `RazorpayAdapter.listCapturedPayments` (circuit-breaker pass-through in `payment-provider.ts`).

## History (why this exists)

Before 0.4.0 (found 2026-10-21 on a courier-cancelled Raghava order):
- The worker wrote `Refund initiated (N paise) by <actor>` **before** calling Razorpay, under the caller's `sourceStatus`. For courier cancels that was the pre-cancel status, so the timeline showed **"Shipped" after "Cancelled"**.
- Each failed attempt left another row. BullMQ's 3 attempts × 2 s/4 s backoff gave up within seconds. **Three "Refund initiated" rows = three failures, and no refund.**
- The order-processing worker's duplicate-capture guard (`providerPaymentId matches && status CAPTURED → return`) also swallowed every `refund.processed`. Even successful refunds never set the payment or order to REFUNDED.
- `refund.failed` was not handled, and refund webhook dedupe was per payment, so a second refund event on the same payment was dropped.
- A Razorpay refusal counted as a provider failure in the circuit breaker, which also guards checkout order creation.

Orders affected before the fix show up under **refunds still owed** after deploy, if they match the rule in §4. Check them in the Razorpay Dashboard before retrying.
