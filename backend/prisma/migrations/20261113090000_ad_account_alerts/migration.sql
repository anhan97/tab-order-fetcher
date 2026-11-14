-- Ad account alerts to Telegram: billing threshold / spending limit nearly
-- used up, account stopped delivering.
ALTER TABLE "ShopifyStore" ADD COLUMN "telegramAdAlerts" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopifyStore" ADD COLUMN "telegramAdAlertPercent" INTEGER NOT NULL DEFAULT 80;

CREATE TABLE "AdAccountWatch" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "adAccountId" TEXT NOT NULL,
    "name" TEXT,
    "currency" TEXT,
    "accountStatus" INTEGER,
    "isPrepay" BOOLEAN,
    "balance" TEXT,
    "thresholdAmount" TEXT,
    "manualThreshold" TEXT,
    "amountSpent" TEXT,
    "spendCap" TEXT,
    "thresholdLevel" INTEGER NOT NULL DEFAULT 0,
    "capLevel" INTEGER NOT NULL DEFAULT 0,
    "statusAlerted" INTEGER,
    "muted" BOOLEAN NOT NULL DEFAULT false,
    "lastError" TEXT,
    "checkedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdAccountWatch_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AdAccountWatch_storeId_adAccountId_key" ON "AdAccountWatch"("storeId", "adAccountId");

ALTER TABLE "AdAccountWatch" ADD CONSTRAINT "AdAccountWatch_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "ShopifyStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;
