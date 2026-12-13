/**
 * The one system timezone every business day is counted in: P&L days, "today"
 * on the Dashboard, Facebook spend sync windows, MCP ranges, exports.
 *
 * America/Los_Angeles (Pacific: UTC−8 in winter, UTC−7 in summer). Facebook
 * reports spend per ad-account day, so ad accounts should use the same zone.
 * DST is handled per date: a day's bounds are its two local midnights, so the
 * spring-forward day is 23 h long and the fall-back day 25 h.
 *
 * Offsets use the P&L pipeline's convention: minutes BEHIND UTC
 * (UTC−8 → 480, UTC+7 → −420).
 */

export const STORE_TZ = process.env.STORE_TZ || 'America/Los_Angeles';

/** An IANA / Etc/GMT±N / GMT±N name, or a fixed offset in minutes behind UTC. */
export type TzLike = string | number;

const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(tz: string): Intl.DateTimeFormat | null {
  if (!formatters.has(tz)) {
    try {
      formatters.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }));
    } catch {
      formatters.set(tz, null); // unknown zone → treated as UTC
    }
  }
  return formatters.get(tz)!;
}

/**
 * Minutes behind UTC of `tz` at the instant `at`. Accepts:
 *   - a number or numeric string ('360', '-420') — fixed offset
 *   - POSIX 'Etc/GMT±N' (inverted sign: 'Etc/GMT+6' = UTC−6 → 360)
 *   - 'UTC±N' / 'GMT±N' (display sign: 'GMT-6' = UTC−6 → 360)
 *   - IANA names ('America/Los_Angeles', 'Asia/Saigon'), DST-aware at `at`
 *   - empty / unknown → 0 (UTC)
 */
export function tzOffsetAt(tz: TzLike | null | undefined, at: Date = new Date()): number {
  if (tz === null || tz === undefined || tz === '') return 0;
  if (typeof tz === 'number') return tz;
  if (/^-?\d+$/.test(tz)) return parseInt(tz, 10);
  const posix = tz.match(/^Etc\/GMT([+-]?\d+)$/);
  if (posix) return parseInt(posix[1], 10) * 60;
  const display = tz.match(/^(?:UTC|GMT)([+-]\d+)$/i);
  if (display) return -parseInt(display[1], 10) * 60;

  const dtf = formatterFor(tz);
  if (!dtf) return 0;
  const name = dtf.formatToParts(at).find(p => p.type === 'timeZoneName')?.value || '';
  if (name === 'GMT' || name === 'UTC') return 0;
  const m = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!m) return 0;
  const minutes = parseInt(m[2], 10) * 60 + (m[3] ? parseInt(m[3], 10) : 0);
  return m[1] === '-' ? minutes : -minutes; // GMT−8 is behind UTC → +480
}

/** UTC midnight of a Y/M/D — the "calendar marker" P&L rows are keyed by. */
export const calendarMarker = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));

/** The local calendar day (as a marker) that contains `instant`. */
export function localDay(instant: Date, tz: TzLike = STORE_TZ): Date {
  const local = new Date(instant.getTime() - tzOffsetAt(tz, instant) * 60_000);
  return calendarMarker(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
}

/** `localDay` as YYYY-MM-DD. */
export const localDayKey = (instant: Date, tz: TzLike = STORE_TZ) => localDay(instant, tz).toISOString().slice(0, 10);

/** Today in the system timezone, as a calendar marker. */
export const storeToday = (now: Date = new Date()) => localDay(now, STORE_TZ);

/** The instant local midnight starts the calendar day `cal` (Y/M/D read from UTC fields). */
export function localMidnight(cal: Date, tz: TzLike = STORE_TZ): Date {
  const utcMidnight = Date.UTC(cal.getUTCFullYear(), cal.getUTCMonth(), cal.getUTCDate());
  // Guess with the offset at UTC midnight, then correct once with the offset
  // at the guessed instant (they differ only around a DST switch; switches
  // happen at 02:00 local, so midnight itself is never ambiguous).
  const first = utcMidnight + tzOffsetAt(tz, new Date(utcMidnight)) * 60_000;
  return new Date(utcMidnight + tzOffsetAt(tz, new Date(first)) * 60_000);
}

/** [start, end) instants of the local calendar day `cal`. */
export function localDayBounds(cal: Date, tz: TzLike = STORE_TZ): { start: Date; end: Date } {
  const next = new Date(Date.UTC(cal.getUTCFullYear(), cal.getUTCMonth(), cal.getUTCDate()) + DAY_MS);
  return { start: localMidnight(cal, tz), end: localMidnight(next, tz) };
}

/** Stable label of a TzLike for storing / cache keys ('America/Los_Angeles', 'offset:360'). */
export const tzLabel = (tz: TzLike) => (typeof tz === 'number' ? `offset:${tz}` : tz);
