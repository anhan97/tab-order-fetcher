/**
 * Store-metrics MCP end to end: API tokens made through /api/api-tokens, then
 * every tool over POST /api/mcp — store scoping, token store limits, fee
 * masking and the facebook.view gate for a granted member, and revocation.
 *
 * OPT-IN like the other *.integration tests: TEST_DATABASE_URL and
 * DATABASE_URL must both point at the same throwaway, migrated database.
 * Rows are suffixed per run and left in place (no cleanup deletes).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { request as httpRequest, type Server } from 'http';
import type { AddressInfo } from 'net';
import { PrismaClient } from '@prisma/client';
import jwt from 'jsonwebtoken';

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const db = TEST_DB_URL ? new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } }) : null;

let live = false;
if (!db) {
  console.warn('[mcp.integration] TEST_DATABASE_URL not set — skipping');
} else if (process.env.DATABASE_URL !== TEST_DB_URL) {
  console.warn('[mcp.integration] DATABASE_URL must equal TEST_DATABASE_URL — skipping');
} else {
  try {
    await db.$queryRaw`SELECT 1 FROM "ApiToken" LIMIT 1`;
    live = true;
  } catch (e: any) {
    console.warn('[mcp.integration] test DB unreachable or un-migrated — skipping:', String(e?.message).slice(0, 160));
  }
}
const maybe = () => (live ? it : it.skip);

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const SECRET = process.env.JWT_SECRET || 'default-secret';
const DOMAIN_A = `mcp-a-${suffix}.myshopify.com`;
const DOMAIN_B = `mcp-b-${suffix}.myshopify.com`;
const CAMPAIGN = `c-${suffix}`;
const ACCOUNT = `a-${suffix}`;

let ownerId = '', memberId = '', storeA = '', storeB = '';
let ownerToken = '', ownerTokenId = '', memberToken = '', onlyBToken = '';
let server: Server;
let base = '';

// src/test/setup.ts mocks global fetch, so talk HTTP directly.
function http(path: string, method: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; headers: Record<string, any>; json: any }> {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const h: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (payload) h['Content-Length'] = String(payload.length);
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { method, headers: h }, res => {
      let data = '';
      res.on('data', c => (data += c));
      res.on('end', () => {
        let json: any = data;
        try { json = JSON.parse(data); } catch { /* not json */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const asUser = (id: string) => ({ Authorization: `Bearer ${jwt.sign({ id, status: 'ACTIVE' }, SECRET)}` });
const mcp = (token: string, body: unknown) => http('/api/mcp', 'POST', { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' }, body);

let rpcId = 0;
/** Call a tool; returns { error: text } for tool errors, else the parsed JSON. */
async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await mcp(token, { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } });
  expect(r.status).toBe(200);
  const res = r.json.result;
  const text = res.content[0].text;
  return res.isError ? { error: text } : JSON.parse(text);
}

const D = (s: string) => new Date(`${s}T00:00:00Z`);
const at = (s: string) => new Date(s);

