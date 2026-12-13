/**
 * Campaign → store auto-mapping by ad landing URL.
 *
 * For every active store we know the hostnames its storefront answers on
 * (myshopify domain + primary custom domain from Shopify shop.json, plus any
 * typed in by hand). For every ad account the store's owner or members can
 * open, we read each ad's creative and pull its landing URLs. A campaign
 * whose ads all land on one store's domain is mapped to that store.
 *
 * When no ad carries a URL (ads built on an existing post), a second signal
 * is used: store orders whose utm_campaign is the campaign id or its exact
 * name.
 *
 * Rules:
 *   - mappings made by hand ('manual') are never changed;
 *   - campaigns a user took off a store by hand (CampaignAutoMapSkip) stay off;
 *   - ads landing on two stores' domains → conflict, left for a human;
 *   - an auto mapping whose URL now points at another store is moved;
 *   - an auto mapping with no URL any more (ads deleted) is kept.
 */
import { PrismaClient } from '@prisma/client';
import * as crypto from 'crypto';
import fetch from 'node-fetch';
import { FACEBOOK_CONFIG } from '../config/facebook';
import * as pool from './fb-system-token.service';
import * as userToken from './fb-user-token.service';
import { decryptToken } from '../lib/token-crypto';

const prisma = new PrismaClient();
const FB_API = `https://graph.facebook.com/${FACEBOOK_CONFIG.version}`;
const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2025-10';

const DOMAIN_TTL_MS = 24 * 3600_000;
const ADS_PAGE_SIZE = 100;
const MAX_AD_PAGES = 40;          // 4 000 ads per account per run
const MAX_POST_LOOKUPS = 60;      // existing-post ads resolved per run
const UTM_LOOKBACK_DAYS = 90;

// ─── Pure helpers (unit-tested) ────────────────────────────────────────────

/** Hosts that are never a store: Facebook / Instagram / Messenger / WhatsApp destinations. */
const NON_STORE_HOST = /(^|\.)(facebook\.com|fb\.com|fb\.me|fb\.watch|instagram\.com|messenger\.com|m\.me|wa\.me|whatsapp\.com)$/;

/** "https://WWW.Shop.com:443/p?x" → "shop.com"; null when it is not a URL / host. */
export function normalizeHost(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  try {
    let h = new URL(s).hostname.toLowerCase().replace(/\.$/, '');
    if (h.startsWith('www.')) h = h.slice(4);
    return h.includes('.') ? h : null;
  } catch {
    return null;
  }
}

/** Every landing URL an ad creative can carry (single image/video, carousel, catalog, dynamic creative). */
export function landingUrlsOfCreative(c: any): string[] {
  const out: string[] = [];
  const push = (v: unknown) => { if (typeof v === 'string' && v.trim()) out.push(v.trim()); };
  if (!c || typeof c !== 'object') return out;
  push(c.link_url);
  push(c.object_url);
  push(c.template_url);
  const oss = c.object_story_spec || {};
  const ld = oss.link_data || {};
  push(ld.link);
  push(ld.call_to_action?.value?.link);
  for (const ch of Array.isArray(ld.child_attachments) ? ld.child_attachments : []) {
    push(ch?.link);
    push(ch?.call_to_action?.value?.link);
  }
  push(oss.video_data?.call_to_action?.value?.link);
  push(oss.template_data?.link);
  push(oss.template_data?.call_to_action?.value?.link);
  for (const l of Array.isArray(c.asset_feed_spec?.link_urls) ? c.asset_feed_spec.link_urls : []) {
    push(l?.website_url);
  }
  return [...new Set(out)];
}

/**
 * host → store rows answering on it. Usually one; several when the same
 * Shopify store is connected by two users (two ShopifyStore rows).
 */
export function buildHostIndex(stores: Array<{ storeId: string; hosts: string[] }>): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const s of stores) {
    for (const raw of s.hosts) {
      const h = normalizeHost(raw);
      if (!h) continue;
      const list = index.get(h) ?? [];
      if (!list.includes(s.storeId)) list.push(s.storeId);
      index.set(h, list);
    }
  }
  return index;
}

