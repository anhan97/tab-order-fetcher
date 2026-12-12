/**
 * Which pages and pixels past launches used, per product and store — what
 * lets the launcher suggest the right ones and warn about an unusual pick.
 * Comes from the launcher's own mirror: an ad knows its page, its creative's
 * product and its store; its ad set knows the pixel (raw.promoted_object).
 */
import type { LauncherUsage, LauncherUsageRow } from './contract';
import { DEMO_AD_ACCOUNT, isDemoAccount } from './fake-meta-ads-writer';
import { prisma } from './prisma-launch-repo';

export interface UsageAd {
  pageId: string | null;
  pixelId: string | null;
  storeId: string | null;
  productId: string | null;
  createdAt: Date;
}

/** Newest ads first is enough history; this is a hint, not a report. */
const MAX_ADS = 5000;

export function aggregateUsage(ads: readonly UsageAd[], ctx: { storeId: string; productId?: string | null }): LauncherUsage {
  const tally = (pick: (a: UsageAd) => string | null): LauncherUsageRow[] => {
    const rows = new Map<string, LauncherUsageRow>();
    for (const ad of ads) {
      const id = pick(ad);
      if (!id) continue;
      const row = rows.get(id) ?? { id, productAds: 0, storeAds: 0, otherStoreAds: 0, lastUsedAt: ad.createdAt.toISOString() };
      if (ad.storeId === ctx.storeId) {
        row.storeAds++;
        if (ctx.productId && ad.productId === ctx.productId) row.productAds++;
      } else {
        row.otherStoreAds++;
      }
      if (ad.createdAt.toISOString() > row.lastUsedAt) row.lastUsedAt = ad.createdAt.toISOString();
      rows.set(id, row);
    }
    return [...rows.values()].sort((a, b) => b.productAds - a.productAds || b.storeAds - a.storeAds || b.lastUsedAt.localeCompare(a.lastUsedAt));
  };
  return { pages: tally(a => a.pageId), pixels: tally(a => a.pixelId) };
}

export async function loadUsage(scope: { ownerId: string; storeId: string }, adAccountId: string, productId?: string | null): Promise<LauncherUsage> {
  const rows = await prisma.metaAd.findMany({
    where: {
      ownerId: scope.ownerId,
      deletedAt: null,
      // Demo launches never mix with real history.
      adAccountId: isDemoAccount(adAccountId) ? DEMO_AD_ACCOUNT.id : { not: DEMO_AD_ACCOUNT.id }
    },
    orderBy: { createdAt: 'desc' },
    take: MAX_ADS,
    select: {
      pageId: true,
      storeId: true,
      createdAt: true,
      creative: { select: { productId: true } },
      adset: { select: { raw: true } }
    }
  });
  const ads: UsageAd[] = rows.map(r => {
    const pixel = (r.adset?.raw as { promoted_object?: { pixel_id?: unknown } } | null)?.promoted_object?.pixel_id;
    return {
      pageId: r.pageId,
      pixelId: pixel == null ? null : String(pixel),
      storeId: r.storeId,
      productId: r.creative?.productId ?? null,
      createdAt: r.createdAt
    };
  });
  return aggregateUsage(ads, { storeId: scope.storeId, productId });
}
