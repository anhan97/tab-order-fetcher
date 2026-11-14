/**
 * Ad account alerts to Telegram, per store.
 *
 * Watches the ad accounts that run ads for a store (campaigns mapped to it,
 * or launched for it from the Ads Launcher) and posts to the store's chat when:
 *
 *   • unbilled spend nears the BILLING THRESHOLD — Meta is about to charge the
 *     payment method, and a failed charge stops every ad in the account
 *   • spend nears / reaches the ACCOUNT SPENDING LIMIT — ads stop at the limit
 *   • the account stops delivering (payment failed, disabled…) or recovers
 *
 * Once per event: what has been announced is kept on the AdAccountWatch row
 * and cleared when the figure drops back (the threshold was charged, the
 * limit was raised), so the next cycle announces again.
 *
 * Meta does not document the billing threshold (`adspaymentcycle`). When our
 * token cannot read it the account is still watched, and the user can type the
 * threshold shown in Ads Manager (manualThreshold).
 */
import { PrismaClient } from '@prisma/client';
import { FACEBOOK_CONFIG } from '../config/facebook';
import { isDemoAccount } from '../ads-launcher/fake-meta-ads-writer';
import * as userToken from './fb-user-token.service';
import * as pool from './fb-system-token.service';
import { botTokenFor, sendMessage } from './telegram.service';

const prisma = new PrismaClient();

export const DEFAULT_ALERT_PERCENT = 80;
export const MIN_ALERT_PERCENT = 10;
export const MAX_ALERT_PERCENT = 99;
/** A limit must fall this many points under the alert level to re-arm. */
const REARM_POINTS = 10;

// ─── Money ──────────────────────────────────────────────────────────────────

/** Currencies Meta counts in whole units (offset 1); every other one in 1/100. */
const WHOLE_UNIT_CURRENCIES = new Set(['CLP', 'COP', 'CRC', 'HUF', 'ISK', 'IDR', 'JPY', 'KRW', 'PYG', 'TWD', 'VND']);

export const minorPerMajor = (currency: string | null | undefined) =>
  WHOLE_UNIT_CURRENCIES.has(String(currency ?? '').toUpperCase()) ? 1 : 100;

/** Meta money ("12345", 12345) → bigint minor units; null when absent or junk. */
export function toMinor(v: unknown): bigint | null {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  if (!/^-?\d+$/.test(s)) return null;
  return BigInt(s);
}

/** What the user typed ("250", "250.50") → minor units of that currency. */
export function majorToMinor(amount: string | null | undefined, currency: string | null | undefined): bigint | null {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(amount ?? '').trim());
  if (!m) return null;
  if (minorPerMajor(currency) === 1) return BigInt(m[1]);
  return BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
}

export function formatMoney(minor: bigint, currency: string | null | undefined): string {
  const per = minorPerMajor(currency);
  const value = Number(minor) / per;
  const digits = per === 1 ? 0 : 2;
  const number = value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return currency ? `${number} ${currency}` : number;
}

/** used / limit as a percentage with one decimal; null without a real limit. */
export function usagePercent(used: bigint | null, limit: bigint | null): number | null {
  if (used === null || limit === null || limit <= 0n) return null;
  return Number((used * 1000n) / limit) / 10;
}

// ─── Reading Meta ───────────────────────────────────────────────────────────

export interface BillingSnapshot {
  adAccountId: string;
  name: string | null;
  currency: string | null;
  accountStatus: number | null;
  isPrepay: boolean | null;
  balance: bigint | null;
  /** Billing threshold; null when Meta did not return it. */
  threshold: bigint | null;
  amountSpent: bigint | null;
  /** Account spending limit; null when there is none. */
  spendCap: bigint | null;
}

export class MetaReadError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
    this.name = 'MetaReadError';
  }
}

type FetchFn = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

const CORE_FIELDS = 'id,name,currency,account_status,balance,amount_spent,spend_cap,is_prepay_account';
const THRESHOLD_FIELD = 'adspaymentcycle{threshold_amount}';
/** Token expired / revoked, and rate limits: asking again for fewer fields will not help. */
const NO_RETRY_CODES = new Set([190, 4, 17, 32, 613, 80000, 80004]);

