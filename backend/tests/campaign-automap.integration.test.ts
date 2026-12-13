/**
 * Campaign auto-mapper end to end against a real database, with Facebook and
 * Shopify answered by a fake fetch: URL match, custom domain from shop.json,
 * existing-post ads, utm_campaign fallback, conflicts, manual mappings kept,
 * hand-removed campaigns left alone, auto mappings moved, idempotent re-run.
 *
 * OPT-IN like the other *.integration tests: TEST_DATABASE_URL and
 * DATABASE_URL must both point at the same throwaway, migrated database.
 * Rows are suffixed per run and left in place (no cleanup deletes).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const db = TEST_DB_URL ? new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } }) : null;

let live = false;
if (!db) {
  console.warn('[campaign-automap.integration] TEST_DATABASE_URL not set — skipping');
} else if (process.env.DATABASE_URL !== TEST_DB_URL) {
  console.warn('[campaign-automap.integration] DATABASE_URL must equal TEST_DATABASE_URL — skipping');
} else {
  try {
    await db.$queryRaw`SELECT 1 FROM "CampaignAutoMapSkip" LIMIT 1`;
    live = true;
  } catch (e: any) {
    console.warn('[campaign-automap.integration] test DB unreachable or un-migrated — skipping:', String(e?.message).slice(0, 160));
  }
}
const maybe = () => (live ? it : it.skip);

const S = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
const ACCOUNT = `9${S}`;
const ALPHA = `alpha-${S}.myshopify.com`;
const ALPHA_CUSTOM = `alpha-${S}.com`;
const BETA = `beta-${S}.myshopify.com`;
const C = (n: number) => `${S}${n}`; // campaign ids

// ── Fake Facebook + Shopify ──────────────────────────────────────────────
const ads = [
  { campaign_id: C(1), campaign: { name: `c1 ${S}` }, creative: { object_story_spec: { link_data: { link: `https://www.${ALPHA_CUSTOM}/products/a?utm_source=fb` } } } },
  { campaign_id: C(2), campaign: { name: `c2 ${S}` }, creative: { object_story_spec: { link_data: { child_attachments: [{ link: `https://${ALPHA}/p` }, { link: `https://${BETA}/p` }] } } } },
  { campaign_id: C(3), campaign: { name: `c3 ${S}` }, creative: { effective_object_story_id: `post-${S}` } },
  { campaign_id: C(4), campaign: { name: `c4 ${S}` }, creative: { effective_object_story_id: `deadpost-${S}` } },
  { campaign_id: C(5), campaign: { name: `c5 ${S}` }, creative: { asset_feed_spec: { link_urls: [{ website_url: `https://${BETA}/x` }] } } },
  { campaign_id: C(6), campaign: { name: `c6 ${S}` }, creative: { link_url: `https://${ALPHA}/y` } },
  { campaign_id: C(7), campaign: { name: `c7 ${S}` }, creative: { object_story_spec: { video_data: { call_to_action: { value: { link: `https://${BETA}/v` } } } } } }
];

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body, headers: { get: () => null } });

vi.mock('node-fetch', () => ({
  default: vi.fn(async (input: string) => {
    const url = String(input);
    if (url.includes('/me/adaccounts')) return json({ data: [{ account_id: ACCOUNT }] });
    if (url.includes(`/act_${ACCOUNT}/ads`)) return json({ data: ads });
    if (url.includes(`/post-${S}?`)) return json({ call_to_action: { value: { link: `https://${BETA}/from-post` } } });
    if (url.includes(`/deadpost-${S}?`)) return json({ error: { message: 'Unsupported get request' } }, 400);
    if (url.includes(`${ALPHA}/admin/api/`)) return json({ shop: { domain: `www.${ALPHA_CUSTOM}`, myshopify_domain: ALPHA } });
    if (url.includes(`${BETA}/admin/api/`)) return json({ shop: { domain: BETA, myshopify_domain: BETA } });
    return json({ error: { message: `unexpected ${url.split('?')[0]}` } }, 404);
  })
}));
vi.mock('../src/services/fb-user-token.service', () => ({ getRawToken: async () => 'user-token' }));
vi.mock('../src/services/fb-metrics-store.service', () => ({
  syncCampaignMetricsForUser: async () => ({ accounts: 0, days: 0, written: 0, errors: 0 }),
  readStoreMetricsForDay: async () => ({ hasData: false }),
  syncAccountDay: async () => ({ written: 0 })
}));

let ownerId = '', storeA = '', storeB = '';
let automap: typeof import('../src/services/campaign-automap.service');
let mapping: typeof import('../src/services/campaign-mapping.service');

beforeAll(async () => {
  if (!live || !db) return;
  ownerId = (await db.user.create({ data: { email: `automap-${S}@test.local`, password: 'x', isVerified: true, status: 'ACTIVE' } })).id;
  storeA = (await db.shopifyStore.create({ data: { userId: ownerId, storeDomain: ALPHA, name: 'Alpha', accessToken: 'plain', isActive: true } })).id;
  storeB = (await db.shopifyStore.create({ data: { userId: ownerId, storeDomain: BETA, name: 'Beta', accessToken: 'plain', isActive: true } })).id;

  // c4: no landing URL — two store-B orders carry its name in utm_campaign.
  for (const n of [1, 2]) {
    await db.order.create({
      data: {
        userId: ownerId, storeId: storeB, shopifyOrderId: `${S}-o${n}`, orderNumber: `#${n}`, totalAmount: 10,
        currency: 'USD', status: 'paid', processedAt: new Date(), utmCampaign: `C4 ${S}`
      }
    });
  }
  // c5 mapped by hand to A; c7 auto-mapped to A earlier; c6 removed by hand.
  await db.campaignStoreMapping.create({ data: { campaignId: C(5), campaignName: 'c5', accountId: ACCOUNT, userId: ownerId, storeId: storeA, source: 'manual' } });
  await db.campaignStoreMapping.create({ data: { campaignId: C(7), campaignName: 'c7', accountId: ACCOUNT, userId: ownerId, storeId: storeA, source: 'auto_url', matchedOn: 'old' } });
  await db.campaignAutoMapSkip.create({ data: { campaignId: C(6), userId: ownerId } });

  automap = await import('../src/services/campaign-automap.service');
  mapping = await import('../src/services/campaign-mapping.service');
});

afterAll(async () => { await db?.$disconnect(); });

const mapOf = async (n: number) => db!.campaignStoreMapping.findUnique({ where: { campaignId: C(n) } });

describe('auto-map run', () => {
  maybe()('maps by URL, post link and UTM; keeps manual; honours removals; flags conflicts', async () => {
    const r = await automap.autoMapCampaigns({ ownerId, refreshDomains: true });

    expect(r.errors).toEqual([]);
    expect(r.campaignsSeen).toBe(7);
    const mappedIds = r.mapped.map(m => m.campaignId).sort();
    expect(mappedIds).toEqual([C(1), C(3), C(4)].sort());

    expect(await mapOf(1)).toMatchObject({ storeId: storeA, source: 'auto_url', userId: ownerId, accountId: ACCOUNT });
    expect((await mapOf(1))!.matchedOn).toContain(ALPHA_CUSTOM);
    expect(await mapOf(3)).toMatchObject({ storeId: storeB, source: 'auto_url' });
    expect(await mapOf(4)).toMatchObject({ storeId: storeB, source: 'auto_utm' });
    expect((await mapOf(4))!.matchedOn).toMatch(/utm_campaign=c4 .* \(2 orders\)/);

    expect(await mapOf(2)).toBeNull();
    expect(r.conflicts.map(c => c.campaignId)).toEqual([C(2)]);

    expect(await mapOf(5)).toMatchObject({ storeId: storeA, source: 'manual' });
    expect(r.keptManual).toBe(1);

    expect(await mapOf(6)).toBeNull();
    expect(r.skippedByUser).toBe(1);

    expect(await mapOf(7)).toMatchObject({ storeId: storeB, source: 'auto_url' });
    expect(r.moved).toEqual([expect.objectContaining({ campaignId: C(7), storeDomain: BETA, previousStoreDomain: ALPHA })]);

    const alpha = await db!.shopifyStore.findUnique({ where: { id: storeA } });
    expect(alpha!.domains.sort()).toEqual([ALPHA, ALPHA_CUSTOM].sort());
    expect(alpha!.domainsCheckedAt).toBeTruthy();
  });

  maybe()('a second run changes nothing', async () => {
    const r = await automap.autoMapCampaigns({ ownerId });
    expect(r.mapped).toEqual([]);
    expect(r.moved).toEqual([]);
    expect(r.alreadyMapped).toBe(4); // c1, c3, c4, c7
  });

  maybe()('a campaign taken off by hand is not mapped again; re-mapping it by hand clears that', async () => {
    await mapping.setMapping({ userId: ownerId, campaignId: C(1), accountId: ACCOUNT, storeId: null });
    expect(await db!.campaignAutoMapSkip.findUnique({ where: { campaignId: C(1) } })).toBeTruthy();
    const r = await automap.autoMapCampaigns({ ownerId });
    expect(await mapOf(1)).toBeNull();
    expect(r.skippedByUser).toBe(2);

    await mapping.setMapping({ userId: ownerId, campaignId: C(1), accountId: ACCOUNT, storeId: storeB });
    expect(await db!.campaignAutoMapSkip.findUnique({ where: { campaignId: C(1) } })).toBeNull();
    expect(await mapOf(1)).toMatchObject({ storeId: storeB, source: 'manual' });
  });

  maybe()('moving an auto mapping by hand makes it manual', async () => {
    await mapping.saveCampaignsForStore({ userId: ownerId, storeId: storeA, campaigns: [{ campaignId: C(5), accountId: ACCOUNT }, { campaignId: C(3), accountId: ACCOUNT }] });
    expect(await mapOf(3)).toMatchObject({ storeId: storeA, source: 'manual', matchedOn: null });
    const r = await automap.autoMapCampaigns({ ownerId });
    expect(await mapOf(3)).toMatchObject({ storeId: storeA, source: 'manual' }); // URL says B, but a person chose A
    expect(r.moved).toEqual([]);
  });
});
