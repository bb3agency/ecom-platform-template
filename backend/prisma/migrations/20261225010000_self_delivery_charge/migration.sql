-- Flat delivery charge (paise) the merchant sets for orders it delivers itself while the platform
-- delivery switch is off. 0 = no charge, which is how those orders worked before. Additive.
ALTER TABLE "StoreSettings" ADD COLUMN "selfDeliveryChargePaise" INTEGER NOT NULL DEFAULT 0;
