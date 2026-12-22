-- Additive only: three new tables, no change to existing ones.

-- Durable head + entries of the admin and replay audit hash chains. They used to
-- live in Redis and in container-local files, both of which can vanish silently.
CREATE TABLE "AuditChainHead" (
    "id" TEXT NOT NULL,
    "chain" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "chainHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AuditChainHead_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AuditChainHead_chain_key" ON "AuditChainHead"("chain");

CREATE TABLE "AuditChainEntry" (
    "id" TEXT NOT NULL,
    "chain" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "previousHash" TEXT NOT NULL,
    "chainHash" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditChainEntry_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AuditChainEntry_chain_sequence_key" ON "AuditChainEntry"("chain", "sequence");
CREATE INDEX "AuditChainEntry_chain_createdAt_idx" ON "AuditChainEntry"("chain", "createdAt");

-- "Provider already accepted this message" record per job + channel (no SMS/WhatsApp
-- provider we use offers an idempotency key).
CREATE TABLE "NotificationAcceptance" (
    "id" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "channel" "NotificationChannel" NOT NULL,
    "provider" TEXT NOT NULL,
    "providerMessageId" TEXT,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotificationAcceptance_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "NotificationAcceptance_dedupeKey_key" ON "NotificationAcceptance"("dedupeKey");
CREATE INDEX "NotificationAcceptance_acceptedAt_idx" ON "NotificationAcceptance"("acceptedAt");
