/**
 * The store-metrics MCP tools. All read-only; every call resolves the store
 * through the token owner's own access (see context.ts).
 */
import { z } from 'zod';
import { ToolError, type McpTool, type ServerInfo } from './protocol';
import { resolveStoreArg, storesFor, seesFees, seesAds, type McpContext } from './context';
import { rangeArgs, rangeSchema, resolveRange, buildRange, describeRange, type DayRange } from './range';
import { loadDays, kpis, breakdown, groupDays, periodRow, kpiChange, metricsOf, type GroupBy } from './pl';
import { resolveStoreForUser } from '../middleware/resolve-store';
import {
  productPerformance, orderStats, listOrders, adPerformance, costDetails, ISSUE_FILTERS
} from './store-queries';

const DAY_MS = 86_400_000;

export const SERVER_INFO: ServerInfo = {
  name: 'store-metrics',
  version: '1.0.0',
  instructions: [
    'Read-only metrics for the Shopify stores this token can open: P&L, KPIs, products, orders, Facebook campaigns mapped to the store, and costs. Money is USD.',
    'Start with list_stores when the store is unknown; pass `store` (domain or name) when there is more than one.',
    'Definitions: revenue = net revenue (gross order total incl. shipping − refunds − tax). COGS includes supplier shipping. grossProfit = revenue − COGS − payment fees. netProfit = grossProfit − all ad spend − app fees − operating costs.',
    'MER = revenue ÷ all ad spend. breakEvenMer = the MER at which net profit is 0 (MER above it = profitable). cpa = all ad spend ÷ orders (blended). roasMeta = Facebook-reported purchase value ÷ Facebook spend (pixel attribution, usually differs from store orders).',
    '*Pct fields are percentages (12.5 = 12.5%). Ratios are computed from period sums, never averaged across days.',
    'Days are calendar days in America/Los_Angeles (Pacific time, UTC−8 in winter / UTC−7 in summer), the timezone the whole system and the Facebook ad accounts use.',
    'Freshness: today is live (recomputed at most every 5 minutes); the last 3 days are recomputed on every call because Facebook keeps updating spend; older days are stored snapshots.',
    'When a user lacks the fees.view permission, payment fees are hidden and profit is reported before payment fees.'
  ].join('\n')
};

const storeArg = z.string().min(1).max(200).optional();
const storeSchema = {
  type: 'string',
  description: 'Store domain (abc.myshopify.com), handle (abc) or name. Required when the token can open several stores.'
};

const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false
});

const storeOf = async (ctx: McpContext, store?: string) => resolveStoreArg(ctx, store);
const header = (store: { storeDomain: string; level?: string }, range?: DayRange) => ({
  store: store.storeDomain,
  access: store.level,
  ...(range ? { range: describeRange(range) } : {}),
  currency: 'USD'
});

// ─── list_stores ───────────────────────────────────────────────────────────

const listStores: McpTool<McpContext> = {
  name: 'list_stores',
  title: 'List stores',
  description: 'Stores this token can read, with the access level and whether payment fees and Facebook campaign data are visible.',
  inputSchema: schema({}),
  args: z.object({}).strict(),
  async run(_args, ctx) {
    const stores = await storesFor(ctx);
    const rows = await Promise.all(stores.map(async s => {
      const r = await resolveStoreForUser(ctx.principal.userId, { storeId: s.id });
      return {
        store: s.storeDomain,
        name: s.name,
        access: s.access,
        canSeePaymentFees: r ? seesFees(r) : false,
        canSeeFacebookCampaigns: r ? seesAds(r) : false
      };
    }));
    return { stores: rows, timezone: ctx.defaultTz };
  }
};

// ─── get_pl ────────────────────────────────────────────────────────────────

