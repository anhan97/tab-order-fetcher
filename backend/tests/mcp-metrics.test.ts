/**
 * Pure parts of the store-metrics MCP: date ranges in the store timezone,
 * comparison windows, grouping, KPI presentation, and API token checks.
 */
import { describe, it, expect } from 'vitest';
import { resolveRange, eachDay } from '../src/mcp/range';
import { comparisonRange } from '../src/mcp/tools';
import { groupDays, kpis, kpiChange, breakdown, periodRow, metricsOf } from '../src/mcp/pl';
import { cancelledSameDay, topBy } from '../src/mcp/store-queries';
import { matchStore } from '../src/mcp/context';
import { generateApiToken, hashApiToken, looksLikeApiToken, apiTokenRejection, API_TOKEN_PREFIX } from '../src/lib/api-token';
import type { DayPL } from '../src/lib/ecom-metrics';

// 2026-12-12 03:00 UTC = 2026-12-11 19:00 in Los Angeles (PST, UTC−8).
const NOW = new Date('2026-12-12T03:00:00Z');
const TZ = 'America/Los_Angeles';

describe('resolveRange', () => {
  it('"today" is the store-local day, bounded by local midnights', () => {
    const r = resolveRange({ range: 'today' }, TZ, NOW, 400);
    expect([r.from, r.to, r.days, r.today, r.includesToday]).toEqual(['2026-12-11', '2026-12-11', 1, '2026-12-11', true]);
    expect(r.tzOffsetMinutes).toBe(480);
    expect(r.start.toISOString()).toBe('2026-12-11T08:00:00.000Z');
    expect(r.end.toISOString()).toBe('2026-12-12T08:00:00.000Z');
  });

  it('bounds follow daylight saving per day', () => {
    // US DST starts 2026-03-08: the range starts at PST midnight, ends at PDT midnight.
    const r = resolveRange({ from: '2026-03-07', to: '2026-03-08' }, TZ, NOW, 400);
    expect(r.start.toISOString()).toBe('2026-03-07T08:00:00.000Z');
    expect(r.end.toISOString()).toBe('2026-03-09T07:00:00.000Z');
  });

  it.each([
    ['yesterday', '2026-12-10', '2026-12-10'],
    ['last_7d', '2026-12-05', '2026-12-11'],
    ['last_30d', '2026-11-12', '2026-12-11'],
    ['this_week', '2026-12-07', '2026-12-11'], // Fri 11 Dec → Mon 7 Dec
    ['last_week', '2026-11-30', '2026-12-06'],
    ['mtd', '2026-12-01', '2026-12-11'],
    ['last_month', '2026-11-01', '2026-11-30'],
    ['ytd', '2026-01-01', '2026-12-11']
  ] as const)('preset %s', (range, from, to) => {
    const r = resolveRange({ range }, TZ, NOW, 400);
    expect([r.from, r.to]).toEqual([from, to]);
  });

  it('defaults to the 7 days ending `to`', () => {
    const r = resolveRange({ to: '2026-03-10' }, TZ, NOW, 400);
    expect([r.from, r.to, r.days, r.includesToday]).toEqual(['2026-03-04', '2026-03-10', 7, false]);
    expect(eachDay(r)).toHaveLength(7);
  });

  it('rejects bad dates, reversed and over-long ranges', () => {
    expect(() => resolveRange({ from: '2026-02-30', to: '2026-03-01' }, TZ, NOW, 400)).toThrow(/Invalid date/);
    expect(() => resolveRange({ from: '2026-03-02', to: '2026-03-01' }, TZ, NOW, 400)).toThrow(/after/);
    expect(() => resolveRange({ from: '2026-01-01', to: '2026-12-01' }, TZ, NOW, 120)).toThrow(/at most 120/);
  });
});

describe('comparisonRange', () => {
  const cur = resolveRange({ from: '2026-03-25', to: '2026-03-31' }, TZ, NOW, 400);
  it('previous_period is the same length right before', () => {
    const p = comparisonRange(cur, 'previous_period');
    expect([p.from, p.to, p.days]).toEqual(['2026-03-18', '2026-03-24', 7]);
  });
  it('previous_week keeps the weekdays', () => {
    const p = comparisonRange(cur, 'previous_week');
    expect([p.from, p.to]).toEqual(['2026-03-18', '2026-03-24']);
  });
  it('previous_month clamps to the month end', () => {
    const p = comparisonRange(cur, 'previous_month');
    expect([p.from, p.to]).toEqual(['2026-02-25', '2026-02-28']);
  });
  it('custom needs both bounds', () => {
    expect(() => comparisonRange(cur, 'custom', { from: '2026-01-01' })).toThrow(/againstFrom/);
    const p = comparisonRange(cur, 'custom', { from: '2026-01-01', to: '2026-01-07' }, NOW);
    expect([p.from, p.to]).toEqual(['2026-01-01', '2026-01-07']);
  });
});

const day = (date: string, o: Partial<DayPL> = {}): DayPL => ({
  date, grossRevenue: 0, refunds: 0, netRevenue: 0, basecost: 0, paymentFees: 0, fbAdSpend: 0,
  otherAdSpend: 0, appFees: 0, operatingCost: 0, grossProfit: 0, netProfit: 0, orderCount: 0,
  fbPurchaseValue: null, fbPurchases: null, ...o
});