/** Store rows a host belongs to: exact host, else a parent domain (shop.brand.com → brand.com). */
export function storeForHost(host: string, index: Map<string, string[]>): string[] {
  const labels = host.split('.');
  for (let i = 0; i <= labels.length - 2; i++) {
    const hit = index.get(labels.slice(i).join('.'));
    if (hit?.length) return hit;
  }
  return [];
}

/**
 * One row out of several for the same storefront: the one the team already
 * maps campaigns to (most mappings). Null when that does not single one out.
 */
export function pickPreferred(candidates: string[], preference?: Map<string, number>): string | null {
  if (candidates.length === 1) return candidates[0];
  if (!preference) return null;
  const scored = candidates.map(id => ({ id, n: preference.get(id) ?? 0 })).sort((a, b) => b.n - a.n);
  return scored[0].n > 0 && scored[0].n > scored[1].n ? scored[0].id : null;
}

export type UrlDecision =
  | { kind: 'match'; storeId: string; url: string }
  | { kind: 'conflict'; storeIds: string[]; urls: string[] }
  | { kind: 'none' };

/**
 * One store when every recognised landing URL points at it. `allowed` limits
 * candidate stores (those whose people can open the ad account); `preference`
 * (mappings per store) picks between two rows of the same storefront.
 */
export function decideStoreByUrls(
  urls: string[],
  index: Map<string, string[]>,
  allowed?: Set<string>,
  preference?: Map<string, number>
): UrlDecision {
  const hits = new Map<string, string>();
  for (const u of urls) {
    const h = normalizeHost(u);
    if (!h || NON_STORE_HOST.test(h)) continue;
    const candidates = storeForHost(h, index).filter(id => !allowed || allowed.has(id));
    if (candidates.length === 0) continue;
    const sid = pickPreferred(candidates, preference);
    // Still several rows for this storefront: surface it as a conflict.
    for (const id of sid ? [sid] : candidates) if (!hits.has(id)) hits.set(id, u);
  }
  if (hits.size === 1) {
    const [[storeId, url]] = [...hits];
    return { kind: 'match', storeId, url };
  }
  if (hits.size > 1) return { kind: 'conflict', storeIds: [...hits.keys()], urls: [...hits.values()] };
  return { kind: 'none' };
}

// ─── Facebook / Shopify reads ──────────────────────────────────────────────

const ADS_FIELDS = [
  'campaign_id',
  'campaign{name}',
  'creative{link_url,object_url,template_url,object_story_spec,asset_feed_spec,effective_object_story_id}'
].join(',');

interface CampaignAds {
  campaignId: string;
  campaignName: string | null;
  accountId: string;
  urls: Set<string>;
  postIds: Set<string>;
}

async function graphGet(url: string): Promise<any> {
  const res = await fetch(url, { timeout: 20_000 } as any);
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json?.error) throw new Error(json?.error?.message || `Graph ${res.status}`);
  return json;
}

async function fetchAccountCampaignAds(accountId: string, token: string): Promise<Map<string, CampaignAds>> {
  const out = new Map<string, CampaignAds>();
  let url: string | null =
    `${FB_API}/act_${accountId}/ads?fields=${encodeURIComponent(ADS_FIELDS)}&limit=${ADS_PAGE_SIZE}&access_token=${encodeURIComponent(token)}`;
  for (let page = 0; url && page < MAX_AD_PAGES; page++) {
    const json = await graphGet(url);
    for (const ad of json.data || []) {
      const cid = ad.campaign_id ? String(ad.campaign_id) : null;
      if (!cid) continue;
      const row = out.get(cid) ?? { campaignId: cid, campaignName: ad.campaign?.name ?? null, accountId, urls: new Set(), postIds: new Set() };
      for (const u of landingUrlsOfCreative(ad.creative)) row.urls.add(u);
      const post = ad.creative?.effective_object_story_id;
      if (post && !row.urls.size) row.postIds.add(String(post));
      out.set(cid, row);
    }
    url = json.paging?.next || null;
  }
  return out;
}

