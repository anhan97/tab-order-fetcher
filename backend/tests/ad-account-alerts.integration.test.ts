/**
 * Ad account alerts end to end on a real Postgres: settings through the real
 * routes, the check through the real service. Meta and Telegram are faked at
 * the fetch boundary.
 *
 * OPT-IN like the other *.integration tests: TEST_DATABASE_URL and
 * DATABASE_URL must both point at the same throwaway, migrated database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import { request, type Server } from 'http';
import { AddressInfo } from 'net';
import { PrismaClient } from '@prisma/client';
import jwt from 'jsonwebtoken';

delete process.env.TELEGRAM_BOT_TOKEN;

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const db = TEST_DB_URL ? new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } }) : null;

let live = false;
if (!db) {
  console.warn('[ad-alerts] TEST_DATABASE_URL not set — skipping');
} else if (process.env.DATABASE_URL !== TEST_DB_URL) {
  console.warn('[ad-alerts] DATABASE_URL must equal TEST_DATABASE_URL — skipping');
} else {
  try {
    await db.$queryRaw`SELECT "thresholdLevel" FROM "AdAccountWatch" LIMIT 1`;
    live = true;
  } catch (e: any) {
    console.warn('[ad-alerts] test DB unreachable or un-migrated — skipping:', String(e?.message).slice(0, 160));
  }
}
const maybe = () => (live ? it : it.skip);

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const DOMAIN = `adalerts-${suffix}.myshopify.com`;
const SECRET = process.env.JWT_SECRET || 'default-secret';
const BOT = '123456789:AAFakeTokenForTestsOnly_abcdefghijklmnop';
const rand = () => String(100_000_000_000 + Math.floor(Math.random() * 800_000_000_000));
const ACCOUNT = rand();
const QUIET = rand();

let ownerId = '', managerId = '', viewerId = '', storeId = '';
let server: Server;
let base = '';

// ── Fake Meta + Telegram ─────────────────────────────────────────────────────
const sent: string[] = [];
const meta = new Map<string, any>();
const metaCalls: string[] = [];
/** When set, only this token may read this account. */
let tokenGate: { account: string; token: string } | null = null;
const realFetch = globalThis.fetch;
function fakeFetch(input: any, init?: any): Promise<Response> {
  const url = String(input);
  const reply = (json: any, status = 200) => Promise.resolve(new Response(JSON.stringify(json), { status }));
  if (url.startsWith('https://api.telegram.org/')) {
    const method = url.split('/').pop()!;
    if (method === 'getMe') return reply({ ok: true, result: { username: 'shop_alert_bot', first_name: 'Alerts' } });
    if (method === 'sendMessage') sent.push(JSON.parse(init.body).text);
    return reply({ ok: true, result: { message_id: 1 } });
  }
  if (url.startsWith('https://graph.facebook.com/')) {
    const id = /act_(\d+)/.exec(url)?.[1] ?? '';
    metaCalls.push(id);
    if (tokenGate && tokenGate.account === id && !url.includes(`access_token=${tokenGate.token}`)) {
      return reply({ error: { message: 'Unsupported get request. Object does not exist or missing permissions', code: 100 } }, 400);
    }
    const answer = meta.get(id);
    if (!answer) return reply({ error: { message: 'Unsupported get request', code: 100 } }, 400);
    if (answer.error) return reply(answer, 400);
    return reply(answer);
  }
  return realFetch(input, init);
}

const billing = (over: Record<string, unknown> = {}) => ({
  name: 'Hairzo US', currency: 'USD', account_status: 1, is_prepay_account: false,
  balance: '1000', amount_spent: '50000', spend_cap: '0',
  adspaymentcycle: { data: [{ threshold_amount: 25000 }] },
  ...over
});

