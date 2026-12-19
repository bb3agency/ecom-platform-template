-- Create two tables the Prisma schema has always declared but no migration ever created.
--
-- `InventoryAdjustment` and `PasswordResetToken` are both in schema.prisma and both used by
-- live code, but neither appears in `0_init` or in any migration after it. The baseline was
-- squashed from a database that already had them (an early `prisma db push`), so the two
-- long-running client databases carry them and nobody noticed the gap.
--
-- On any FRESHLY migrated database they simply do not exist, which means:
--   * `POST /api/v1/auth/forgot-password` and `/reset-password` fail outright
--     (`passwordResetToken` is read and written in auth.service.ts) — password reset is
--     completely broken for every newly onboarded client.
--   * every write to the inventory audit trail fails. This stayed invisible because the
--     admin adjust path wrapped that write in a try/catch that logged and carried on,
--     still returning 200 — a swallowed error hiding a missing table.
--
-- Everything here is guarded, so this migration is a no-op on a database that already has
-- the tables and a repair on one that does not. `InventoryAdjustment` is created in its
-- PRE-LEDGER shape; the migration immediately after this one adds the ledger columns, so
-- both kinds of database converge on the same final schema.

-- 1. Password reset tokens.
CREATE TABLE IF NOT EXISTS "PasswordResetToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PasswordResetToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PasswordResetToken_tokenHash_key" ON "PasswordResetToken"("tokenHash");
CREATE INDEX IF NOT EXISTS "PasswordResetToken_userId_idx" ON "PasswordResetToken"("userId");
CREATE INDEX IF NOT EXISTS "PasswordResetToken_expiresAt_idx" ON "PasswordResetToken"("expiresAt");

-- Postgres has no ADD CONSTRAINT IF NOT EXISTS, so guard on the catalog.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'PasswordResetToken_userId_fkey'
  ) THEN
    ALTER TABLE "PasswordResetToken"
      ADD CONSTRAINT "PasswordResetToken_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END
$$;

-- 2. Inventory audit trail, in its pre-ledger shape. The next migration
--    (20261203010000_inventory_movement_ledger) turns it into the movement ledger.
CREATE TABLE IF NOT EXISTS "InventoryAdjustment" (
    "id" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "delta" INTEGER NOT NULL,
    "quantityAfter" INTEGER NOT NULL,
    "reason" TEXT,
    "adminUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InventoryAdjustment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "InventoryAdjustment_variantId_createdAt_idx"
  ON "InventoryAdjustment"("variantId", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'InventoryAdjustment_variantId_fkey'
  ) THEN
    ALTER TABLE "InventoryAdjustment"
      ADD CONSTRAINT "InventoryAdjustment_variantId_fkey"
      FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END
$$;