beforeAll(async () => {
  if (!live || !db) return;
  const mkUser = async (who: string) => (await db.user.create({
    data: { email: `${who}-${suffix}@mcp.test`, password: 'x', isVerified: true, status: 'ACTIVE' }
  })).id;
  ownerId = await mkUser('owner');
  memberId = await mkUser('member');
  storeA = (await db.shopifyStore.create({ data: { userId: ownerId, storeDomain: DOMAIN_A, name: 'Alpha', accessToken: 'blob', isActive: true } })).id;
  storeB = (await db.shopifyStore.create({ data: { userId: ownerId, storeDomain: DOMAIN_B, name: 'Beta', accessToken: 'blob', isActive: true } })).id;
  // Granted member: plain viewer — no fees.view, no facebook.view.
  await db.storeMember.create({ data: { userId: memberId, storeId: storeA, role: 'viewer', permissions: [] } });

  // Three stored P&L days in the past (outside the live-recompute window).
  const days = [
    { date: '2026-03-02', net: 1000, cogs: 300, fees: 30, fb: 400, orders: 20 },
    { date: '2026-03-03', net: 500, cogs: 150, fees: 15, fb: 300, orders: 10 },
    { date: '2026-03-04', net: 800, cogs: 240, fees: 24, fb: 200, orders: 16 }
  ];
  for (const d of days) {
    const gross = d.net - d.cogs - d.fees;
    await db.dailyPLSnapshot.create({
      data: {
        userId: ownerId, storeId: storeA, date: D(d.date), grossRevenue: d.net, netRevenue: d.net,
        basecost: d.cogs, paymentFees: d.fees, fbAdSpend: d.fb, grossProfit: gross, netProfit: gross - d.fb,
        orderCount: d.orders, isFinalized: true
      }
    });
  }

  // Orders: two products, a refund, a same-day cancellation, UTM on two orders.
  const order = async (n: number, processedAt: string, o: Record<string, any>, items: Array<{ title: string; variantId: bigint | null; qty: number; price: number; cost: number | null }>) => {
    await db.order.create({
      data: {
        userId: ownerId, storeId: storeA, shopifyOrderId: `${suffix}-${n}`, orderNumber: `#${1000 + n}`,
        totalAmount: o.total, currency: 'USD', status: o.status ?? 'paid', processedAt: at(processedAt),
        customerEmail: 'secret@customer.test', customerName: 'Secret Person',
        cancelledAt: o.cancelledAt ? at(o.cancelledAt) : null, totalRefunded: o.refunded ?? 0,
        paymentGateway: 'shopify_payments', paymentFee: o.fee ?? 1, shippingCountryCode: o.country ?? 'US',
        utmSource: o.utm ? 'facebook' : null, utmCampaign: o.utm ?? null,
        fulfillStatus: o.fulfill ?? 'PENDING', shippedAt: o.shippedAt ? at(o.shippedAt) : null,
        lineItems: {
          create: items.map((li, i) => ({
            shopifyLineItemId: `${suffix}-${n}-${i}`, title: li.title, variantId: li.variantId, productId: li.variantId ? li.variantId / 10n : null,
            quantity: li.qty, price: li.price, totalDiscount: 0, unitBasecost: li.cost
          }))
        }
      }
    });
  };
  await order(1, '2026-03-02T15:00:00Z', { total: 60, utm: CAMPAIGN, fulfill: 'SHIPPED', shippedAt: '2026-03-04T10:00:00Z' }, [{ title: 'Mug', variantId: 11n, qty: 2, price: 30, cost: 8 }]);
  await order(2, '2026-03-03T15:00:00Z', { total: 30, refunded: 30, status: 'refunded', utm: CAMPAIGN.toUpperCase() }, [{ title: 'Mug', variantId: 11n, qty: 1, price: 30, cost: 8 }]);
  await order(3, '2026-03-03T16:00:00Z', { total: 50, country: 'CA' }, [{ title: 'Poster', variantId: 22n, qty: 1, price: 50, cost: null }]);
  await order(4, '2026-03-04T15:00:00Z', { total: 999, cancelledAt: '2026-03-04T18:00:00Z' }, [{ title: 'Mug', variantId: 11n, qty: 10, price: 99.9, cost: 8 }]);

  await db.operatingCost.create({ data: { userId: ownerId, storeId: storeA, date: D('2026-03-03'), category: 'app_fee', description: 'Reviews app', amount: 29 } });
  await db.operatingCost.create({ data: { userId: ownerId, storeId: storeA, date: D('2026-03-04'), category: 'salary', description: 'VA', amount: 100 } });

  await db.campaignStoreMapping.create({ data: { campaignId: CAMPAIGN, campaignName: 'Mug - Broad', accountId: ACCOUNT, userId: ownerId, storeId: storeA } });
  for (const [date, spend, purchases, value] of [['2026-03-02', 400, 3, 150], ['2026-03-03', 300, 2, 90]] as const) {
    await db.fbCampaignDailyMetric.create({
      data: {
        userId: ownerId, accountId: ACCOUNT, campaignId: CAMPAIGN, campaignName: 'Mug - Broad', date: D(date),
        spend, impressions: 10000n, clicks: 200n, linkClicks: 150n, purchases, purchaseValue: value
      }
    });
  }

  const [{ default: mcpRoutes }, { default: apiTokensRoutes }] = await Promise.all([
    import('../src/routes/mcp.routes'),
    import('../src/routes/api-tokens.routes')
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api/mcp', mcpRoutes);
  app.use('/api/api-tokens', apiTokensRoutes);
  await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>(r => server.close(() => r()));
  await db?.$disconnect();
});

const RANGE = { from: '2026-03-02', to: '2026-03-04', tz: 'UTC' };

describe('API tokens', () => {
  maybe()('are created through /api/api-tokens and shown once', async () => {
    const r = await http('/api/api-tokens', 'POST', asUser(ownerId), { name: 'Analyst agent' });
    expect(r.status).toBe(201);
    expect(r.json.token).toMatch(/^mcp_/);
    expect(r.json.apiToken).not.toHaveProperty('tokenHash');
    ownerToken = r.json.token;
    ownerTokenId = r.json.apiToken.id;

    memberToken = (await http('/api/api-tokens', 'POST', asUser(memberId), { name: 'member' })).json.token;
    const limited = await http('/api/api-tokens', 'POST', asUser(ownerId), { name: 'only B', storeIds: [storeB], expiresInDays: 30 });
    expect(limited.json.apiToken.storeIds).toEqual([storeB]);
    onlyBToken = limited.json.token;

    const list = await http('/api/api-tokens', 'GET', asUser(ownerId));
    expect(list.json.tokens.map((t: any) => t.name)).toEqual(expect.arrayContaining(['Analyst agent', 'only B']));
    expect(list.json.stores.map((s: any) => s.id).sort()).toEqual([storeA, storeB].sort());
  });

  maybe()('cannot be limited to a store the user cannot open', async () => {
    const r = await http('/api/api-tokens', 'POST', asUser(memberId), { name: 'x', storeIds: [storeB] });
    expect(r.status).toBe(400);
  });
});

describe('MCP transport', () => {
  maybe()('401s without a valid token', async () => {
    const r = await http('/api/mcp', 'POST', {}, { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(r.status).toBe(401);
    expect(r.headers['www-authenticate']).toMatch(/^Bearer /);
    expect((await mcp('mcp_' + 'x'.repeat(43), { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
  });

  maybe()('initializes and lists the tools', async () => {
    const init = await mcp(ownerToken, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    expect(init.json.result.serverInfo.name).toBe('store-metrics');
    expect((await mcp(ownerToken, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    const list = await mcp(ownerToken, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list.json.result.tools.map((t: any) => t.name)).toEqual([
      'list_stores', 'get_pl', 'compare_periods', 'get_product_performance',
      'get_order_stats', 'list_orders', 'get_ad_performance', 'get_costs'
    ]);
    expect((await http('/api/mcp', 'GET', { Authorization: `Bearer ${ownerToken}` })).status).toBe(405);
  });
});

describe('store scoping', () => {
  maybe()('list_stores follows the owner, the grant and the token limit', async () => {
    const owner = await tool(ownerToken, 'list_stores');
    expect(owner.stores.map((s: any) => s.store).sort()).toEqual([DOMAIN_A, DOMAIN_B].sort());
    expect(owner.stores.every((s: any) => s.canSeePaymentFees && s.canSeeFacebookCampaigns)).toBe(true);

    const member = await tool(memberToken, 'list_stores');
    expect(member.stores).toEqual([{ store: DOMAIN_A, name: 'Alpha', access: 'viewer', canSeePaymentFees: false, canSeeFacebookCampaigns: false }]);

    expect((await tool(onlyBToken, 'list_stores')).stores.map((s: any) => s.store)).toEqual([DOMAIN_B]);
  });

  maybe()('asks for a store when several are open, refuses one outside the token', async () => {
    expect((await tool(ownerToken, 'get_pl', RANGE)).error).toMatch(/Several stores/);
    expect((await tool(onlyBToken, 'get_pl', { ...RANGE, store: DOMAIN_A })).error).toMatch(/not available/);
    // A member with one store needs no store argument.
    expect((await tool(memberToken, 'get_pl', RANGE)).store).toBe(DOMAIN_A);
  });
});

describe('tools', () => {
  maybe()('get_pl matches the stored days; fees hidden for the member', async () => {
    const owner = await tool(ownerToken, 'get_pl', { ...RANGE, store: 'Alpha' });
    expect(owner.kpis.revenue).toBe(2300);
    expect(owner.kpis.adSpend).toBe(900);
    expect(owner.totals.paymentFees).toBe(69);
    expect(owner.kpis.netProfit).toBe(641); // 2300 − 690 − 69 − 900
    expect(owner.rows.map((r: any) => r.period)).toEqual(['2026-03-02', '2026-03-03', '2026-03-04']);

    const member = await tool(memberToken, 'get_pl', RANGE);
    expect(member.totals.paymentFees).toBeNull();
    expect(member.paymentFeesHidden).toBe(true);
    expect(member.kpis.netProfit).toBe(710); // before payment fees: 641 + 69
  });

  maybe()('compare_periods reports the change', async () => {
    const r = await tool(ownerToken, 'compare_periods', { store: DOMAIN_A, from: '2026-03-04', to: '2026-03-04', tz: 'UTC' });
    expect(r.comparison.range.from).toBe('2026-03-03');
    expect(r.change.revenue).toEqual({ current: 800, previous: 500, delta: 300, deltaPct: 60 });
  });

  maybe()('get_product_performance follows the P&L order rule', async () => {
    const r = await tool(ownerToken, 'get_product_performance', { ...RANGE, store: DOMAIN_A });
    const mug = r.rows.find((x: any) => x.title === 'Mug');
    expect(mug).toMatchObject({ units: 3, orders: 2, revenue: 90, cogs: 24, grossProfit: 66, refundedOrders: 1 }); // order 4 cancelled same day
    expect(r.rows.find((x: any) => x.title === 'Poster')).toMatchObject({ units: 1, unitsMissingCost: 1 });
    expect(r.totals.revenue).toBe(140);
  });

  maybe()('get_order_stats and list_orders, without customer data', async () => {
    const s = await tool(ownerToken, 'get_order_stats', { ...RANGE, store: DOMAIN_A });
    expect(s.totals).toMatchObject({ orders: 3, revenue: 140, cancelledSameDayExcluded: 1 });
    expect(s.refunds.refundedOrders).toBe(1);
    expect(s.topCountries[0]).toMatchObject({ key: 'US', orders: 2 });
    expect(s.paymentGateways[0]).toHaveProperty('fees');
    expect(s.utm.ordersWithUtm).toBe(2);

    const m = await tool(memberToken, 'get_order_stats', RANGE);
    expect(m.paymentGateways[0]).not.toHaveProperty('fees');

    const l = await tool(ownerToken, 'list_orders', { ...RANGE, store: DOMAIN_A, refundedOnly: true });
    expect(l.orders.map((o: any) => o.order)).toEqual(['#1002']);
    const raw = JSON.stringify(l);
    expect(raw).not.toContain('secret@customer.test');
    expect(raw).not.toContain('Secret Person');

    const missing = await tool(ownerToken, 'list_orders', { store: DOMAIN_A, issue: 'missing_cost' });
    expect(missing.orders.map((o: any) => o.order)).toContain('#1003');
  });

  maybe()('get_ad_performance joins Meta numbers with UTM-attributed orders; member is refused', async () => {
    const r = await tool(ownerToken, 'get_ad_performance', { ...RANGE, store: DOMAIN_A });
    expect(r.campaigns[0]).toMatchObject({ campaignId: CAMPAIGN, spend: 700, metaPurchases: 5, metaPurchaseValue: 240, storeOrdersUtm: 2, storeRevenueUtm: 90 });
    expect(r.totals.storeOrders).toBe(46);
    expect((await tool(memberToken, 'get_ad_performance', RANGE)).error).toMatch(/facebook\.view/);
  });

  maybe()('get_costs lists operating costs; gateway fees only with fees.view', async () => {
    const r = await tool(ownerToken, 'get_costs', { ...RANGE, store: DOMAIN_A });
    expect(r.operatingCosts.byCategory.map((c: any) => [c.category, c.total])).toEqual([['salary', 100], ['app_fee', 29]]);
    expect(r.missingCogs.topProducts).toEqual([{ title: 'Poster', units: 1 }]);
    expect(Array.isArray(r.paymentFeesByGateway)).toBe(true);
    expect(r.summary.cogsPct).toBe(30);
    expect(typeof (await tool(memberToken, 'get_costs', RANGE)).paymentFeesByGateway).toBe('string');
  });

  maybe()('range=today runs the live path', async () => {
    const r = await tool(ownerToken, 'get_pl', { store: DOMAIN_B, range: 'today' });
    expect(r.range.days).toBe(1);
    expect(r.range.includesToday).toBe(true);
    expect(r.todayLive).toHaveProperty('computedAt');
  });
});

describe('revocation', () => {
  maybe()('a revoked token stops working at once', async () => {
    const r = await http(`/api/api-tokens/${ownerTokenId}/revoke`, 'POST', asUser(ownerId), {});
    expect(r.status).toBe(200);
    expect(r.json.apiToken.revokedAt).toBeTruthy();
    expect((await mcp(ownerToken, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
    // Someone else's token id is not found.
    expect((await http(`/api/api-tokens/${ownerTokenId}/revoke`, 'POST', asUser(memberId), {})).status).toBe(404);
  });
});
