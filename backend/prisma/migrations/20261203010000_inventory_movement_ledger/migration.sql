-- Inventory movement ledger.
--
-- Promotes InventoryAdjustment from "a log of admin edits" into the append-only ledger for
-- EVERY change to Inventory.quantity. Before this, seven of the eight code paths that moved
-- stock wrote no row at all, so the adjustment-history screen showed a small minority of real
-- movements and a drifted quantity could not be explained or attributed.
--
-- Additive and backwards compatible: every new column is nullable or carries a default, so
-- rows written before the ledger existed remain valid. They are backfilled below as far as
-- the old data allows.

-- 1. Movement taxonomy.
CREATE TYPE "StockMovementType" AS ENUM (
  'SALE',
  'CANCELLATION',
  'RETURN',
  'ORDER_ITEM_EDIT',
  'MANUAL_ADJUST',
  'BULK_ADJUST',
  'IMPORT',
  'INITIAL',
  'RECONCILIATION'
);

CREATE TYPE "StockActorType" AS ENUM ('ADMIN', 'CUSTOMER', 'OPS', 'SYSTEM');

-- 2. Ledger columns.
ALTER TABLE "InventoryAdjustment"
  ADD COLUMN "type"            "StockMovementType" NOT NULL DEFAULT 'MANUAL_ADJUST',
  ADD COLUMN "quantityBefore"  INTEGER,
  ADD COLUMN "actorType"       "StockActorType"    NOT NULL DEFAULT 'SYSTEM',
  ADD COLUMN "actorLabel"      TEXT,
  ADD COLUMN "orderId"         TEXT,
  ADD COLUMN "returnRequestId" TEXT,
  ADD COLUMN "batchId"         TEXT,
  ADD COLUMN "idempotencyKey"  TEXT;

-- Every pre-existing row came from the one admin adjust endpoint, so ADMIN is the historically
-- accurate actor even though adminUserId was never populated by that path (the bug this
-- release also fixes). quantityBefore stays NULL: the old rows genuinely cannot know it.
UPDATE "InventoryAdjustment" SET "actorType" = 'ADMIN' WHERE "actorType" = 'SYSTEM';

-- 3. The unique key is what makes a movement safe to retry. Deterministic keys
--    (e.g. 'sale:<orderId>:<variantId>') mean a redelivered webhook, a BullMQ retry and a
--    double-clicked button all collide here instead of moving the stock twice.
--    Legacy rows keep a NULL key; Postgres treats NULLs as distinct, so they do not collide.
CREATE UNIQUE INDEX "InventoryAdjustment_idempotencyKey_key"
  ON "InventoryAdjustment" ("idempotencyKey");

CREATE INDEX "InventoryAdjustment_orderId_idx"   ON "InventoryAdjustment" ("orderId");
CREATE INDEX "InventoryAdjustment_batchId_idx"   ON "InventoryAdjustment" ("batchId");
CREATE INDEX "InventoryAdjustment_type_createdAt_idx"
  ON "InventoryAdjustment" ("type", "createdAt");

-- 4. Non-negativity invariant.
--
-- Negativity was previously prevented only by two application-level guards and by
-- `minimum: 0` in the admin request schemas, so any path using a bare decrement could drive
-- stock below zero silently — and the admin read path hid it behind Math.max(0, …).
--
-- Correct any existing negative row to 0 BEFORE adding the constraint, otherwise the
-- migration would fail on a database that already drifted. Each correction is recorded as a
-- RECONCILIATION movement so the adjustment stays explicable rather than silent.
INSERT INTO "InventoryAdjustment" (
  "id", "variantId", "type", "delta", "quantityBefore", "quantityAfter",
  "reason", "actorType", "idempotencyKey", "createdAt"
)
SELECT
  gen_random_uuid(),
  i."variantId",
  'RECONCILIATION',
  -i."quantity",
  i."quantity",
  0,
  'Negative stock corrected to 0 when the movement ledger was introduced',
  'SYSTEM',
  'reconcile:ledger-migration-20261203:' || i."variantId",
  NOW()
FROM "Inventory" i
WHERE i."quantity" < 0;

UPDATE "Inventory" SET "quantity" = 0 WHERE "quantity" < 0;

ALTER TABLE "Inventory"
  ADD CONSTRAINT "Inventory_quantity_non_negative" CHECK ("quantity" >= 0);
