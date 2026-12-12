/**
 * Order, product, ad and cost read models for the MCP tools.
 *
 * Orders follow the P&L's rule (daily-pl.service aggregateForDate): an order
 * counts on the store-local day it was processed, unless it was cancelled
 * that same day. Nothing here returns customer PII — no names, emails,
 * phones, addresses or tracking numbers; an agent analysing a store needs
 * none of it.
 */
import { PrismaClient, Prisma } from '@prisma/client';
import type { ResolvedStore } from '../middleware/resolve-store';
import {
  issuesWhere, issueReasons, stuckWhere, daysSinceShipped,
  DEFAULT_STUCK_DAYS, PAID_NOT_SHIPPED_DAYS, TRACKING_UNKNOWN_DAYS, type IssueReason
} from '../lib/fulfillment-views';
import { localDay, type DayRange } from './range';
import { r2, pct } from './pl';
import { seesFees } from './context';

const prisma = new PrismaClient();

const DAY_MS = 86_400_000;
/** Orders loaded for one stats call; beyond this the result says it is partial. */
const MAX_ORDERS = 50_000;

const num = (v: unknown): number => {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : 0;
};
const ratio = (a: number, b: number) => (b > 0 ? a / b : null);
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

const processedIn = (s: ResolvedStore, r: DayRange): Prisma.OrderWhereInput => ({
  userId: s.userId,
  storeId: s.storeId,
  processedAt: { gte: r.start, lt: r.end }
});

/** Cancelled on the day it was processed → the P&L leaves it out. */
export function cancelledSameDay(o: { processedAt: Date | null; cancelledAt: Date | null }, tzOffsetMinutes: number): boolean {
  return !!(o.cancelledAt && o.processedAt && localDay(o.cancelledAt, tzOffsetMinutes) === localDay(o.processedAt, tzOffsetMinutes));
}

function quantile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i];
}

/** Group rows by a key → [{ key, orders, revenue, sharePct }], biggest first. */
export function topBy<T>(rows: T[], keyOf: (r: T) => string | null | undefined, revenueOf: (r: T) => number, n = 10) {
  const total = rows.length;
  const m = new Map<string, { key: string; orders: number; revenue: number }>();
  for (const r of rows) {
    const k = keyOf(r) || '(none)';
    const g = m.get(k) ?? { key: k, orders: 0, revenue: 0 };
    g.orders++;
    g.revenue += revenueOf(r);
    m.set(k, g);
  }
  return [...m.values()]
    .sort((a, b) => b.orders - a.orders || b.revenue - a.revenue)
    .slice(0, n)
    .map(g => ({ key: g.key, orders: g.orders, revenue: r2(g.revenue), sharePct: pct(ratio(g.orders, total)) }));
}

// ─── Products ──────────────────────────────────────────────────────────────

export type ProductGroupBy = 'product' | 'variant';
export type ProductSort = 'revenue' | 'units' | 'gross_profit' | 'orders';

interface ProductSqlRow {
  productId: string | null;
  variantId: string | null;
  title: string | null;
  variantTitle: string | null;
  sku: string | null;
  variants: number;
  units: number;
  orders: number;
  refundedOrders: number;
  revenue: number;
  cogs: number;
  unitsMissingCost: number;
}