const getPl: McpTool<McpContext> = {
  name: 'get_pl',
  title: 'P&L and KPIs',
  description: 'Profit & loss for a date range: totals (revenue, refunds, COGS, payment fees, ad spend, app fees, operating costs, gross/net profit) plus KPIs (MER, break-even MER, CPA, AOV, profit %, COGS %, refund rate, Meta ROAS) and a table by day, ISO week or month. Same numbers as the Dashboard. range="today" gives live numbers.',
  inputSchema: schema({
    store: storeSchema,
    ...rangeSchema,
    groupBy: {
      type: 'string',
      enum: ['day', 'week', 'month', 'none'],
      description: 'Rows of the table. Default: day up to 31 days, week up to 120, else month. "none" = totals only.'
    }
  }),
  args: z.object({ store: storeArg, ...rangeArgs, groupBy: z.enum(['day', 'week', 'month', 'none']).optional() }).strict(),
  async run(args, ctx) {
    const store = await storeOf(ctx, args.store);
    const range = resolveRange(args, ctx.defaultTz, ctx.now, 400);
    const { days, daysWithoutData, todayLive } = await loadDays(store, range);
    const groupBy: GroupBy | 'none' = args.groupBy ?? (range.days <= 31 ? 'day' : range.days <= 120 ? 'week' : 'month');
    const showFees = seesFees(store);
    return {
      ...header(store, range),
      kpis: kpis(metricsOf(days)),
      totals: breakdown(days, showFees),
      ...(groupBy === 'none' ? {} : {
        groupBy,
        rows: groupDays(days, groupBy).map(g => ({
          period: g.period,
          ...(groupBy === 'day' ? {} : { from: g.from, to: g.to }),
          ...periodRow(g.days, showFees)
        }))
      }),
      daysWithoutData: daysWithoutData.length ? daysWithoutData : undefined,
      todayLive: todayLive ?? undefined,
      paymentFeesHidden: showFees ? undefined : true
    };
  }
};

// ─── compare_periods ───────────────────────────────────────────────────────

const AGAINST = ['previous_period', 'previous_week', 'previous_month', 'previous_year', 'custom'] as const;

function shiftMonths(d: Date, months: number): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay)));
}

export function comparisonRange(cur: DayRange, against: (typeof AGAINST)[number], custom?: { from?: string; to?: string }, now?: Date): DayRange {
  const today = new Date(`${cur.today}T00:00:00Z`);
  const mk = (from: Date, to: Date) => buildRange(from, to, cur.tz, today);
  switch (against) {
    case 'previous_period': {
      const to = new Date(cur.fromCal.getTime() - DAY_MS);
      return mk(new Date(to.getTime() - (cur.days - 1) * DAY_MS), to);
    }
    case 'previous_week':
      return mk(new Date(cur.fromCal.getTime() - 7 * DAY_MS), new Date(cur.toCal.getTime() - 7 * DAY_MS));
    case 'previous_month':
      return mk(shiftMonths(cur.fromCal, -1), shiftMonths(cur.toCal, -1));
    case 'previous_year':
      return mk(shiftMonths(cur.fromCal, -12), shiftMonths(cur.toCal, -12));
    case 'custom':
      if (!custom?.from || !custom?.to) throw new ToolError('against="custom" needs againstFrom and againstTo (YYYY-MM-DD).');
      return resolveRange({ from: custom.from, to: custom.to }, cur.tz, now ?? new Date(), 120);
  }
}

const comparePeriods: McpTool<McpContext> = {
  name: 'compare_periods',
  title: 'Compare two periods',
  description: 'KPIs and P&L totals for a range against a comparison range (previous period of equal length by default, or the same dates a week / month / year earlier, or custom), with the change of every KPI. Use to explain "why is profit down vs last week".',
  inputSchema: schema({
    store: storeSchema,
    ...rangeSchema,
    against: {
      type: 'string',
      enum: [...AGAINST],
      description: 'previous_period (default): the same number of days right before. previous_week: same dates 7 days earlier (same weekdays). custom: use againstFrom/againstTo.'
    },
    againstFrom: { type: 'string', description: 'Comparison start, YYYY-MM-DD (against="custom").' },
    againstTo: { type: 'string', description: 'Comparison end, YYYY-MM-DD (against="custom").' }
  }),
  args: z.object({
    store: storeArg,
    ...rangeArgs,
    against: z.enum(AGAINST).optional(),
    againstFrom: rangeArgs.from,
    againstTo: rangeArgs.to
  }).strict(),
  async run(args, ctx) {
    const store = await storeOf(ctx, args.store);
    const cur = resolveRange(args, ctx.defaultTz, ctx.now, 120);
    const prev = comparisonRange(cur, args.against ?? 'previous_period', { from: args.againstFrom, to: args.againstTo }, ctx.now);
    const [a, b] = await Promise.all([loadDays(store, cur), loadDays(store, prev)]);
    const showFees = seesFees(store);
    const ka = kpis(metricsOf(a.days));
    const kb = kpis(metricsOf(b.days));
    return {
      ...header(store),
      current: { range: describeRange(cur), kpis: ka, totals: breakdown(a.days, showFees) },
      comparison: { range: describeRange(prev), kpis: kb, totals: breakdown(b.days, showFees) },
      change: kpiChange(ka, kb),
      note: cur.includesToday && !prev.includesToday
        ? 'The current range includes today, which is still in progress — for a like-for-like comparison end it yesterday.'
        : undefined,
      paymentFeesHidden: showFees ? undefined : true
    };
  }
};