const token = (id: string) => jwt.sign({ id, status: 'ACTIVE' }, SECRET);
function call(path: string, method: string, as: string, body?: unknown): Promise<{ status: number; json: any }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token(as)}`,
        'X-Shopify-Store-Domain': DOMAIN,
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, res => {
      let data = '';
      res.on('data', c => (data += c));
      res.on('end', () => {
        let json: any = data;
        try { json = JSON.parse(data); } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

let checkStore: typeof import('../src/services/ad-account-alerts.service').checkStore;
let checkAllStores: typeof import('../src/services/ad-account-alerts.service').checkAllStores;
const run = () => checkStore(storeId, { notify: true });
const watch = (adAccountId = ACCOUNT) => db!.adAccountWatch.findUnique({ where: { storeId_adAccountId: { storeId, adAccountId } } });

beforeAll(async () => {
  if (!live || !db) return;
  vi.stubGlobal('fetch', fakeFetch);
  const mk = async (who: string) => (await db.user.create({
    data: { email: `${who}-${suffix}@adalerts.test`, password: 'x', isVerified: true, status: 'ACTIVE' }
  })).id;
  ownerId = await mk('owner');
  managerId = await mk('manager');
  viewerId = await mk('viewer');
  storeId = (await db.shopifyStore.create({
    data: { userId: ownerId, storeDomain: DOMAIN, accessToken: 'blob', isActive: true, name: 'Test Shop' }
  })).id;
  await db.storeMember.create({ data: { userId: managerId, storeId, role: 'manager' } });
  await db.storeMember.create({ data: { userId: viewerId, storeId, role: 'viewer' } });
  await db.userFacebookConnection.create({ data: { userId: ownerId, fbAppId: `app-${suffix}`, accessToken: 'fb-token', fbUserId: '1' } });
  await db.campaignStoreMapping.create({ data: { campaignId: `c-${suffix}-1`, accountId: ACCOUNT, userId: ownerId, storeId } });
  await db.campaignStoreMapping.create({ data: { campaignId: `c-${suffix}-2`, accountId: `act_${QUIET}`, userId: ownerId, storeId } });

  ({ checkStore, checkAllStores } = await import('../src/services/ad-account-alerts.service'));
  const { default: notificationsRoutes } = await import('../src/routes/notifications.routes');
  const app = express();
  app.use(express.json());
  app.use('/api/notifications', notificationsRoutes);
  await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  sent.length = 0;
  metaCalls.length = 0;
  meta.clear();
  meta.set(ACCOUNT, billing());
  meta.set(QUIET, billing({ name: 'Quiet account' }));
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (server) await new Promise<void>(r => server.close(() => r()));
  if (!db) return;
  try {
    if (live) {
      const stores = await db.shopifyStore.findMany({
        where: { storeDomain: { startsWith: 'adalerts-', endsWith: '.myshopify.com' } },
        select: { id: true }
      });
      const storeIds = stores.map(s => s.id);
      await db.adAccountWatch.deleteMany({ where: { storeId: { in: storeIds } } });
      await db.campaignStoreMapping.deleteMany({ where: { storeId: { in: storeIds } } });
      await db.storeMember.deleteMany({ where: { storeId: { in: storeIds } } });
      await db.auditLog.deleteMany({ where: { target: { in: storeIds } } }).catch(() => undefined);
      await db.shopifyStore.deleteMany({ where: { id: { in: storeIds } } });
      await db.userFacebookConnection.deleteMany({ where: { user: { email: { endsWith: '@adalerts.test' } } } });
      await db.user.deleteMany({ where: { email: { endsWith: '@adalerts.test' } } });
    }
  } finally {
    await db.$disconnect();
  }
});

describe('settings', () => {
  maybe()('turning the alerts on needs a chat and a bot; the level is kept within bounds', async () => {
    const noChat = await call('/api/notifications/telegram', 'PUT', ownerId, { enabled: false, adAlerts: true });
    expect(noChat.status).toBe(400);

    const ok = await call('/api/notifications/telegram', 'PUT', ownerId, { enabled: false, chatId: '-100555', botToken: BOT, adAlerts: true, adAlertPercent: 150 });
    expect(ok.status).toBe(200);
    const got = await call('/api/notifications/telegram', 'GET', ownerId);
    expect(got.json).toMatchObject({ enabled: false, adAlerts: true, adAlertPercent: 99 });

    // An older client that does not know the fields leaves them alone.
    await call('/api/notifications/telegram', 'PUT', ownerId, { enabled: false, chatId: '-100555' });
    expect((await call('/api/notifications/telegram', 'GET', ownerId)).json).toMatchObject({ adAlerts: true, adAlertPercent: 99 });

    await call('/api/notifications/telegram', 'PUT', ownerId, { enabled: false, chatId: '-100555', adAlerts: true, adAlertPercent: 80 });
  });

  maybe()('the ad account figures need the Facebook side: a manager without it gets nothing', async () => {
    expect((await call('/api/notifications/ad-accounts', 'GET', viewerId)).status).toBe(403);
    expect((await call('/api/notifications/ad-accounts', 'GET', managerId)).status).toBe(403);
    expect((await call(`/api/notifications/ad-accounts/${ACCOUNT}`, 'PUT', managerId, { muted: true })).status).toBe(403);

    const owner = await call('/api/notifications/ad-accounts', 'GET', ownerId);
    expect(owner.status).toBe(200);
    // Both mapped accounts, the act_ prefix dropped.
    expect(owner.json.accounts.map((a: any) => a.adAccountId).sort()).toEqual([ACCOUNT, QUIET].sort());
  });
});

describe('checking', () => {
  maybe()('"Check now" reads the figures and sends nothing', async () => {
    meta.set(ACCOUNT, billing({ balance: '21240' }));
    const r = await call('/api/notifications/ad-accounts/check', 'POST', ownerId);
    expect(r.status).toBe(200);
    const account = r.json.accounts.find((a: any) => a.adAccountId === ACCOUNT);
    expect(account).toMatchObject({ name: 'Hairzo US', balance: '212.40 USD', threshold: '250.00 USD', thresholdPercent: 84.9, thresholdSource: 'meta', statusLabel: 'Active' });
    expect(sent).toEqual([]);
    // …and does not use up the warning: the scheduler still sends it.
    expect((await watch())!.thresholdLevel).toBe(0);
  });

  maybe()('warns once when the billing threshold is near, again in the next cycle', async () => {
    meta.set(ACCOUNT, billing({ balance: '21240' }));
    expect(await run()).toMatchObject({ accounts: 2, alerts: 1, errors: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Billing threshold almost reached');
    expect(sent[0]).toContain('Test Shop');
    expect(sent[0]).toContain('<b>212.40 USD</b> of 250.00 USD (84%)');

    await run();
    expect(sent).toHaveLength(1);

    meta.set(ACCOUNT, billing({ balance: '300' })); // charged
    await run();
    meta.set(ACCOUNT, billing({ balance: '24000' }));
    await run();
    expect(sent).toHaveLength(2);
    meta.set(ACCOUNT, billing());
    await run();
  });

  maybe()('one Graph call per account per run', async () => {
    await run();
    expect(metaCalls.sort()).toEqual([ACCOUNT, QUIET].sort());
  });

  maybe()('a muted account stays quiet, and speaks up once unmuted', async () => {
    expect((await call(`/api/notifications/ad-accounts/${ACCOUNT}`, 'PUT', ownerId, { muted: true })).status).toBe(200);
    meta.set(ACCOUNT, billing({ balance: '24000' }));
    await run();
    expect(sent).toEqual([]);

    await call(`/api/notifications/ad-accounts/${ACCOUNT}`, 'PUT', ownerId, { muted: false });
    await run();
    expect(sent).toHaveLength(1);
    meta.set(ACCOUNT, billing());
    await run();
  });

  maybe()('Meta keeps the threshold to itself: the typed one is used', async () => {
    meta.set(ACCOUNT, billing({ balance: '80000', adspaymentcycle: undefined }));
    await run();
    expect(sent).toEqual([]);
    const before = (await call('/api/notifications/ad-accounts', 'GET', ownerId)).json.accounts.find((a: any) => a.adAccountId === ACCOUNT);
    expect(before).toMatchObject({ threshold: null, thresholdSource: null, balance: '800.00 USD' });

    expect((await call(`/api/notifications/ad-accounts/${ACCOUNT}`, 'PUT', ownerId, { manualThreshold: 'lots' })).status).toBe(400);
    const saved = await call(`/api/notifications/ad-accounts/${ACCOUNT}`, 'PUT', ownerId, { manualThreshold: '900' });
    expect(saved.json.accounts.find((a: any) => a.adAccountId === ACCOUNT)).toMatchObject({ threshold: '900.00 USD', thresholdSource: 'manual', thresholdPercent: 88.8 });

    await run();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('<b>800.00 USD</b> of 900.00 USD (88%)');

    await call(`/api/notifications/ad-accounts/${ACCOUNT}`, 'PUT', ownerId, { manualThreshold: null });
    meta.set(ACCOUNT, billing());
    await run();
  });

  maybe()('spending limit: near, then reached', async () => {
    meta.set(ACCOUNT, billing({ amount_spent: '92000', spend_cap: '100000' }));
    await run();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Account spending limit almost used up');
    expect(sent[0]).toContain('80.00 USD left');

    meta.set(ACCOUNT, billing({ amount_spent: '100000', spend_cap: '100000' }));
    await run();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('ads have stopped');
    meta.set(ACCOUNT, billing());
    await run();
  });

  maybe()('the account stops delivering, then recovers', async () => {
    meta.set(ACCOUNT, billing({ account_status: 3 }));
    await run();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Ad account stopped delivering');
    expect(sent[0]).toContain('Unsettled — a payment failed');
    await run();
    expect(sent).toHaveLength(1);

    meta.set(ACCOUNT, billing());
    await run();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('active again');
  });

  maybe()('an account Meta will not show is reported, and does not stop the others', async () => {
    meta.set(ACCOUNT, { error: { message: 'Error validating access token: session expired', code: 190 } });
    meta.set(QUIET, billing({ name: 'Quiet account', balance: '24900' }));
    const r = await run();
    expect(r).toMatchObject({ errors: 1, alerts: 1 });
    expect((await watch())!.lastError).toContain('session expired');
    const listed = (await call('/api/notifications/ad-accounts', 'GET', ownerId)).json.accounts.find((a: any) => a.adAccountId === ACCOUNT);
    expect(listed.error).toContain('session expired');

    meta.set(ACCOUNT, billing());
    meta.set(QUIET, billing({ name: 'Quiet account' }));
    await run();
    expect((await watch())!.lastError).toBeNull();
  });

  maybe()('an account only a second Facebook login of the owner can read is still read', async () => {
    await db!.userFacebookConnection.create({ data: { userId: ownerId, fbAppId: `app2-${suffix}`, accessToken: 'second-token', fbUserId: '2' } });
    tokenGate = { account: ACCOUNT, token: 'second-token' };
    try {
      meta.set(ACCOUNT, billing({ balance: '24000' }));
      expect(await run()).toMatchObject({ errors: 0, alerts: 1 });
      expect((await watch())!.lastError).toBeNull();
    } finally {
      tokenGate = null;
      await db!.userFacebookConnection.deleteMany({ where: { userId: ownerId, fbAppId: `app2-${suffix}` } });
    }
    meta.set(ACCOUNT, billing());
    await run();
  });

  maybe()('switched off: the scheduler leaves the store alone', async () => {
    meta.set(ACCOUNT, billing({ balance: '24000' }));
    await call('/api/notifications/telegram', 'PUT', ownerId, { enabled: false, chatId: '-100555', adAlerts: false });
    await checkAllStores();
    expect(metaCalls.filter(id => id === ACCOUNT)).toEqual([]);
    expect(sent).toEqual([]);

    await call('/api/notifications/telegram', 'PUT', ownerId, { enabled: false, chatId: '-100555', adAlerts: true });
    await checkAllStores();
    expect(sent.filter(m => m.includes('Test Shop'))).toHaveLength(1);
  });
});