describe('P&L presentation', () => {
  const days = [
    day('2026-11-29', { grossRevenue: 1100, refunds: 100, netRevenue: 1000, basecost: 300, paymentFees: 30, fbAdSpend: 400, grossProfit: 670, netProfit: 270, orderCount: 20, fbPurchases: 15, fbPurchaseValue: 900 }),
    day('2026-11-30', { grossRevenue: 500, netRevenue: 500, basecost: 150, paymentFees: 15, fbAdSpend: 300, grossProfit: 335, netProfit: 35, orderCount: 10 }),
    day('2026-12-01', { grossRevenue: 800, netRevenue: 800, basecost: 240, paymentFees: 24, fbAdSpend: 200, grossProfit: 536, netProfit: 336, orderCount: 16 })
  ];

  it('groups ISO weeks and months, clipped to the data', () => {
    expect(groupDays(days, 'week').map(g => [g.period, g.from, g.to, g.days.length])).toEqual([
      ['2026-W48', '2026-11-29', '2026-11-29', 1],
      ['2026-W49', '2026-11-30', '2026-12-01', 2]
    ]);
    expect(groupDays(days, 'month').map(g => g.period)).toEqual(['2026-11', '2026-12']);
  });

  it('KPIs are ratios of sums, percentages as 0–100', () => {
    const k = kpis(metricsOf(days));
    expect(k.revenue).toBe(2300);
    expect(k.orders).toBe(46);
    expect(k.adSpend).toBe(900);
    expect(k.mer).toBe(2.56);
    expect(k.netProfit).toBe(641);
    expect(k.profitPct).toBe(27.87);
    expect(k.breakEvenMer).toBe(1.49); // 2300 / (641 + 900)
    expect(k.merHealth).toBe('good');
    expect(k.cpa).toBe(19.57);
    expect(k.roasMeta).toBe(2.25); // only the day carrying Meta data: 900 / 400
    expect(k.refundRatePct).toBe(4.17); // 100 / 2400
  });

  it('hides payment fees in totals and rows when not allowed', () => {
    expect(breakdown(days, false).paymentFees).toBeNull();
    expect(breakdown(days, true).paymentFees).toBe(69);
    expect(periodRow(days, false).paymentFees).toBeNull();
    expect(breakdown(days, true).metaPurchases).toBe(15);
  });

  it('kpiChange gives delta and % change, skipping merHealth', () => {
    const a = kpis(metricsOf(days.slice(1)));
    const b = kpis(metricsOf(days.slice(0, 1)));
    const c = kpiChange(a, b);
    expect(c.merHealth).toBeUndefined();
    expect(c.revenue).toEqual({ current: 1300, previous: 1000, delta: 300, deltaPct: 30 });
    expect(c.orders.delta).toBe(6);
  });
});

describe('order helpers', () => {
  it('cancelled the same local day is excluded, later cancellations are not', () => {
    const p = new Date('2026-12-11T09:00:00Z'); // 01:00 PST
    expect(cancelledSameDay({ processedAt: p, cancelledAt: new Date('2026-12-12T07:00:00Z') }, TZ)).toBe(true); // 23:00 PST same day
    expect(cancelledSameDay({ processedAt: p, cancelledAt: new Date('2026-12-12T09:00:00Z') }, TZ)).toBe(false);
    expect(cancelledSameDay({ processedAt: p, cancelledAt: null }, TZ)).toBe(false);
  });

  it('topBy groups, sorts by orders and computes share', () => {
    const rows = [{ c: 'US', v: 10 }, { c: 'US', v: 20 }, { c: 'CA', v: 50 }, { c: null, v: 1 }];
    expect(topBy(rows, r => r.c, r => r.v, 2)).toEqual([
      { key: 'US', orders: 2, revenue: 30, sharePct: 50 },
      { key: 'CA', orders: 1, revenue: 50, sharePct: 25 }
    ]);
  });
});

describe('matchStore', () => {
  const stores = [
    { id: 's1', storeDomain: 'alpha.myshopify.com', name: 'Alpha Shop' },
    { id: 's2', storeDomain: 'beta.myshopify.com', name: null }
  ] as any[];
  it.each([
    ['s2', 's2'], ['beta.myshopify.com', 's2'], ['https://beta.myshopify.com/', 's2'],
    ['beta', 's2'], ['alpha shop', 's1'], ['ALPHA.myshopify.com', 's1']
  ])('%s → %s', (ref, id) => expect(matchStore(stores, ref)?.id).toBe(id));
  it('unknown → undefined', () => expect(matchStore(stores, 'gamma')).toBeUndefined());
});

describe('API tokens', () => {
  it('generates prefixed, unguessable tokens and stores only the hash', () => {
    const a = generateApiToken();
    const b = generateApiToken();
    expect(a.token.startsWith(API_TOKEN_PREFIX)).toBe(true);
    expect(a.token).toHaveLength(47);
    expect(a.token).not.toBe(b.token);
    expect(a.hash).toBe(hashApiToken(a.token));
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.prefix).toBe(a.token.slice(0, 12));
    expect(looksLikeApiToken(a.token)).toBe(true);
    expect(looksLikeApiToken('eyJhbGciOiJIUzI1NiJ9.x.y')).toBe(false);
  });

  it('rejects revoked, expired and inactive-owner tokens', () => {
    const now = new Date('2026-12-12T00:00:00Z');
    const base = { id: 't', userId: 'u', storeIds: [], expiresAt: null, revokedAt: null, lastUsedAt: null, user: { status: 'ACTIVE' } };
    expect(apiTokenRejection(base, now)).toBeNull();
    expect(apiTokenRejection(null, now)).toBe('unknown token');
    expect(apiTokenRejection({ ...base, revokedAt: now }, now)).toBe('token revoked');
    expect(apiTokenRejection({ ...base, expiresAt: now }, now)).toBe('token expired');
    expect(apiTokenRejection({ ...base, expiresAt: new Date('2027-01-01') }, now)).toBeNull();
    expect(apiTokenRejection({ ...base, user: { status: 'SUSPENDED' } }, now)).toBe('account not active');
    expect(apiTokenRejection({ ...base, user: { status: 'PENDING' } }, now)).toBe('account not active');
  });
});