// ─── get_product_performance ───────────────────────────────────────────────

const getProducts: McpTool<McpContext> = {
  name: 'get_product_performance',
  title: 'Product performance',
  description: 'Best sellers by product or variant: units, orders, line revenue, COGS, gross profit and margin, revenue share, refunded-order share, units still missing a COGS price. Line revenue = price × qty − line discount (excludes shipping, tax and order-level discounts; refunds are not allocated to products).',
  inputSchema: schema({
    store: storeSchema,
    ...rangeSchema,
    groupBy: { type: 'string', enum: ['product', 'variant'], description: 'Default product.' },
    sortBy: { type: 'string', enum: ['revenue', 'units', 'gross_profit', 'orders'], description: 'Default revenue.' },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Rows to return (default 20).' }
  }),
  args: z.object({
    store: storeArg,
    ...rangeArgs,
    groupBy: z.enum(['product', 'variant']).optional(),
    sortBy: z.enum(['revenue', 'units', 'gross_profit', 'orders']).optional(),
    limit: z.number().int().min(1).max(100).optional()
  }).strict(),
  async run(args, ctx) {
    const store = await storeOf(ctx, args.store);
    const range = resolveRange(args, ctx.defaultTz, ctx.now, 366);
    const result = await productPerformance(store, range, {
      groupBy: args.groupBy ?? 'product',
      sortBy: args.sortBy ?? 'revenue',
      limit: args.limit ?? 20
    });
    return { ...header(store, range), ...result };
  }
};

// ─── get_order_stats ───────────────────────────────────────────────────────

const getOrderStats: McpTool<McpContext> = {
  name: 'get_order_stats',
  title: 'Order statistics',
  description: 'Order mix for a range: count, revenue, AOV, refunds (orders and amount), financial / fulfillment / delivery status, shipping speed (days to ship, % shipped within 2/5/7 days), top countries, payment gateways, carriers, suppliers, UTM sources and campaigns — plus fulfillment problems open right now (shipping errors, missing tracking, paid not shipped, missing COGS, stuck in transit).',
  inputSchema: schema({ store: storeSchema, ...rangeSchema }),
  args: z.object({ store: storeArg, ...rangeArgs }).strict(),
  async run(args, ctx) {
    const store = await storeOf(ctx, args.store);
    const range = resolveRange(args, ctx.defaultTz, ctx.now, 366);
    return { ...header(store, range), ...(await orderStats(store, range, ctx.now)) };
  }
};

// ─── list_orders ───────────────────────────────────────────────────────────

const listOrdersTool: McpTool<McpContext> = {
  name: 'list_orders',
  title: 'List orders',
  description: 'Individual orders for drill-down, newest first, without customer personal data: totals, refunds, statuses, days since shipped, open issues, country, carrier, gateway, UTM, COGS and line items. Filter by issue, status, refunds, country, product title or UTM campaign. With `issue` set, the date range is ignored (issues are about the current state).',
  inputSchema: schema({
    store: storeSchema,
    ...rangeSchema,
    issue: { type: 'string', enum: [...ISSUE_FILTERS], description: 'Only orders with an open fulfillment issue (any, or one reason), or stuck in transit.' },
    fulfillStatus: { type: 'string', enum: ['PENDING', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'CANCELLED'] },
    financialStatus: { type: 'string', description: 'Shopify financial status, e.g. paid, refunded, partially_refunded, pending.' },
    refundedOnly: { type: 'boolean', description: 'Only orders with a refund.' },
    country: { type: 'string', description: 'Shipping country code, e.g. US.' },
    product: { type: 'string', description: 'Part of a line-item title.' },
    utmCampaign: { type: 'string', description: 'Part of the utm_campaign value.' },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 25.' }
  }),
  args: z.object({
    store: storeArg,
    ...rangeArgs,
    issue: z.enum(ISSUE_FILTERS).optional(),
    fulfillStatus: z.enum(['PENDING', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'CANCELLED']).optional(),
    financialStatus: z.string().min(1).max(40).optional(),
    refundedOnly: z.boolean().optional(),
    country: z.string().min(2).max(3).optional(),
    product: z.string().min(1).max(120).optional(),
    utmCampaign: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(100).optional()
  }).strict(),
  async run(args, ctx) {
    const store = await storeOf(ctx, args.store);
    const range = resolveRange(args, ctx.defaultTz, ctx.now, 366);
    const result = await listOrders(store, range, { ...args, limit: args.limit ?? 25 }, ctx.now);
    return { ...header(store, args.issue ? undefined : range), ...result };
  }
};

