-- One system timezone (America/Los_Angeles) for P&L days: remember which
-- timezone each stored day was computed in, so pre-switch rows get rebuilt.
ALTER TABLE "DailyPLSnapshot" ADD COLUMN     "tz" TEXT;

-- Campaign auto-mapping by ad landing URL.
ALTER TABLE "ShopifyStore" ADD COLUMN     "domains" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "domainsCheckedAt" TIMESTAMP(3),
ADD COLUMN     "extraDomains" TEXT[] DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "CampaignStoreMapping" ADD COLUMN     "matchedOn" TEXT,
ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'manual';

CREATE TABLE "CampaignAutoMapSkip" (
    "campaignId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CampaignAutoMapSkip_pkey" PRIMARY KEY ("campaignId")
);

CREATE INDEX "CampaignAutoMapSkip_userId_idx" ON "CampaignAutoMapSkip"("userId");