async function graphGet(fetchFn: FetchFn, adAccountId: string, fields: string, token: string): Promise<any> {
  const url = `https://graph.facebook.com/${FACEBOOK_CONFIG.version}/act_${adAccountId}?fields=${encodeURIComponent(fields)}&access_token=${encodeURIComponent(token)}`;
  let res: Awaited<ReturnType<FetchFn>>;
  try {
    res = await fetchFn(url);
  } catch (e: any) {
    throw new MetaReadError(`Could not reach Meta: ${e?.message || e}`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.error) {
    throw new MetaReadError(json?.error?.message || `Meta returned HTTP ${res.status}`, json?.error?.code);
  }
  return json;
}

export function parseBilling(adAccountId: string, json: any): BillingSnapshot {
  const cap = toMinor(json?.spend_cap);
  return {
    adAccountId,
    name: typeof json?.name === 'string' ? json.name : null,
    currency: typeof json?.currency === 'string' ? json.currency : null,
    accountStatus: typeof json?.account_status === 'number' ? json.account_status : null,
    isPrepay: typeof json?.is_prepay_account === 'boolean' ? json.is_prepay_account : null,
    balance: toMinor(json?.balance),
    threshold: toMinor(json?.adspaymentcycle?.data?.[0]?.threshold_amount),
    amountSpent: toMinor(json?.amount_spent),
    spendCap: cap !== null && cap > 0n ? cap : null
  };
}

/**
 * One account's billing figures. The threshold field is asked for first and
 * dropped when Meta refuses it, so an account whose threshold we cannot read
 * still reports its balance, spending limit and status.
 */
export async function fetchBilling(token: string, adAccountId: string, fetchFn: FetchFn = fetch as unknown as FetchFn): Promise<BillingSnapshot> {
  try {
    return parseBilling(adAccountId, await graphGet(fetchFn, adAccountId, `${CORE_FIELDS},${THRESHOLD_FIELD}`, token));
  } catch (e) {
    if (e instanceof MetaReadError && e.code !== undefined && !NO_RETRY_CODES.has(e.code)) {
      return parseBilling(adAccountId, await graphGet(fetchFn, adAccountId, CORE_FIELDS, token));
    }
    throw e;
  }
}

// ─── Deciding what to announce ──────────────────────────────────────────────

export type AlertKind = 'threshold' | 'cap_near' | 'cap_reached' | 'status_down' | 'status_up';

export interface WatchMemory {
  thresholdLevel: number;
  capLevel: number;
  statusAlerted: number | null;
  manualThreshold: string | null;
  /** False on the very first look at this account. */
  seenBefore: boolean;
}

export interface Meter {
  used: bigint;
  limit: bigint;
  percent: number;
}

export interface Evaluation {
  alerts: AlertKind[];
  next: { thresholdLevel: number; capLevel: number; statusAlerted: number | null };
  threshold: Meter | null;
  cap: Meter | null;
}

const meter = (used: bigint | null, limit: bigint | null): Meter | null => {
  const percent = usagePercent(used, limit);
  return percent === null ? null : { used: used!, limit: limit!, percent };
};

/** The billing threshold in force: what the user typed, else Meta's. Prepaid accounts have none. */
export function effectiveThreshold(s: BillingSnapshot, manualThreshold: string | null): bigint | null {
  if (s.isPrepay) return null;
  const manual = majorToMinor(manualThreshold, s.currency);
  if (manual !== null && manual > 0n) return manual;
  return s.threshold !== null && s.threshold > 0n ? s.threshold : null;
}

/** Level a meter stands at now; inside the re-arm band it keeps what it had. */
function levelFor(percent: number, alertAt: number, previous: number, top: 1 | 2): number {
  if (top === 2 && percent >= 100) return 2;
  if (percent >= alertAt) return 1;
  if (percent < alertAt - REARM_POINTS) return 0;
  return Math.min(previous, 1);
}

export function evaluate(s: BillingSnapshot, memory: WatchMemory, alertPercent: number): Evaluation {
  const alerts: AlertKind[] = [];
  const next = { thresholdLevel: memory.thresholdLevel, capLevel: memory.capLevel, statusAlerted: memory.statusAlerted };

  const threshold = meter(s.balance, effectiveThreshold(s, memory.manualThreshold));
  if (threshold) {
    next.thresholdLevel = levelFor(threshold.percent, alertPercent, memory.thresholdLevel, 1);
    if (next.thresholdLevel > memory.thresholdLevel) alerts.push('threshold');
  } else {
    next.thresholdLevel = 0;
  }

  const cap = meter(s.amountSpent, s.spendCap);
  if (cap) {
    next.capLevel = levelFor(cap.percent, alertPercent, memory.capLevel, 2);
    if (next.capLevel > memory.capLevel) alerts.push(next.capLevel === 2 ? 'cap_reached' : 'cap_near');
  } else {
    next.capLevel = 0;
  }

  if (s.accountStatus === 1) {
    if (memory.statusAlerted !== null) alerts.push('status_up');
    next.statusAlerted = null;
  } else if (s.accountStatus !== null) {
    // An account that was already down when we first looked is not news.
    if (memory.seenBefore && memory.statusAlerted !== s.accountStatus) alerts.push('status_down');
    next.statusAlerted = s.accountStatus;
  }

  return { alerts, next, threshold, cap };
}

// ─── Wording ────────────────────────────────────────────────────────────────

const STATUS_TEXT: Record<number, string> = {
  1: 'Active',
  2: 'Disabled',
  3: 'Unsettled — a payment failed',
  7: 'Pending risk review',
  8: 'Pending settlement',
  9: 'In grace period — a payment is overdue',
  100: 'Pending closure',
  101: 'Closed'
};

export const statusText = (status: number | null) =>
  status === null ? 'Unknown' : STATUS_TEXT[status] ?? `Status ${status}`;

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const billingLink = (adAccountId: string) =>
  `<a href="https://business.facebook.com/billing_hub/accounts/details?asset_id=${adAccountId}">Open billing</a>`;

export function formatAdAccountAlert(kind: AlertKind, s: BillingSnapshot, e: Evaluation, storeName: string): string {
  const account = `<b>${esc(s.name || `act_${s.adAccountId}`)}</b> · act_${s.adAccountId}`;
  const usage = (m: Meter, label: string) =>
    `${label}: <b>${esc(formatMoney(m.used, s.currency))}</b> of ${esc(formatMoney(m.limit, s.currency))} (${Math.floor(m.percent)}%)`;
  const lines: string[] = [];
  switch (kind) {
    case 'threshold':
      lines.push(`⚠️ <b>Billing threshold almost reached</b> · ${esc(storeName)}`, account, usage(e.threshold!, 'Unbilled spend'),
        'Meta charges the payment method at the threshold. Make sure it has funds — a failed charge stops the ads.');
      break;
    case 'cap_near': {
      const left = e.cap!.limit - e.cap!.used;
      lines.push(`⚠️ <b>Account spending limit almost used up</b> · ${esc(storeName)}`, account,
        `${usage(e.cap!, 'Spent')} — ${esc(formatMoney(left > 0n ? left : 0n, s.currency))} left`,
        'Ads stop when the limit is reached. Raise or reset it in billing settings.');
      break;
    }
    case 'cap_reached':
      lines.push(`⛔ <b>Account spending limit reached — ads have stopped</b> · ${esc(storeName)}`, account, usage(e.cap!, 'Spent'),
        'Raise or reset the limit in billing settings to resume delivery.');
      break;
    case 'status_down':
      lines.push(`⛔ <b>Ad account stopped delivering</b> · ${esc(storeName)}`, account, `Status: <b>${esc(statusText(s.accountStatus))}</b>`);
      break;
    case 'status_up':
      lines.push(`✅ <b>Ad account is active again</b> · ${esc(storeName)}`, account);
      break;
  }
  lines.push(billingLink(s.adAccountId));
  return lines.join('\n');
}

// ─── Checking a store ───────────────────────────────────────────────────────

export interface WatchedAccount {
  adAccountId: string;
  name: string | null;
  currency: string | null;
  accountStatus: number | null;
  statusLabel: string;
  isPrepay: boolean | null;
  /** Major-unit display strings; null when the figure is unknown. */
  balance: string | null;
  threshold: string | null;
  thresholdPercent: number | null;
  /** 'meta' | 'manual' | null (not known — the user can type it). */
  thresholdSource: 'meta' | 'manual' | null;
  manualThreshold: string | null;
  amountSpent: string | null;
  spendCap: string | null;
  capPercent: number | null;
  muted: boolean;
  error: string | null;
  checkedAt: string | null;
}

type WatchRow = NonNullable<Awaited<ReturnType<typeof prisma.adAccountWatch.findFirst>>>;

/** Ad accounts running ads for this store: mapped campaigns + launcher campaigns. */
export async function watchedAccountIds(storeId: string): Promise<string[]> {
  const [mapped, launched] = await Promise.all([
    prisma.campaignStoreMapping.findMany({ where: { storeId }, select: { accountId: true }, distinct: ['accountId'] }),
    prisma.metaCampaign.findMany({ where: { storeId, deletedAt: null }, select: { adAccountId: true }, distinct: ['adAccountId'] })
  ]);
  const ids = new Set<string>();
  for (const m of mapped) ids.add(m.accountId.replace(/^act_/, ''));
  for (const c of launched) ids.add(c.adAccountId.replace(/^act_/, ''));
  // The launcher's demo account is not a Meta account.
  return [...ids].filter(id => /^\d+$/.test(id) && !isDemoAccount(id)).sort();
}

/**
 * Tokens that may reach the account: the store owner's Facebook logins (the
 * default one first — an owner can connect several, each seeing its own ad
 * accounts), then the system pool.
 */
async function tokensFor(ownerId: string, adAccountId: string): Promise<string[]> {
  const out: string[] = [];
  try {
    const personal = await userToken.getRawToken(ownerId);
    if (personal) out.push(personal);
  } catch { /* no connection */ }
  try {
    const others = await prisma.userFacebookConnection.findMany({
      where: { userId: ownerId },
      orderBy: { lastRefreshedAt: 'desc' },
      select: { accessToken: true }
    });
    // "enc:" rows are from an old storage format: the user has to reconnect.
    for (const c of others) if (c.accessToken && !c.accessToken.startsWith('enc:')) out.push(c.accessToken);
  } catch { /* no connection */ }
  try {
    await pool.ensureLoaded();
    if (pool.isPoolConfigured()) out.push(pool.tokenForAccount(adAccountId));
  } catch { /* no pool */ }
  return [...new Set(out)];
}

function toView(row: WatchRow): WatchedAccount {
  const snapshot: BillingSnapshot = {
    adAccountId: row.adAccountId,
    name: row.name,
    currency: row.currency,
    accountStatus: row.accountStatus,
    isPrepay: row.isPrepay,
    balance: toMinor(row.balance),
    threshold: toMinor(row.thresholdAmount),
    amountSpent: toMinor(row.amountSpent),
    spendCap: toMinor(row.spendCap)
  };
  const limit = effectiveThreshold(snapshot, row.manualThreshold);
  const manual = majorToMinor(row.manualThreshold, row.currency);
  const show = (v: bigint | null) => (v === null ? null : formatMoney(v, row.currency));
  return {
    adAccountId: row.adAccountId,
    name: row.name,
    currency: row.currency,
    accountStatus: row.accountStatus,
    statusLabel: statusText(row.accountStatus),
    isPrepay: row.isPrepay,
    balance: show(snapshot.balance),
    threshold: show(limit),
    thresholdPercent: usagePercent(snapshot.balance, limit),
    thresholdSource: limit === null ? null : manual !== null && manual > 0n ? 'manual' : 'meta',
    manualThreshold: row.manualThreshold,
    amountSpent: show(snapshot.amountSpent),
    spendCap: show(snapshot.spendCap),
    capPercent: usagePercent(snapshot.amountSpent, snapshot.spendCap),
    muted: row.muted,
    error: row.lastError,
    checkedAt: row.checkedAt ? row.checkedAt.toISOString() : null
  };
}

/** What the last check saw, for the settings dialog. */
export async function listWatched(storeId: string): Promise<WatchedAccount[]> {
  const ids = await watchedAccountIds(storeId);
  if (ids.length === 0) return [];
  const rows = await prisma.adAccountWatch.findMany({ where: { storeId, adAccountId: { in: ids } } });
  const byId = new Map(rows.map(r => [r.adAccountId, r]));
  return ids.map(id => {
    const row = byId.get(id);
    if (row) return toView(row);
    return {
      adAccountId: id, name: null, currency: null, accountStatus: null, statusLabel: 'Not checked yet', isPrepay: null,
      balance: null, threshold: null, thresholdPercent: null, thresholdSource: null, manualThreshold: null,
      amountSpent: null, spendCap: null, capPercent: null, muted: false, error: null, checkedAt: null
    };
  });
}

export interface CheckOptions {
  /** Send alerts and remember them. Off = refresh the figures only. */
  notify: boolean;
  /** Snapshots already fetched in this run, shared between stores. */
  cache?: Map<string, BillingSnapshot>;
  fetchFn?: FetchFn;
}

export interface CheckResult {
  accounts: number;
  alerts: number;
  errors: number;
}

/**
 * Read every watched account of one store, save what Meta said, and — when
 * `notify` — send what is newly worth announcing. Never throws: one dead
 * account or a Telegram outage must not stop the others.
 */
export async function checkStore(storeId: string, opts: CheckOptions): Promise<CheckResult> {
  const result: CheckResult = { accounts: 0, alerts: 0, errors: 0 };
  const store = await prisma.shopifyStore.findUnique({
    where: { id: storeId },
    select: {
      userId: true, name: true, storeDomain: true,
      telegramChatId: true, telegramBotToken: true, telegramAdAlerts: true, telegramAdAlertPercent: true
    }
  });
  if (!store) return result;

  const ids = await watchedAccountIds(storeId);
  result.accounts = ids.length;
  if (ids.length === 0) return result;

  const bot = botTokenFor(store);
  const canNotify = opts.notify && store.telegramAdAlerts && !!store.telegramChatId && !!bot;
  const percent = clampPercent(store.telegramAdAlertPercent);
  const storeName = store.name || store.storeDomain;
  const existing = new Map((await prisma.adAccountWatch.findMany({ where: { storeId, adAccountId: { in: ids } } })).map(r => [r.adAccountId, r]));

  for (const adAccountId of ids) {
    const row = existing.get(adAccountId) ?? null;
    let snapshot = opts.cache?.get(adAccountId) ?? null;
    let error: string | null = null;
    if (!snapshot) {
      const tokens = await tokensFor(store.userId, adAccountId);
      if (tokens.length === 0) error = 'Connect Facebook to read this ad account';
      for (const token of tokens) {
        try {
          snapshot = await fetchBilling(token, adAccountId, opts.fetchFn);
          error = null;
          break;
        } catch (e: any) {
          error = (e?.message || String(e)).slice(0, 300);
        }
      }
      if (snapshot) opts.cache?.set(adAccountId, snapshot);
    }

    if (!snapshot) {
      result.errors++;
      await prisma.adAccountWatch.upsert({
        where: { storeId_adAccountId: { storeId, adAccountId } },
        create: { storeId, adAccountId, lastError: error, checkedAt: new Date() },
        update: { lastError: error, checkedAt: new Date() }
      });
      continue;
    }

    const figures = {
      name: snapshot.name,
      currency: snapshot.currency,
      accountStatus: snapshot.accountStatus,
      isPrepay: snapshot.isPrepay,
      balance: snapshot.balance?.toString() ?? null,
      thresholdAmount: snapshot.threshold?.toString() ?? null,
      amountSpent: snapshot.amountSpent?.toString() ?? null,
      spendCap: snapshot.spendCap?.toString() ?? null,
      lastError: null,
      checkedAt: new Date()
    };

    let memory: Evaluation['next'] | null = null;
    if (canNotify && !row?.muted) {
      const evaluation = evaluate(snapshot, {
        thresholdLevel: row?.thresholdLevel ?? 0,
        capLevel: row?.capLevel ?? 0,
        statusAlerted: row?.statusAlerted ?? null,
        manualThreshold: row?.manualThreshold ?? null,
        // A row that only ever recorded an error has not seen the account yet.
        seenBefore: !!row && row.accountStatus !== null
      }, percent);
      memory = evaluation.next;
      for (const kind of evaluation.alerts) {
        try {
          await sendMessage(bot!, store.telegramChatId!, formatAdAccountAlert(kind, snapshot, evaluation, storeName));
          result.alerts++;
        } catch (e: any) {
          const reason = (e?.message || String(e)).slice(0, 300);
          console.warn(`[ad-alerts] ${store.storeDomain}: ${reason}`);
          await prisma.shopifyStore.update({ where: { id: storeId }, data: { telegramError: reason } }).catch(() => undefined);
        }
      }
    }

    await prisma.adAccountWatch.upsert({
      where: { storeId_adAccountId: { storeId, adAccountId } },
      create: { storeId, adAccountId, ...figures, ...(memory ?? {}) },
      update: { ...figures, ...(memory ?? {}) }
    });
  }
  return result;
}

export function clampPercent(v: unknown): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return DEFAULT_ALERT_PERCENT;
  return Math.min(MAX_ALERT_PERCENT, Math.max(MIN_ALERT_PERCENT, n));
}

/** Every store with ad account alerts on. Called by the scheduler. */
export async function checkAllStores(): Promise<{ stores: number } & CheckResult> {
  const stores = await prisma.shopifyStore.findMany({
    where: { isActive: true, telegramAdAlerts: true, telegramChatId: { not: null } },
    select: { id: true }
  });
  const total = { stores: stores.length, accounts: 0, alerts: 0, errors: 0 };
  const cache = new Map<string, BillingSnapshot>();
  for (const s of stores) {
    try {
      const r = await checkStore(s.id, { notify: true, cache });
      total.accounts += r.accounts;
      total.alerts += r.alerts;
      total.errors += r.errors;
    } catch (e: any) {
      total.errors++;
      console.warn(`[ad-alerts] store ${s.id} failed:`, e?.message || e);
    }
  }
  return total;
}
