/**
 * Date ranges for MCP tools: store-local calendar days, named presets or
 * explicit YYYY-MM-DD bounds. Days are "calendar markers" (UTC midnight of
 * the local Y/M/D), the same keys DailyPLSnapshot and getDailyRange use.
 */
import { z } from 'zod';
import { localCalendarDateUTC, parseTzOffsetMinutes } from '../services/daily-pl.service';
import { ToolError } from './protocol';

export const RANGE_PRESETS = [
  'today', 'yesterday', 'last_7d', 'last_14d', 'last_30d', 'last_90d',
  'this_week', 'last_week', 'mtd', 'last_month', 'ytd'
] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];

const DAY_MS = 86_400_000;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

export const rangeArgs = {
  range: z.enum(RANGE_PRESETS).optional(),
  from: z.string().regex(YMD, 'use YYYY-MM-DD').optional(),
  to: z.string().regex(YMD, 'use YYYY-MM-DD').optional(),
  tz: z.string().min(1).max(64).optional()
};

/** JSON Schema properties matching rangeArgs, for tools/list. */
export const rangeSchema = {
  range: {
    type: 'string',
    enum: [...RANGE_PRESETS],
    description: 'Preset range in the store timezone, ending today unless named otherwise (last_7d = the last 7 days including today). Takes precedence over from/to.'
  },
  from: { type: 'string', description: 'First day, YYYY-MM-DD (store timezone). Default: 6 days before `to`.' },
  to: { type: 'string', description: 'Last day, inclusive, YYYY-MM-DD. Default: today.' },
  tz: {
    type: 'string',
    description: 'Timezone deciding what "today" is, e.g. "America/Los_Angeles", "GMT+7". Default: the store timezone the Dashboard uses; leave unset unless asked.'
  }
} as const;

export interface DayRange {
  from: string;
  to: string;
  /** Calendar markers (UTC midnight of the local day). */
  fromCal: Date;
  toCal: Date;
  days: number;
  today: string;
  includesToday: boolean;
  tz: string;
  tzOffsetMinutes: number;
  /** Instants bounding the range in the store timezone: [start, end). */
  start: Date;
  end: Date;
}

const key = (d: Date) => d.toISOString().slice(0, 10);
const ymd = (s: string) => {
  const [y, m, d] = s.split('-').map(Number);
  const out = new Date(Date.UTC(y, m - 1, d));
  if (isNaN(out.getTime()) || key(out) !== s) throw new ToolError(`Invalid date: ${s}`);
  return out;
};
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);

function presetBounds(preset: RangePreset, today: Date): [Date, Date] {
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const mondayOffset = (today.getUTCDay() + 6) % 7; // Mon = 0
  switch (preset) {
    case 'today': return [today, today];
    case 'yesterday': return [addDays(today, -1), addDays(today, -1)];
    case 'last_7d': return [addDays(today, -6), today];
    case 'last_14d': return [addDays(today, -13), today];
    case 'last_30d': return [addDays(today, -29), today];
    case 'last_90d': return [addDays(today, -89), today];
    case 'this_week': return [addDays(today, -mondayOffset), today];
    case 'last_week': return [addDays(today, -mondayOffset - 7), addDays(today, -mondayOffset - 1)];
    case 'mtd': return [new Date(Date.UTC(y, m, 1)), today];
    case 'last_month': return [new Date(Date.UTC(y, m - 1, 1)), new Date(Date.UTC(y, m, 0))];
    case 'ytd': return [new Date(Date.UTC(y, 0, 1)), today];
  }
}

export function buildRange(fromCal: Date, toCal: Date, tz: string, tzOffsetMinutes: number, today: Date): DayRange {
  const days = Math.round((toCal.getTime() - fromCal.getTime()) / DAY_MS) + 1;
  // Local midnight = UTC midnight + offset ("minutes behind UTC", GMT-6 = 360).
  const start = new Date(fromCal.getTime() + tzOffsetMinutes * 60_000);
  const end = new Date(toCal.getTime() + DAY_MS + tzOffsetMinutes * 60_000);
  return {
    from: key(fromCal), to: key(toCal), fromCal, toCal, days,
    today: key(today),
    includesToday: key(fromCal) <= key(today) && key(today) <= key(toCal),
    tz, tzOffsetMinutes, start, end
  };
}

export function resolveRange(
  args: { range?: RangePreset; from?: string; to?: string; tz?: string },
  defaultTz: string,
  now: Date,
  maxDays: number
): DayRange {
  const tz = args.tz || defaultTz;
  const tzOffsetMinutes = parseTzOffsetMinutes(tz);
  const today = localCalendarDateUTC(now, tzOffsetMinutes);
  let fromCal: Date;
  let toCal: Date;
  if (args.range) {
    [fromCal, toCal] = presetBounds(args.range, today);
  } else {
    toCal = args.to ? ymd(args.to) : today;
    fromCal = args.from ? ymd(args.from) : addDays(toCal, -6);
  }
  if (fromCal.getTime() > toCal.getTime()) throw new ToolError(`from (${key(fromCal)}) is after to (${key(toCal)})`);
  const r = buildRange(fromCal, toCal, tz, tzOffsetMinutes, today);
  if (r.days > maxDays) throw new ToolError(`Range is ${r.days} days; this tool allows at most ${maxDays}. Narrow it or group by week/month.`);
  return r;
}

/** The range as tools report it back. */
export const describeRange = (r: DayRange) => ({
  from: r.from, to: r.to, days: r.days, today: r.today, includesToday: r.includesToday,
  tz: r.tz, tzOffsetMinutes: r.tzOffsetMinutes
});

/** Every calendar day of the range, oldest first, as YYYY-MM-DD. */
export function eachDay(r: DayRange): string[] {
  const out: string[] = [];
  for (let t = r.fromCal.getTime(); t <= r.toCal.getTime(); t += DAY_MS) out.push(key(new Date(t)));
  return out;
}

/** The store-local calendar day of an instant, YYYY-MM-DD. */
export const localDay = (instant: Date, tzOffsetMinutes: number) =>
  key(localCalendarDateUTC(instant, tzOffsetMinutes));