// ─── get_ad_performance ────────────────────────────────────────────────────

const getAds: McpTool<McpContext> = {
  name: 'get_ad_performance',
  title: 'Facebook campaigns of the store',
  description: 'Facebook campaigns mapped to this store for a range: spend, impressions, clicks, CTR, CPC, CPM, Meta-reported purchases / value / ROAS / CPA, and what the store itself recorded for each campaign through utm_campaign (orders, revenue, gross profit, store ROAS). Totals compare Meta purchases with real store orders and give MER. Needs the facebook.view permission on the store.',
  inputSchema: schema({
    store: storeSchema,
    ...rangeSchema,
    sortBy: { type: 'string', enum: ['spend', 'purchases', 'roas', 'store_revenue'], description: 'Default spend.' },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Campaigns to return (default 30).' }
  }),
  args: z.object({
    store: storeArg,
    ...rangeArgs,
    sortBy: z.enum(['spend', 'purchases', 'roas', 'store_revenue']).optional(),
    limit: z.number().int().min(1).max(100).optional()
  }).strict(),
  async run(args, ctx) {
    const store = await storeOf(ctx, args.store);
    if (!seesAds(store)) {
      throw new ToolError(`No access to Facebook campaign data for ${store.storeDomain} (needs the facebook.view permission). get_pl still shows total ad spend.`);
    }
    const range = resolveRange(args, ctx.defaultTz, ctx.now, 120);
    const { days } = await loadDays(store, range);
    const m = metricsOf(days);
    const result = await adPerformance(
      store, range,
      { sortBy: args.sortBy ?? 'spend', limit: args.limit ?? 30 },
      { revenue: m.revenue, orders: m.orders, adSpend: m.adSpend }
    );
    return { ...header(store, range), ...result };
  }
};

// ─── get_costs ─────────────────────────────────────────────────────────────

const getCosts: McpTool<McpContext> = {
  name: 'get_costs',
  title: 'Costs',
  description: 'Where the money goes for a range: each cost as a share of revenue (COGS, payment fees, ad spend, app fees, operating costs), operating costs by category with their entries, products sold without a COGS price, and payment fees by gateway (only with the fees.view permission).',
  inputSchema: schema({ store: storeSchema, ...rangeSchema }),
  args: z.object({ store: storeArg, ...rangeArgs }).strict(),
  async run(args, ctx) {
    const store = await storeOf(ctx, args.store);
    const range = resolveRange(args, ctx.defaultTz, ctx.now, 400);
    const { days } = await loadDays(store, range);
    const showFees = seesFees(store);
    const b = breakdown(days, showFees);
    const revenue = b.netRevenue ?? 0;
    const share = (v: number | null) => (v == null || revenue <= 0 ? null : Math.round((v / revenue) * 10000) / 100);
    const adSpend = (b.fbAdSpend ?? 0) + (b.otherAdSpend ?? 0);
    return {
      ...header(store, range),
      summary: {
        revenue: b.netRevenue,
        cogs: b.cogs, cogsPct: share(b.cogs),
        paymentFees: b.paymentFees, paymentFeesPct: share(b.paymentFees),
        adSpend: Math.round(adSpend * 100) / 100, adSpendPct: share(adSpend),
        appFees: b.appFees, appFeesPct: share(b.appFees),
        operatingCost: b.operatingCost, operatingCostPct: share(b.operatingCost),
        netProfit: b.netProfit, profitPct: share(b.netProfit)
      },
      ...(await costDetails(store, range)),
      paymentFeesHidden: showFees ? undefined : true
    };
  }
};

export const STORE_TOOLS: McpTool<McpContext>[] = [
  listStores, getPl, comparePeriods, getProducts, getOrderStats, listOrdersTool, getAds, getCosts
];
