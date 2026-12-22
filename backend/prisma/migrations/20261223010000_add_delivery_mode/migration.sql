-- Delivery on/off switch (ops console). See docs/DELIVERY_DISENGAGE_MODE.md.
--
-- Additive and safe on a live store:
--   * the new enum value is only added here, never used in this transaction;
--   * the "Order" column has a constant default, so Postgres 11+ records it in the
--     catalog without rewriting the table, and every existing order reads as `true`
--     (delivery applied), which is how they were placed;
--   * no "DeliveryModeState" row is inserted: no row means delivery is enabled.

-- AlterEnum
ALTER TYPE "OpsActionType" ADD VALUE IF NOT EXISTS 'DELIVERY_MODE_CHANGE';

-- AlterTable
ALTER TABLE "Order" ADD COLUMN "deliveryEnabled" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "DeliveryModeState" (
    "id" TEXT NOT NULL,
    "singletonKey" TEXT NOT NULL DEFAULT 'singleton',
    "deliveryEnabled" BOOLEAN NOT NULL DEFAULT true,
    "reason" TEXT,
    "setByOpsUserId" TEXT,
    "setAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeliveryModeState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DeliveryModeState_singletonKey_key" ON "DeliveryModeState"("singletonKey");