/** Landing URL of an ad built on an existing page post (call-to-action or attachment link). */
async function postLandingUrls(postId: string, token: string): Promise<string[]> {
  const json = await graphGet(
    `${FB_API}/${encodeURIComponent(postId)}?fields=call_to_action,attachments{unshimmed_url,url}&access_token=${encodeURIComponent(token)}`
  );
  const urls: string[] = [];
  if (typeof json.call_to_action?.value?.link === 'string') urls.push(json.call_to_action.value.link);
  for (const a of json.attachments?.data || []) {
    if (typeof a.unshimmed_url === 'string') urls.push(a.unshimmed_url);
    else if (typeof a.url === 'string' && !/facebook\.com\/l\.php/.test(a.url)) urls.push(a.url);
  }
  return urls;
}

interface StoreRow {
  id: string;
  userId: string;
  storeDomain: string;
  accessToken: string;
  domains: string[];
  extraDomains: string[];
  domainsCheckedAt: Date | null;
}

/** Hostnames of a store, re-reading Shopify shop.json at most once a day. */
export async function storeHosts(store: StoreRow, now = new Date(), force = false): Promise<string[]> {
  let domains = store.domains;
  const stale = !store.domainsCheckedAt || now.getTime() - store.domainsCheckedAt.getTime() > DOMAIN_TTL_MS;
  if (force || stale) {
    try {
      const res = await fetch(`https://${store.storeDomain}/admin/api/${SHOPIFY_API_VERSION}/shop.json?fields=domain,myshopify_domain`, {
        headers: { 'X-Shopify-Access-Token': decryptToken(store.accessToken) },
        timeout: 10_000
      } as any);
      if (res.ok) {
        const shop: any = ((await res.json()) as any).shop || {};
        domains = [...new Set([store.storeDomain, shop.domain, shop.myshopify_domain].map(normalizeHost).filter((h): h is string => !!h))];
      }
    } catch (e: any) {
      console.warn(`[campaign-automap] shop.json failed for ${store.storeDomain}:`, e?.message || e);
    }
    await prisma.shopifyStore.update({ where: { id: store.id }, data: { domains, domainsCheckedAt: now } });
  }
  return [...new Set([store.storeDomain, ...domains, ...store.extraDomains].map(normalizeHost).filter((h): h is string => !!h))];
}

// ─── Run ───────────────────────────────────────────────────────────────────

export interface AutoMapChange {
  campaignId: string;
  campaignName: string | null;
  accountId: string;
  storeId: string;
  storeDomain: string;
  via: 'auto_url' | 'auto_utm';
  matchedOn: string;
  previousStoreDomain?: string;
}

export interface AutoMapResult {
  stores: number;
  accounts: number;
  campaignsSeen: number;
  mapped: AutoMapChange[];
  moved: AutoMapChange[];
  alreadyMapped: number;
  keptManual: number;
  skippedByUser: number;
  conflicts: Array<{ campaignId: string; campaignName: string | null; storeDomains: string[]; urls: string[] }>;
  unmatched: number;
  errors: string[];
  ranAt: string;
}

let running: Promise<AutoMapResult> | null = null;
let lastResult: AutoMapResult | null = null;
export const lastAutoMapResult = () => lastResult;

/**
 * Map campaigns to stores by landing URL. `ownerId` limits the run to that
 * user's stores (the "Map now" button); the scheduler runs over all stores.
 */
export function autoMapCampaigns(opts: { ownerId?: string; refreshDomains?: boolean } = {}): Promise<AutoMapResult> {
  if (running) return running;
  running = run(opts).finally(() => { running = null; });
  return running;
}