export async function productPerformance(
  s: ResolvedStore,
  r: DayRange,
  opts: { groupBy: ProductGroupBy; sortBy: ProductSort; limit: number }
) {
  const variantMode = opts.groupBy === 'variant';
  // Static SQL fragments only — never user input.
  const groupExpr = variantMode
    ? Prisma.raw(`COALESCE(li."variantId"::text, 'title:' || COALESCE(li."title", '') || '|' || COALESCE(li."variantTitle", ''))`)
    : Prisma.raw(`COALESCE(li."productId"::text, 'title:' || COALESCE(li."title", ''))`);
  const variantCols = variantMode
    ? Prisma.raw(`MAX(li."variantId")::text AS "variantId", MAX(li."variantTitle") AS "variantTitle", 1 AS "variants"`)
    : Prisma.raw(`NULL::text AS "variantId", NULL::text AS "variantTitle", COUNT(DISTINCT li."variantId")::int AS "variants"`);
  const tz = r.tzOffsetMinutes;

  const rows = await prisma.$queryRaw<ProductSqlRow[]>`
    SELECT MAX(li."productId")::text AS "productId",
           ${variantCols},
           MAX(li."title") AS "title",
           MAX(li."sku") AS "sku",
           COALESCE(SUM(li."quantity"), 0)::int AS "units",
           COUNT(DISTINCT li."orderId")::int AS "orders",
           COUNT(DISTINCT CASE WHEN COALESCE(o."totalRefunded", 0) > 0 THEN li."orderId" END)::int AS "refundedOrders",
           COALESCE(SUM(li."price" * li."quantity" - li."totalDiscount"), 0)::float8 AS "revenue",
           COALESCE(SUM(li."unitBasecost" * li."quantity"), 0)::float8 AS "cogs",
           COALESCE(SUM(CASE WHEN li."unitBasecost" IS NULL THEN li."quantity" ELSE 0 END), 0)::int AS "unitsMissingCost"
    FROM "OrderLineItem" li
    JOIN "Order" o ON o."id" = li."orderId"
    WHERE o."userId" = ${s.userId}
      AND o."storeId" = ${s.storeId}
      AND o."processedAt" >= ${r.start}
      AND o."processedAt" < ${r.end}
      AND NOT (
        o."cancelledAt" IS NOT NULL
        AND (o."cancelledAt" - make_interval(mins => ${tz}::int))::date
          = (o."processedAt" - make_interval(mins => ${tz}::int))::date
      )
    GROUP BY ${groupExpr}
  `;

  const totalRevenue = rows.reduce((t, x) => t + num(x.revenue), 0);
  const sortKey: Record<ProductSort, (x: ProductSqlRow) => number> = {
    revenue: x => num(x.revenue),
    units: x => x.units,
    gross_profit: x => num(x.revenue) - num(x.cogs),
    orders: x => x.orders
  };
  const sorted = [...rows].sort((a, b) => sortKey[opts.sortBy](b) - sortKey[opts.sortBy](a));
  const out = sorted.slice(0, opts.limit).map(x => {
    const revenue = num(x.revenue);
    const cogs = num(x.cogs);
    return {
      productId: x.productId,
      ...(variantMode ? { variantId: x.variantId, variantTitle: x.variantTitle } : { variants: x.variants }),
      title: x.title,
      sku: x.sku,
      units: x.units,
      orders: x.orders,
      revenue: r2(revenue),
      revenueSharePct: pct(ratio(revenue, totalRevenue)),
      avgPrice: r2(ratio(revenue, x.units)),
      cogs: r2(cogs),
      cogsPerUnit: r2(ratio(cogs, x.units - x.unitsMissingCost)),
      grossProfit: r2(revenue - cogs),
      grossMarginPct: pct(ratio(revenue - cogs, revenue)),
      unitsMissingCost: x.unitsMissingCost,
      refundedOrders: x.refundedOrders,
      refundedOrderPct: pct(ratio(x.refundedOrders, x.orders))
    };
  });
  const totalCogs = rows.reduce((t, x) => t + num(x.cogs), 0);
  return {
    groupBy: opts.groupBy,
    sortBy: opts.sortBy,
    totals: {
      [variantMode ? 'variants' : 'products']: rows.length,
      units: rows.reduce((t, x) => t + x.units, 0),
      revenue: r2(totalRevenue),
      cogs: r2(totalCogs),
      grossProfit: r2(totalRevenue - totalCogs),
      grossMarginPct: pct(ratio(totalRevenue - totalCogs, totalRevenue)),
      unitsMissingCost: rows.reduce((t, x) => t + x.unitsMissingCost, 0)
    },
    rows: out,
    omittedRows: Math.max(0, rows.length - out.length)
  };
}

// ─── Orders ────────────────────────────────────────────────────────────────

const ORDER_STAT_SELECT = {
  processedAt: true, cancelledAt: true, totalAmount: true, totalRefunded: true,
  status: true, fulfillStatus: true, deliveryStatus: true, shippedAt: true,
  shippingCountryCode: true, shippingCompany: true, supplier: true,
  paymentGateway: true, paymentFee: true, utmSource: true, utmCampaign: true
} satisfies Prisma.OrderSelect;

type StatOrder = Prisma.OrderGetPayload<{ select: typeof ORDER_STAT_SELECT }>;

