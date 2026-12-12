/**
 * Ad account alerts: every AD_ALERT_INTERVAL_MIN (default 15) read the billing
 * figures of the ad accounts of every store that turned the alerts on, and
 * post to its Telegram chat what is newly worth announcing
 * (services/ad-account-alerts.service.ts).
 *
 * One Graph call per account per run. In-flight guard so a slow Meta never
 * stacks a second run on top.
 */
import { checkAllStores } from '../services/ad-account-alerts.service';

const INTERVAL_MS = Math.max(5, parseInt(process.env.AD_ALERT_INTERVAL_MIN || '15', 10) || 15) * 60 * 1000;
const BOOT_DELAY_MS = 60 * 1000;

let timer: NodeJS.Timeout | null = null;
let bootTimer: NodeJS.Timeout | null = null;
let inFlight = false;

export async function runOnce(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const r = await checkAllStores();
    if (r.alerts || r.errors) {
      console.log(`[ad-alerts] tick: ${r.stores} stores, ${r.accounts} accounts, ${r.alerts} alerts sent, ${r.errors} errors`);
    }
  } catch (e: any) {
    console.error('[ad-alerts] fatal tick error:', e?.message || e);
  } finally {
    inFlight = false;
  }
}

export function startAdAccountAlertScheduler(): void {
  if (timer || bootTimer) return;
  if (process.env.AD_ALERT_DISABLED === '1') {
    console.log('[ad-alerts] disabled via env');
    return;
  }
  console.log(`[ad-alerts] scheduler starting — every ${INTERVAL_MS / 60000}min`);
  bootTimer = setTimeout(() => { void runOnce(); bootTimer = null; }, BOOT_DELAY_MS);
  timer = setInterval(() => { void runOnce(); }, INTERVAL_MS);
}

export function stopAdAccountAlertScheduler(): void {
  if (timer) { clearInterval(timer); timer = null; }
  if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
}