async function run(opts: { ownerId?: string; refreshDomains?: boolean }): Promise<AutoMapResult> {
  const now = new Date();
  const result: AutoMapResult = {
    stores: 0, accounts: 0, campaignsSeen: 0, mapped: [], moved: [], alreadyMapped: 0, keptManual: 0,
    skippedByUser: 0, conflicts: [], unmatched: 0, errors: [], ranAt: now.toISOString()
  };

  const stores = await prisma.shopifyStore.findMany({
    where: { isActive: true, ...(opts.ownerId ? { userId: opts.ownerId } : {}) },
    select: { id: true, userId: true, storeDomain: true, accessToken: true, domains: true, extraDomains: true, domainsCheckedAt: true }
  });
  result.stores = stores.length;
  if (stores.length === 0) return (lastResult = result);
  const storeById = new Map(stores.map(s => [s.id, s]));

  // Store hostnames. The index covers every active store (not just this
  // owner's), so a URL on someone else's store is never claimed here.
  const allStores = opts.ownerId
    ? await prisma.shopifyStore.findMany({
        where: { isActive: true },
        select: { id: true, userId: true, storeDomain: true, accessToken: true, domains: true, extraDomains: true, domainsCheckedAt: true }
      })
    : stores;
  const hostLists: Array<{ storeId: string; hosts: string[] }> = [];
  for (const s of allStores) {
    const own = storeById.has(s.id);
    // Only refresh (call Shopify for) the stores in scope; others use what is stored.
    const hosts = own
      ? await storeHosts(s, now, !!opts.refreshDomains)
      : [s.storeDomain, ...s.domains, ...s.extraDomains];
    hostLists.push({ storeId: s.id, hosts });
  }
  const index = buildHostIndex(hostLists);

  // Who works on each store: owner + members. Their ad accounts are the candidates.
  const members = await prisma.storeMember.findMany({
    where: { storeId: { in: stores.map(s => s.id) } },
    select: { storeId: true, userId: true }
  });
  const peopleOfStore = new Map<string, Set<string>>();
  for (const s of stores) peopleOfStore.set(s.id, new Set([s.userId]));
  for (const m of members) peopleOfStore.get(m.storeId)?.add(m.userId);
  const people = [...new Set([...peopleOfStore.values()].flatMap(set => [...set]))];

  // accountId → token + stores it may map to.
  const accountToken = new Map<string, string>();
  const accountStores = new Map<string, Set<string>>();
  const userTokens = new Map<string, string | null>();
  const tokenOf = async (userId: string) => {
    if (!userTokens.has(userId)) userTokens.set(userId, await userToken.getRawToken(userId).catch(() => null));
    return userTokens.get(userId)!;
  };
  const addAccount = (accountId: string, token: string, userId: string, preferUserToken: boolean) => {
    if (!accountToken.has(accountId) || preferUserToken) accountToken.set(accountId, token);
    for (const [storeId, ppl] of peopleOfStore) {
      if (!ppl.has(userId)) continue;
      const set = accountStores.get(accountId) ?? new Set<string>();
      set.add(storeId);
      accountStores.set(accountId, set);
    }
  };

  const access = await prisma.facebookAdAccountAccess.findMany({
    where: { userId: { in: people } },
    select: { userId: true, accountId: true }
  });
  for (const a of access) {
    const accountId = a.accountId.replace(/^act_/, '');
    const own = await tokenOf(a.userId);
    let token: string | null = own;
    if (!token && pool.isPoolConfigured()) {
      try { token = pool.tokenForAccount(accountId); } catch { token = null; }
    }
    if (token) addAccount(accountId, token, a.userId, !!own);
  }
  // Accounts reachable through a person's own Facebook login.
  for (const userId of people) {
    const token = await tokenOf(userId);
    if (!token) continue;
    try {
      let url: string | null = `${FB_API}/me/adaccounts?fields=account_id&limit=500&access_token=${encodeURIComponent(token)}`;
      for (let page = 0; url && page < 5; page++) {
        const json = await graphGet(url);
        for (const a of json.data || []) if (a.account_id) addAccount(String(a.account_id), token, userId, true);
        url = json.paging?.next || null;
      }
    } catch (e: any) {
      result.errors.push(`ad accounts of a user: ${e?.message || e}`);
    }
  }
  result.accounts = accountToken.size;

  // Read ads → campaigns with their landing URLs.
  const campaigns = new Map<string, CampaignAds>();
  for (const [accountId, token] of accountToken) {
    try {
      for (const [cid, row] of await fetchAccountCampaignAds(accountId, token)) campaigns.set(cid, row);
    } catch (e: any) {
      result.errors.push(`act_${accountId}: ${e?.message || e}`);
    }
  }
  let lookups = 0;
  for (const c of campaigns.values()) {
    if (c.urls.size || !c.postIds.size || lookups >= MAX_POST_LOOKUPS) continue;
    const token = accountToken.get(c.accountId)!;
    for (const postId of c.postIds) {
      if (lookups >= MAX_POST_LOOKUPS) break;
      lookups++;
      try {
        for (const u of await postLandingUrls(postId, token)) c.urls.add(u);
      } catch { /* post not readable with this token */ }
      if (c.urls.size) break;
    }
  }
  result.campaignsSeen = campaigns.size;
  if (campaigns.size === 0) return (lastResult = result);

  const ids = [...campaigns.keys()];
  const [existing, skips] = await Promise.all([
    prisma.campaignStoreMapping.findMany({ where: { campaignId: { in: ids } }, select: { campaignId: true, storeId: true, source: true } }),
    prisma.campaignAutoMapSkip.findMany({ where: { campaignId: { in: ids } }, select: { campaignId: true } })
  ]);
  const existingById = new Map(existing.map(e => [e.campaignId, e]));
  const skipped = new Set(skips.map(s => s.campaignId));
  // Mappings per store row, to choose between two rows of the same storefront.
  const preference = new Map<string, number>();
  for (const g of await prisma.campaignStoreMapping.groupBy({
    by: ['storeId'],
    where: { storeId: { in: allStores.map(s => s.id) } },
    _count: { _all: true }
  })) preference.set(g.storeId, g._count._all);

  // Decide by URL; collect the rest for the utm_campaign fallback.
  const decided = new Map<string, { storeId: string; via: 'auto_url' | 'auto_utm'; matchedOn: string }>();
  const needUtm: CampaignAds[] = [];
  for (const c of campaigns.values()) {
    const allowed = accountStores.get(c.accountId);
    if (!allowed?.size) continue;
    const d = decideStoreByUrls([...c.urls], index, allowed, preference);
    if (d.kind === 'match') decided.set(c.campaignId, { storeId: d.storeId, via: 'auto_url', matchedOn: d.url });
    else if (d.kind === 'conflict') {
      result.conflicts.push({
        campaignId: c.campaignId, campaignName: c.campaignName,
        storeDomains: d.storeIds.map(id => storeById.get(id)?.storeDomain || id), urls: d.urls.slice(0, 4)
      });
    } else needUtm.push(c);
  }

  if (needUtm.length) {
    // Exact utm_campaign = campaign id, or = campaign name when that name is unique.
    const nameCount = new Map<string, number>();
    for (const c of campaigns.values()) {
      const n = c.campaignName?.trim().toLowerCase();
      if (n) nameCount.set(n, (nameCount.get(n) || 0) + 1);
    }
    const keyToCampaign = new Map<string, CampaignAds>();
    for (const c of needUtm) {
      keyToCampaign.set(c.campaignId.toLowerCase(), c);
      const n = c.campaignName?.trim().toLowerCase();
      if (n && nameCount.get(n) === 1) keyToCampaign.set(n, c);
    }
    const since = new Date(now.getTime() - UTM_LOOKBACK_DAYS * 86_400_000);
    const rows = await prisma.$queryRaw<Array<{ storeId: string; k: string; n: number }>>`
      SELECT "storeId", lower(trim("utmCampaign")) AS k, COUNT(*)::int AS n
      FROM "Order"
      WHERE "storeId" = ANY(${stores.map(s => s.id)}::text[])
        AND "processedAt" >= ${since}
        AND lower(trim("utmCampaign")) = ANY(${[...keyToCampaign.keys()]}::text[])
      GROUP BY 1, 2
    `;
    const storesOf = new Map<string, Map<string, { n: number; key: string }>>();
    for (const r of rows) {
      const c = keyToCampaign.get(r.k);
      if (!c || !accountStores.get(c.accountId)?.has(r.storeId)) continue;
      const m = storesOf.get(c.campaignId) ?? new Map();
      const prev = m.get(r.storeId);
      m.set(r.storeId, { n: (prev?.n || 0) + r.n, key: prev?.key || r.k });
      storesOf.set(c.campaignId, m);
    }
    for (const c of needUtm) {
      const m = storesOf.get(c.campaignId);
      if (m && m.size === 1) {
        const [[storeId, { n, key }]] = [...m];
        decided.set(c.campaignId, { storeId, via: 'auto_utm', matchedOn: `utm_campaign=${key} (${n} orders)` });
      } else result.unmatched++;
    }
  }

  // Apply.
  const touched = new Map<string, Set<string>>(); // owner → stores
  const touch = (ownerId: string, storeId: string) => {
    const set = touched.get(ownerId) ?? new Set<string>();
    set.add(storeId);
    touched.set(ownerId, set);
  };
  for (const [campaignId, d] of decided) {
    const c = campaigns.get(campaignId)!;
    const store = storeById.get(d.storeId)!;
    const ex = existingById.get(campaignId);
    if (skipped.has(campaignId)) { result.skippedByUser++; continue; }
    if (ex?.source === 'manual') { result.keptManual++; continue; }
    if (ex && ex.storeId === d.storeId) { result.alreadyMapped++; continue; }
    await prisma.$executeRaw`
      INSERT INTO "CampaignStoreMapping"
        ("id", "campaignId", "campaignName", "accountId", "userId", "storeId", "source", "matchedOn", "updatedAt")
      VALUES
        (${crypto.randomUUID()}, ${campaignId}, ${c.campaignName}, ${c.accountId}, ${store.userId}, ${store.id}, ${d.via}, ${d.matchedOn.slice(0, 500)}, NOW())
      ON CONFLICT ("campaignId") DO UPDATE SET
        "campaignName" = COALESCE(EXCLUDED."campaignName", "CampaignStoreMapping"."campaignName"),
        "accountId" = EXCLUDED."accountId",
        "userId" = EXCLUDED."userId",
        "storeId" = EXCLUDED."storeId",
        "source" = EXCLUDED."source",
        "matchedOn" = EXCLUDED."matchedOn",
        "updatedAt" = NOW()
      WHERE "CampaignStoreMapping"."source" <> 'manual'
    `;
    const change: AutoMapChange = {
      campaignId, campaignName: c.campaignName, accountId: c.accountId,
      storeId: store.id, storeDomain: store.storeDomain, via: d.via, matchedOn: d.matchedOn
    };
    if (ex) {
      const prev = await prisma.shopifyStore.findUnique({ where: { id: ex.storeId }, select: { userId: true, storeDomain: true } });
      result.moved.push({ ...change, previousStoreDomain: prev?.storeDomain });
      if (prev) touch(prev.userId, ex.storeId);
    } else {
      result.mapped.push(change);
    }
    touch(store.userId, store.id);
  }

  if (touched.size) void refreshAfterMapping(touched);
  if (result.mapped.length || result.moved.length || result.conflicts.length) {
    console.log(
      `[campaign-automap] ${result.mapped.length} mapped, ${result.moved.length} moved, ` +
      `${result.conflicts.length} conflicts, ${result.unmatched} unmatched of ${result.campaignsSeen} campaigns ` +
      `(${result.accounts} accounts, ${result.stores} stores)`
    );
  }
  return (lastResult = result);
}

/** New spend for the newly mapped campaigns: sync their metrics, then rebuild the last 14 P&L days. */
async function refreshAfterMapping(touched: Map<string, Set<string>>): Promise<void> {
  try {
    const { syncCampaignMetricsForUser } = await import('./fb-metrics-store.service');
    const { recomputeRange, invalidateTodayCache, localCalendarDateUTC } = await import('./daily-pl.service');
    const { STORE_TZ } = await import('../lib/store-tz');
    for (const [userId, storeIds] of touched) {
      await syncCampaignMetricsForUser(userId).catch(e => console.warn('[campaign-automap] metrics sync failed:', e?.message || e));
      const today = localCalendarDateUTC(new Date(), STORE_TZ);
      const from = new Date(today.getTime() - 14 * 86_400_000);
      const to = new Date(today.getTime() - 86_400_000);
      for (const storeId of storeIds) {
        await recomputeRange(userId, storeId, from, to, STORE_TZ).catch(e => console.warn('[campaign-automap] P&L recompute failed:', e?.message || e));
        invalidateTodayCache(userId, storeId);
      }
    }
  } catch (e: any) {
    console.warn('[campaign-automap] refresh after mapping failed:', e?.message || e);
  }
}
