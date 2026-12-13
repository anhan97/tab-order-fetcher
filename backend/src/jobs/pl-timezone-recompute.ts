/**
 * One-off rebuild of stored P&L days after the system timezone changed
 * (lib/store-tz STORE_TZ). Every DailyPLSnapshot whose `tz` is not STORE_TZ —
 * all rows from before the switch have tz = null — is recomputed with the new
 * day bounds, store by store, oldest first.
 *
 * Database only: orders, transactions and operating costs are re-read; no
 * Shopify or Facebook call. Facebook spend is per ad-account day and does not
 * move with the store's timezone, so a day whose campaign rows are gone keeps
 * the spend it had (aggregateForDate previousFbAdSpend).
 *
 * Runs in the background once at startup and resumes where it stopped after
 * a restart (rows already stamped with STORE_TZ are skipped). Disable with
 * PL_TZ_RECOMPUTE_DISABLED=1.
 */
import { PrismaClient } from '@prisma/client';
import { computeAndSaveForDate, invalidateTodayCache, localCalendarDateUTC } from '../services/daily-pl.service';
import { STORE_TZ } from '../lib/store-tz';

const prisma = new PrismaClient();
const BATCH = 200;

let running = false;

export interface TzRecomputeResult {
  tz: string;
  days: number;
  stores: number;
  failed: number;
  seconds: number;
}

export async function recomputeSnapshotsForTimezone(
  tz: string = STORE_TZ,
  opts: { storeIds?: string[] } = {}
): Promise<TzRecomputeResult> {
  if (running) return { tz, days: 0, stores: 0, failed: 0, seconds: 0 };
  running = true;
  const startedAt = Date.now();
  const today = localCalendarDateUTC(new Date(), tz).getTime();
  const touched = new Set<string>();
  let days = 0;
  let failed = 0;
  const failedIds = new Set<string>();
  try {
    for (;;) {
      const rows = await prisma.dailyPLSnapshot.findMany({
        where: {
          OR: [{ tz: null }, { tz: { not: tz } }],
          id: { notIn: [...failedIds] },
          ...(opts.storeIds ? { storeId: { in: opts.storeIds } } : {})
        },
        orderBy: [{ storeId: 'asc' }, { date: 'asc' }],
        take: BATCH,
        select: { id: true, userId: true, storeId: true, date: true, fbAdSpend: true, isFinalized: true }
      });
      if (rows.length === 0) break;
      for (const r of rows) {
        try {
          if (r.date.getTime() >= today) {
            // Today is computed live on every read; just stamp it.
            await prisma.dailyPLSnapshot.update({ where: { id: r.id }, data: { tz } });
            continue;
          }
          await computeAndSaveForDate(r.userId, r.storeId, r.date, tz, {
            finalize: r.isFinalized,
            fetchMissingFb: false,
            previousFbAdSpend: parseFloat(String(r.fbAdSpend)) || 0
          });
          touched.add(`${r.userId}:${r.storeId}`);
          days++;
        } catch (e: any) {
          failed++;
          failedIds.add(r.id);
          console.warn(`[PL-TZ] recompute failed store=${r.storeId} day=${r.date.toISOString().slice(0, 10)}:`, e?.message || e);
        }
      }
      if (days > 0 && days % 1000 < BATCH) console.log(`[PL-TZ] ${days} days recomputed so far`);
    }
    for (const k of touched) {
      const [userId, storeId] = k.split(':');
      invalidateTodayCache(userId, storeId);
    }
  } finally {
    running = false;
  }
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  if (days || failed) console.log(`[PL-TZ] done: ${days} days in ${touched.size} stores re-cut to ${tz} (${failed} failed) in ${seconds}s`);
  return { tz, days, stores: touched.size, failed, seconds };
}

export function startTimezoneRecompute(): void {
  if (process.env.PL_TZ_RECOMPUTE_DISABLED === '1') return;
  // After the P&L scheduler's first cycle has started (it runs at +30 s).
  setTimeout(() => {
    recomputeSnapshotsForTimezone().catch(e => console.error('[PL-TZ] fatal:', e?.message || e));
  }, 90 * 1000);
}
