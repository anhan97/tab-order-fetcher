/**
 * Rebuilding stored P&L days in the new system timezone (Los Angeles):
 * orders move to their Los Angeles day, the row is stamped with the zone,
 * Facebook spend the database no longer has is kept, and a second pass does
 * nothing. Database only — no Shopify / Facebook call.
 *
 * OPT-IN like the other *.integration tests (TEST_DATABASE_URL = DATABASE_URL,
 * migrated). Rows are suffixed per run and left in place.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const db = TEST_DB_URL ? new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } }) : null;
let live = false;
if (db && process.env.DATABASE_URL === TEST_DB_URL) {
  try { await db.$queryRaw`SELECT "tz" FROM "DailyPLSnapshot" LIMIT 1`; live = true; } catch { /* un-migrated */ }
}
if (!live) console.warn('[pl-timezone-recompute.integration] needs a migrated TEST_DATABASE_URL = DATABASE_URL — skipping');
const maybe = () => (live ? it : it.skip);

const S = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
let ownerId = '', storeId = '';
const D = (s: string) => new Date(`${s}T00:00:00Z`);

beforeAll(async () => {
  if (!live || !db) return;
  ownerId = (await db.user.create({ data: { email: `tzre-${S}@test.local`, password: 'x', isVerified: true, status: 'ACTIVE' } })).id;
  storeId = (await db.shopifyStore.create({ data: { userId: ownerId, storeDomain: `tzre-${S}.myshopify.com`, accessToken: 'x', isActive: true } })).id;
  // 2026-01-10 05:00 UTC = Jan 9 23:00 GMT-6 (old day) but Jan 9 21:00 PST — same day either way.
  // 2026-01-10 07:00 UTC = Jan 10 01:00 GMT-6 (old: Jan 10) but Jan 9 23:00 PST (new: Jan 9).
  const mk = (n: number, at: string, total: number) => db!.order.create({
    data: { userId: ownerId, storeId, shopifyOrderId: `${S}-${n}`, orderNumber: `#${n}`, totalAmount: total, currency: 'USD', status: 'paid', processedAt: new Date(at) }
  });
  await mk(1, '2026-01-10T05:00:00Z', 100);
  await mk(2, '2026-01-10T07:00:00Z', 40);
  await mk(3, '2026-01-10T20:00:00Z', 10);
  // Old rows, computed with GMT-6 bounds: Jan 9 = 100, Jan 10 = 50 (+ $30 FB spend the DB no longer has rows for).
  await db.dailyPLSnapshot.create({ data: { userId: ownerId, storeId, date: D('2026-01-09'), grossRevenue: 100, netRevenue: 100, grossProfit: 100, netProfit: 100, orderCount: 1, isFinalized: true } });
  await db.dailyPLSnapshot.create({ data: { userId: ownerId, storeId, date: D('2026-01-10'), grossRevenue: 50, netRevenue: 50, fbAdSpend: 30, grossProfit: 50, netProfit: 20, orderCount: 2, isFinalized: true } });
});

afterAll(async () => { await db?.$disconnect(); });

describe('recomputeSnapshotsForTimezone', () => {
  maybe()('re-cuts old days to Los Angeles, keeps FB spend, stamps tz', async () => {
    const { recomputeSnapshotsForTimezone } = await import('../src/jobs/pl-timezone-recompute');
    const r = await recomputeSnapshotsForTimezone('America/Los_Angeles', { storeIds: [storeId] });
    expect(r).toMatchObject({ days: 2, stores: 1, failed: 0 });

    const rows = await db!.dailyPLSnapshot.findMany({ where: { storeId }, orderBy: { date: 'asc' } });
    expect(rows.map(x => [x.date.toISOString().slice(0, 10), Number(x.netRevenue), x.orderCount, Number(x.fbAdSpend), x.tz, x.isFinalized])).toEqual([
      ['2026-01-09', 140, 2, 0, 'America/Los_Angeles', true],
      ['2026-01-10', 10, 1, 30, 'America/Los_Angeles', true]
    ]);
    expect(Number(rows[1].netProfit)).toBe(-20); // 10 − 30 FB spend kept

    const again = await recomputeSnapshotsForTimezone('America/Los_Angeles', { storeIds: [storeId] });
    expect(again.days).toBe(0);
  });
});
