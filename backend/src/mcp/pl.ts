/**
 * P&L for the MCP tools: the same daily rows as the dashboard
 * (getDailyRange), the same fee masking (maskPaymentFees) and the same KPI
 * math (metricsOf), so an agent and the Dashboard never disagree.
 */
import { getDailyRange } from '../services/daily-pl.service';
import { bucketKey } from '../services/period-aggregation.service';
import { maskPaymentFees } from '../lib/fee-visibility';
import { metricsOf, merHealth, toDayPL, type DayPL, type EcomMetrics } from '../lib/ecom-metrics';
import type { ResolvedStore } from '../middleware/resolve-store';
import { seesFees } from './context';
import { eachDay, type DayRange } from './range';

export const r2 = (n: number | null | undefined): number | null =>
  n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100;
/** A 0..1 ratio as a percentage with 2 decimals (0.1234 → 12.34). */
export const pct = (n: number | null | undefined): number | null =>
  n == null || !Number.isFinite(n) ? null : Math.round(n * 10000) / 100;

const emptyDay = (date: string): DayPL => ({
  date, grossRevenue: 0, refunds: 0, netRevenue: 0, basecost: 0, paymentFees: 0,
  fbAdSpend: 0, otherAdSpend: 0, appFees: 0, operatingCost: 0, grossProfit: 0, netProfit: 0,
  orderCount: 0, fbPurchaseValue: null, fbPurchases: null
});

export interface LoadedDays {
  days: DayPL[];
  /** Days with no P&L row at all (no orders, spend or costs recorded). */
  daysWithoutData: string[];
  /** Freshness of today's live numbers when the range includes today. */
  todayLive: { computedAt: string; ageSeconds: number } | null;
}

/** One row per day of the range (zeros where nothing was recorded), fees masked unless allowed. */
export async function loadDays(store: ResolvedStore, range: DayRange): Promise<LoadedDays> {
  const { snapshots, today } = await getDailyRange(
    store.userId, store.storeId, range.fromCal, range.toCal, range.tzOffsetMinutes
  );
  const rows = seesFees(store) ? snapshots : maskPaymentFees(snapshots);
  const byDay = new Map<string, DayPL>();
  for (const s of rows) {
    const d = toDayPL(s);
    byDay.set(d.date, d);
  }
  const keys = eachDay(range);
  return {
    days: keys.map(k => byDay.get(k) ?? emptyDay(k)),
    daysWithoutData: keys.filter(k => !byDay.has(k)),
    todayLive: today ? { computedAt: today.computedAt, ageSeconds: today.ageSeconds } : null
  };
}

/** Headline KPIs. *Pct fields are percentages (12.5 = 12.5%); mer / breakEvenMer / roasMeta are multiples. */
export function kpis(m: EcomMetrics) {
  return {
    revenue: r2(m.revenue),
    orders: m.orders,
    aov: r2(m.aov),
    adSpend: r2(m.adSpend),
    mer: r2(m.mer),
    breakEvenMer: r2(m.breakEvenMer),
    merHealth: merHealth(m),
    roasMeta: r2(m.roas),
    cpa: r2(m.cpa),
    cogs: r2(m.cogs),
    cogsPct: pct(m.cogsPct),
    otherCosts: r2(m.otherCosts),
    grossProfit: r2(m.grossProfit),
    grossMarginPct: pct(m.grossMargin),
    netProfit: r2(m.netProfit),
    profitPct: pct(m.profitPct),
    profitPerOrder: r2(m.profitPerOrder),
    refundRatePct: pct(m.refundRate)
  };
}
export type Kpis = ReturnType<typeof kpis>;

/** Where the money went, summed over the days. paymentFees is null when hidden. */
export function breakdown(days: readonly DayPL[], showFees: boolean) {
  const sum = (pick: (d: DayPL) => number) => r2(days.reduce((s, d) => s + pick(d), 0));
  const withMeta = days.filter(d => d.fbPurchases != null);
  return {
    grossRevenue: sum(d => d.grossRevenue),
    refunds: sum(d => d.refunds),
    netRevenue: sum(d => d.netRevenue),
    cogs: sum(d => d.basecost),
    paymentFees: showFees ? sum(d => d.paymentFees) : null,
    fbAdSpend: sum(d => d.fbAdSpend),
    otherAdSpend: sum(d => d.otherAdSpend),
    appFees: sum(d => d.appFees),
    operatingCost: sum(d => d.operatingCost),
    grossProfit: sum(d => d.grossProfit),
    netProfit: sum(d => d.netProfit),
    orders: days.reduce((s, d) => s + d.orderCount, 0),
    metaPurchases: withMeta.length ? withMeta.reduce((s, d) => s + (d.fbPurchases ?? 0), 0) : null,
    metaPurchaseValue: withMeta.length ? r2(withMeta.reduce((s, d) => s + (d.fbPurchaseValue ?? 0), 0)) : null
  };
}

export type GroupBy = 'day' | 'week' | 'month';

/** Days grouped into ISO weeks (Mon–Sun) or calendar months, clipped to the range. */
export function groupDays(days: readonly DayPL[], by: GroupBy): Array<{ period: string; from: string; to: string; days: DayPL[] }> {
  const groups = new Map<string, { period: string; from: string; to: string; days: DayPL[] }>();
  for (const d of days) {
    const period = by === 'day' ? d.date : bucketKey(by, new Date(`${d.date}T00:00:00Z`)).key;
    const g = groups.get(period);
    if (g) { g.days.push(d); g.to = d.date; } else groups.set(period, { period, from: d.date, to: d.date, days: [d] });
  }
  return [...groups.values()];
}

/** A compact table row: the money columns an analyst scans, then the ratios. */
export function periodRow(days: readonly DayPL[], showFees: boolean) {
  const m = metricsOf(days);
  const b = breakdown(days, showFees);
  return {
    revenue: r2(m.revenue),
    orders: m.orders,
    adSpend: r2(m.adSpend),
    cogs: b.cogs,
    paymentFees: b.paymentFees,
    otherCosts: r2(m.otherCosts),
    refunds: b.refunds,
    netProfit: r2(m.netProfit),
    profitPct: pct(m.profitPct),
    mer: r2(m.mer),
    breakEvenMer: r2(m.breakEvenMer),
    cpa: r2(m.cpa),
    aov: r2(m.aov),
    roasMeta: r2(m.roas),
    cogsPct: pct(m.cogsPct)
  };
}

/** Field-by-field change between two KPI sets. For *Pct fields `delta` is in percentage points. */
export function kpiChange(cur: Kpis, prev: Kpis) {
  const out: Record<string, { current: number | null; previous: number | null; delta: number | null; deltaPct: number | null }> = {};
  for (const k of Object.keys(cur) as Array<keyof Kpis>) {
    if (k === 'merHealth') continue;
    const c = cur[k] as number | null;
    const p = prev[k] as number | null;
    const delta = c != null && p != null ? r2(c - p) : null;
    const deltaPct = c != null && p != null && p !== 0 ? r2(((c - p) / Math.abs(p)) * 100) : null;
    out[k] = { current: c, previous: p, delta, deltaPct };
  }
  return out;
}

export { metricsOf };
