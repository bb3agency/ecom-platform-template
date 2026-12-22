-- Additive only. Existing rows keep working unchanged.

-- New audit action types. Postgres cannot USE an enum value in the transaction that adds it,
-- so nothing below references them.
ALTER TYPE "OpsActionType" ADD VALUE IF NOT EXISTS 'ADMIN_PERMISSIONS_UPDATED';
ALTER TYPE "OpsActionType" ADD VALUE IF NOT EXISTS 'IP_ALLOWLIST_VIOLATION';

-- One code authorises one action on one target, once.
--   targetId    what the code was requested for (NULL = untargeted action or older client)
--   consumedAt  set when an action used the code
--   requestHash set when that action then failed transiently: only the identical request may retry
ALTER TABLE "OpsOtpChallenge" ADD COLUMN "targetId" TEXT;
ALTER TABLE "OpsOtpChallenge" ADD COLUMN "consumedAt" TIMESTAMP(3);
ALTER TABLE "OpsOtpChallenge" ADD COLUMN "requestHash" TEXT;

-- Codes verified before this migration were already used (or are minutes from expiry).
UPDATE "OpsOtpChallenge" SET "consumedAt" = COALESCE("verifiedAt", CURRENT_TIMESTAMP) WHERE "status" = 'VERIFIED';

-- 1 = original hash (does not cover actor, action type or IP). 2 = covers the whole entry.
-- History is not rewritten: existing rows are, and stay, version 1.
ALTER TABLE "OpsAuditLog" ADD COLUMN "hashVersion" INTEGER NOT NULL DEFAULT 1;