function countBy<T>(rows: T[], keyOf: (r: T) => string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    const k = keyOf(r) || '(none)';
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/** Fulfillment problems right now (not limited to a date range). */
export async function currentIssues(s: ResolvedStore, now: Date) {
  const scope = { userId: s.userId, storeId: s.storeId };
  const [issueRows, stuck] = await Promise.all([
    prisma.order.findMany({
      where: { ...scope, AND: [issuesWhere(now)] },
      select: {
        status: true, fulfillStatus: true, deliveryStatus: true, processedAt: true, shippedAt: true,
        lineItems: { select: { variantId: true, unitBasecost: true } }
      },
      take: 5000
    }),
    prisma.order.count({ where: { ...scope, AND: [stuckWhere(now, DEFAULT_STUCK_DAYS)] } })
  ]);
  const byReason: Record<IssueReason, number> = { shipping_error: 0, tracking_missing: 0, paid_not_shipped: 0, missing_cost: 0 };
  for (const o of issueRows) for (const reason of issueReasons(o, now)) byReason[reason]++;
  return {
    ordersNeedingAction: issueRows.length,
    byReason,
    stuckInTransit: stuck,
    definitions: {
      shipping_error: 'carrier reports a failure / exception',
      tracking_missing: `tracking still unknown to the carrier ${TRACKING_UNKNOWN_DAYS}+ days after shipping`,
      paid_not_shipped: `paid, not shipped after ${PAID_NOT_SHIPPED_DAYS} days`,
      missing_cost: 'a product has no COGS price, so P&L profit is overstated',
      stuckInTransit: `shipped ${DEFAULT_STUCK_DAYS}+ days ago and still not delivered`
    }
  };
}

export async function orderStats(s: ResolvedStore, r: DayRange, now: Date) {
  const loaded = await prisma.order.findMany({ where: processedIn(s, r), select: ORDER_STAT_SELECT, take: MAX_ORDERS + 1 });
  const partial = loaded.length > MAX_ORDERS;
  const all = partial ? loaded.slice(0, MAX_ORDERS) : loaded;
  const orders = all.filter(o => !cancelledSameDay(o, r.tzOffsetMinutes));
  const rev = (o: StatOrder) => num(o.totalAmount);
  const revenue = orders.reduce((t, o) => t + rev(o), 0);

  const refunded = orders.filter(o => num(o.totalRefunded) > 0);
  const refundAmount = refunded.reduce((t, o) => t + num(o.totalRefunded), 0);

  const shipDays = orders
    .filter(o => o.shippedAt && o.processedAt)
    .map(o => (o.shippedAt!.getTime() - o.processedAt!.getTime()) / DAY_MS)
    .filter(d => d >= 0)
    .sort((a, b) => a - b);
  const within = (d: number) => pct(ratio(shipDays.filter(x => x <= d).length, shipDays.length));
  const notShipped = orders.filter(o => !o.shippedAt && !o.cancelledAt && o.fulfillStatus !== 'CANCELLED' && o.fulfillStatus !== 'DELIVERED');

  const showFees = seesFees(s);
  const gateways = new Map<string, { gateway: string; orders: number; revenue: number; fees: number }>();
  for (const o of orders) {
    const k = o.paymentGateway || '(none)';
    const g = gateways.get(k) ?? { gateway: k, orders: 0, revenue: 0, fees: 0 };
    g.orders++;
    g.revenue += rev(o);
    g.fees += num(o.paymentFee);
    gateways.set(k, g);
  }

  const withUtm = orders.filter(o => o.utmSource || o.utmCampaign);

  return {
    partial: partial ? `only the first ${MAX_ORDERS} orders were analysed — narrow the range` : undefined,
    totals: {
      orders: orders.length,
      revenue: r2(revenue),
      aov: r2(ratio(revenue, orders.length)),
      cancelledSameDayExcluded: all.length - orders.length,
      cancelledLater: orders.filter(o => o.cancelledAt).length
    },
    refunds: {
      refundedOrders: refunded.length,
      refundedOrderPct: pct(ratio(refunded.length, orders.length)),
      refundedAmount: r2(refundAmount),
      refundedAmountPct: pct(ratio(refundAmount, revenue))
    },
    financialStatus: countBy(orders, o => o.status),
    fulfillStatus: countBy(orders, o => o.fulfillStatus),
    deliveryStatus: countBy(orders.filter(o => o.shippedAt || o.deliveryStatus), o => o.deliveryStatus),
    shippingSpeed: {
      shippedOrders: shipDays.length,
      notShippedYet: notShipped.length,
      avgDaysToShip: r2(shipDays.length ? shipDays.reduce((t, d) => t + d, 0) / shipDays.length : null),
      medianDaysToShip: r2(quantile(shipDays, 0.5)),
      p90DaysToShip: r2(quantile(shipDays, 0.9)),
      shippedWithin2DaysPct: within(2),
      shippedWithin5DaysPct: within(5),
      shippedWithin7DaysPct: within(7)
    },
    topCountries: topBy(orders, o => o.shippingCountryCode, rev, 10),
    paymentGateways: [...gateways.values()]
      .sort((a, b) => b.orders - a.orders)
      .map(g => ({
        gateway: g.gateway,
        orders: g.orders,
        revenue: r2(g.revenue),
        ...(showFees ? { fees: r2(g.fees), feePct: pct(ratio(g.fees, g.revenue)) } : {})
      })),
    carriers: topBy(orders, o => o.shippingCompany, rev, 8),
    suppliers: topBy(orders, o => o.supplier, rev, 8),
    utm: {
      ordersWithUtm: withUtm.length,
      coveragePct: pct(ratio(withUtm.length, orders.length)),
      bySource: topBy(withUtm, o => o.utmSource, rev, 8),
      byCampaign: topBy(withUtm, o => o.utmCampaign, rev, 10)
    },
    currentIssues: await currentIssues(s, now)
  };
}

export const ISSUE_FILTERS = ['any', 'stuck', 'shipping_error', 'tracking_missing', 'paid_not_shipped', 'missing_cost'] as const;
export type IssueFilter = (typeof ISSUE_FILTERS)[number];

export interface ListOrdersFilter {
  issue?: IssueFilter;
  fulfillStatus?: string;
  financialStatus?: string;
  refundedOnly?: boolean;
  country?: string;
  product?: string;
  utmCampaign?: string;
  limit: number;
}

export async function listOrders(s: ResolvedStore, r: DayRange, f: ListOrdersFilter, now: Date) {
  const and: Prisma.OrderWhereInput[] = [];
  // Issue views describe current state (an order shipped a month ago is what
  // "stuck" is for), so like the Fulfillment page they ignore the date range.
  if (f.issue === 'stuck') and.push(stuckWhere(now, DEFAULT_STUCK_DAYS));
  else if (f.issue) and.push(issuesWhere(now));
  else and.push({ processedAt: { gte: r.start, lt: r.end } });
  if (f.fulfillStatus) and.push({ fulfillStatus: f.fulfillStatus.toUpperCase() });
  if (f.financialStatus) and.push({ status: f.financialStatus.toLowerCase() });
  if (f.refundedOnly) and.push({ totalRefunded: { gt: 0 } });
  if (f.country) and.push({ shippingCountryCode: { equals: f.country.trim(), mode: 'insensitive' } });
  if (f.product) and.push({ lineItems: { some: { title: { contains: f.product.trim(), mode: 'insensitive' } } } });
  if (f.utmCampaign) and.push({ utmCampaign: { contains: f.utmCampaign.trim(), mode: 'insensitive' } });
  const where: Prisma.OrderWhereInput = { userId: s.userId, storeId: s.storeId, AND: and };

  const specificReason = f.issue && f.issue !== 'any' && f.issue !== 'stuck' ? (f.issue as IssueReason) : null;
  const [rows, matching] = await Promise.all([
    prisma.order.findMany({
      where,
      orderBy: { processedAt: 'desc' },
      take: specificReason ? 500 : f.limit,
      select: {
        orderNumber: true, processedAt: true, cancelledAt: true, totalAmount: true, totalRefunded: true,
        status: true, fulfillStatus: true, deliveryStatus: true, shippedAt: true,
        shippingCountryCode: true, shippingCompany: true, supplier: true,
        paymentGateway: true, paymentFee: true, utmSource: true, utmCampaign: true,
        lineItems: { select: { title: true, variantTitle: true, sku: true, quantity: true, price: true, unitBasecost: true, variantId: true } }
      }
    }),
    specificReason ? Promise.resolve(null) : prisma.order.count({ where })
  ]);

  const showFees = seesFees(s);
  const shaped = rows
    .map(o => ({ o, reasons: issueReasons(o, now) }))
    .filter(x => !specificReason || x.reasons.includes(specificReason))
    .slice(0, f.limit)
    .map(({ o, reasons }) => {
      const cogs = o.lineItems.reduce((t, li) => t + num(li.unitBasecost) * li.quantity, 0);
      const shipped = daysSinceShipped(o, now);
      return {
        order: o.orderNumber,
        processedAt: o.processedAt?.toISOString() ?? null,
        localDate: o.processedAt ? localDay(o.processedAt, r.tzOffsetMinutes) : null,
        total: r2(num(o.totalAmount)),
        refunded: r2(num(o.totalRefunded)),
        cancelled: !!o.cancelledAt,
        financialStatus: o.status,
        fulfillStatus: o.fulfillStatus,
        deliveryStatus: o.deliveryStatus,
        shippedDate: o.shippedAt ? dayKey(o.shippedAt) : null,
        daysSinceShipped: o.fulfillStatus === 'SHIPPED' ? shipped.days : null,
        issues: reasons,
        country: o.shippingCountryCode,
        carrier: o.shippingCompany,
        supplier: o.supplier,
        gateway: o.paymentGateway,
        ...(showFees ? { paymentFee: r2(num(o.paymentFee)) } : {}),
        utmSource: o.utmSource,
        utmCampaign: o.utmCampaign,
        cogs: r2(cogs),
        items: o.lineItems.map(li => ({
          title: li.title,
          variant: li.variantTitle,
          sku: li.sku,
          qty: li.quantity,
          price: r2(num(li.price)),
          unitCost: li.unitBasecost == null ? null : r2(num(li.unitBasecost))
        }))
      };
    });

  return {
    returned: shaped.length,
    totalMatching: matching ?? undefined,
    dateFilterApplied: !f.issue,
    orders: shaped
  };
}

// ─── Ads (campaigns mapped to the store) ───────────────────────────────────

export type AdSort = 'spend' | 'purchases' | 'roas' | 'store_revenue';

interface CampaignAgg {
  campaignId: string;
  name: string | null;
  accountId: string;
  spend: number;
  impressions: number;
  clicks: number;
  linkClicks: number;
  purchases: number;
  purchaseValue: number;
  days: Set<string>;
  storeOrders: number;
  storeRevenue: number;
  storeCogs: number;
}

export async function adPerformance(
  s: ResolvedStore,
  r: DayRange,
  opts: { sortBy: AdSort; limit: number },
  storeTotals: { revenue: number; orders: number; adSpend: number }
) {
  const mappings = await prisma.campaignStoreMapping.findMany({
    where: { userId: s.userId, storeId: s.storeId },
    select: { campaignId: true, campaignName: true, accountId: true }
  });
  if (mappings.length === 0) {
    return {
      campaigns: [],
      note: 'No Facebook campaigns are mapped to this store (Facebook page → campaign mapping), so per-campaign numbers are unavailable. P&L ad spend may still include spend entered by hand.'
    };
  }
  const ids = mappings.map(m => m.campaignId);
  const accountIds = [...new Set(mappings.map(m => m.accountId))];
  const agg = new Map<string, CampaignAgg>(mappings.map(m => [m.campaignId, {
    campaignId: m.campaignId, name: m.campaignName, accountId: m.accountId,
    spend: 0, impressions: 0, clicks: 0, linkClicks: 0, purchases: 0, purchaseValue: 0,
    days: new Set<string>(), storeOrders: 0, storeRevenue: 0, storeCogs: 0
  }]));

  // FbCampaignDailyMetric is the fresh source (5-min sync, ~14 days back);
  // older days fall back to the end-of-day FacebookAdInsightSnapshot rows.
  const [daily, snaps] = await Promise.all([
    prisma.fbCampaignDailyMetric.findMany({
      where: { userId: s.userId, campaignId: { in: ids }, date: { gte: r.fromCal, lte: r.toCal } },
      select: { campaignId: true, campaignName: true, date: true, spend: true, impressions: true, clicks: true, linkClicks: true, purchases: true, purchaseValue: true, lastSyncedAt: true }
    }),
    prisma.facebookAdInsightSnapshot.findMany({
      where: { level: 'campaign', accountId: { in: accountIds }, entityId: { in: ids }, date: { gte: r.fromCal, lte: r.toCal } },
      select: { entityId: true, entityName: true, date: true, spend: true, impressions: true, clicks: true, purchases: true, purchaseValue: true }
    })
  ]);
  let lastSyncedAt: Date | null = null;
  let daysFromSnapshots = 0;
  for (const d of daily) {
    const a = agg.get(d.campaignId);
    if (!a) continue;
    a.name = a.name || d.campaignName;
    a.spend += num(d.spend);
    a.impressions += Number(d.impressions);
    a.clicks += Number(d.clicks);
    a.linkClicks += Number(d.linkClicks);
    a.purchases += d.purchases;
    a.purchaseValue += num(d.purchaseValue);
    a.days.add(dayKey(d.date));
    if (!lastSyncedAt || d.lastSyncedAt > lastSyncedAt) lastSyncedAt = d.lastSyncedAt;
  }
  for (const d of snaps) {
    const a = agg.get(d.entityId);
    if (!a || a.days.has(dayKey(d.date))) continue;
    a.name = a.name || d.entityName;
    a.spend += num(d.spend);
    a.impressions += Number(d.impressions);
    a.clicks += Number(d.clicks);
    a.purchases += d.purchases;
    a.purchaseValue += num(d.purchaseValue);
    a.days.add(dayKey(d.date));
    daysFromSnapshots++;
  }

  // Store-side attribution: orders whose utm_campaign is the campaign id or its name.
  const byKey = new Map<string, CampaignAgg>();
  for (const a of agg.values()) {
    byKey.set(a.campaignId.toLowerCase(), a);
    if (a.name && !byKey.has(a.name.trim().toLowerCase())) byKey.set(a.name.trim().toLowerCase(), a);
  }
  const utmOrders = await prisma.order.findMany({
    where: { ...processedIn(s, r), utmCampaign: { not: null } },
    select: { processedAt: true, cancelledAt: true, utmCampaign: true, totalAmount: true, lineItems: { select: { quantity: true, unitBasecost: true } } },
    take: MAX_ORDERS
  });
  let utmCounted = 0;
  let utmMatched = 0;
  for (const o of utmOrders) {
    if (cancelledSameDay(o, r.tzOffsetMinutes)) continue;
    utmCounted++;
    const a = byKey.get((o.utmCampaign || '').trim().toLowerCase());
    if (!a) continue;
    utmMatched++;
    a.storeOrders++;
    a.storeRevenue += num(o.totalAmount);
    a.storeCogs += o.lineItems.reduce((t, li) => t + num(li.unitBasecost) * li.quantity, 0);
  }

  const active = [...agg.values()].filter(a => a.spend > 0 || a.storeOrders > 0);
  const sortKey: Record<AdSort, (a: CampaignAgg) => number> = {
    spend: a => a.spend,
    purchases: a => a.purchases,
    roas: a => (a.spend > 0 ? a.purchaseValue / a.spend : -1),
    store_revenue: a => a.storeRevenue
  };
  active.sort((a, b) => sortKey[opts.sortBy](b) - sortKey[opts.sortBy](a));

  const spend = active.reduce((t, a) => t + a.spend, 0);
  const purchases = active.reduce((t, a) => t + a.purchases, 0);
  const purchaseValue = active.reduce((t, a) => t + a.purchaseValue, 0);

  return {
    totals: {
      mappedCampaigns: mappings.length,
      campaignsWithActivity: active.length,
      spend: r2(spend),
      metaPurchases: purchases,
      metaPurchaseValue: r2(purchaseValue),
      roasMeta: r2(ratio(purchaseValue, spend)),
      cpaMeta: r2(ratio(spend, purchases)),
      storeRevenue: r2(storeTotals.revenue),
      storeOrders: storeTotals.orders,
      storeAdSpendPL: r2(storeTotals.adSpend),
      mer: r2(ratio(storeTotals.revenue, storeTotals.adSpend)),
      metaPurchasesVsStoreOrdersPct: pct(ratio(purchases, storeTotals.orders))
    },
    utmAttribution: {
      ordersWithUtmCampaign: utmCounted,
      matchedToMappedCampaigns: utmMatched,
      coverageOfStoreOrdersPct: pct(ratio(utmMatched, storeTotals.orders))
    },
    dataFreshness: {
      lastSyncedAt: lastSyncedAt ? (lastSyncedAt as Date).toISOString() : null,
      campaignDaysFromEndOfDaySnapshots: daysFromSnapshots
    },
    campaigns: active.slice(0, opts.limit).map(a => ({
      campaignId: a.campaignId,
      name: a.name,
      accountId: a.accountId,
      spend: r2(a.spend),
      impressions: a.impressions,
      clicks: a.clicks,
      linkClicks: a.linkClicks || null,
      ctrPct: pct(ratio(a.clicks, a.impressions)),
      cpc: r2(ratio(a.spend, a.clicks)),
      cpm: r2(ratio(a.spend * 1000, a.impressions)),
      metaPurchases: a.purchases,
      metaPurchaseValue: r2(a.purchaseValue),
      roasMeta: r2(ratio(a.purchaseValue, a.spend)),
      cpaMeta: r2(ratio(a.spend, a.purchases)),
      linkClickToPurchasePct: a.linkClicks ? pct(ratio(a.purchases, a.linkClicks)) : null,
      storeOrdersUtm: a.storeOrders,
      storeRevenueUtm: r2(a.storeRevenue),
      storeGrossProfitUtm: r2(a.storeRevenue - a.storeCogs),
      roasStoreUtm: r2(ratio(a.storeRevenue, a.spend)),
      daysWithData: a.days.size
    })),
    omittedCampaigns: Math.max(0, active.length - opts.limit)
  };
}

// ─── Costs ─────────────────────────────────────────────────────────────────

export async function costDetails(s: ResolvedStore, r: DayRange) {
  const showFees = seesFees(s);
  const counted = processedIn(s, r);
  const [opex, missingCostRows, gatewayRows] = await Promise.all([
    prisma.operatingCost.findMany({
      // Calendar-day records (UTC midnight of the day typed in) — match on calendar bounds.
      where: { userId: s.userId, storeId: s.storeId, date: { gte: r.fromCal, lte: r.toCal } },
      orderBy: { date: 'asc' },
      select: { date: true, category: true, description: true, amount: true }
    }),
    prisma.orderLineItem.groupBy({
      by: ['title'],
      where: { variantId: { not: null }, unitBasecost: null, order: counted },
      _sum: { quantity: true },
      orderBy: { _sum: { quantity: 'desc' } },
      take: 10
    }),
    showFees
      ? prisma.order.groupBy({
          by: ['paymentGateway'],
          where: counted,
          _sum: { paymentFee: true, totalAmount: true },
          _count: { _all: true }
        })
      : Promise.resolve([])
  ]);

  const categories = new Map<string, { category: string; total: number; entries: Array<{ date: string; description: string | null; amount: number | null }> }>();
  for (const c of opex) {
    const g = categories.get(c.category) ?? { category: c.category, total: 0, entries: [] };
    g.total += num(c.amount);
    if (g.entries.length < 40) g.entries.push({ date: dayKey(c.date), description: c.description, amount: r2(num(c.amount)) });
    categories.set(c.category, g);
  }

  return {
    operatingCosts: {
      note: 'Entered by hand on the P&L page. In the P&L: fb_ads adds to Facebook spend, other_ads is other ad spend, app_fee is app fees, everything else is operating cost.',
      total: r2([...categories.values()].reduce((t, g) => t + g.total, 0)),
      byCategory: [...categories.values()]
        .sort((a, b) => b.total - a.total)
        .map(g => ({ category: g.category, total: r2(g.total), entries: g.entries }))
    },
    missingCogs: {
      note: 'Line items sold without a COGS price — their cost counts as 0, so profit is overstated until a price is set on the COGS page.',
      topProducts: missingCostRows.map(x => ({ title: x.title, units: x._sum.quantity ?? 0 }))
    },
    paymentFeesByGateway: showFees
      ? (gatewayRows as any[])
          .map(g => ({
            gateway: g.paymentGateway || '(none)',
            orders: g._count._all,
            revenue: r2(num(g._sum.totalAmount)),
            fees: r2(num(g._sum.paymentFee)),
            feePct: pct(ratio(num(g._sum.paymentFee), num(g._sum.totalAmount)))
          }))
          .sort((a, b) => (b.fees ?? 0) - (a.fees ?? 0))
      : 'hidden — this token\'s user lacks the fees.view permission for this store'
  };
}
