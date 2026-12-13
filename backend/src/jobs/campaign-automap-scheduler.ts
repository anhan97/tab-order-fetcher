/**
 * Runs the campaign → store auto-mapper (services/campaign-automap.service)
 * every 30 minutes, first 2 minutes after boot. New campaigns get mapped to
 * the store their ads link to without anyone opening the Mapping tab.
 * Disable with CAMPAIGN_AUTOMAP_DISABLED=1; interval via CAMPAIGN_AUTOMAP_INTERVAL_MIN.
 */
import { autoMapCampaigns } from '../services/campaign-automap.service';

const INTERVAL_MS = Math.max(5, Number(process.env.CAMPAIGN_AUTOMAP_INTERVAL_MIN || 30)) * 60_000;
let timer: NodeJS.Timeout | null = null;

async function tick(): Promise<void> {
  try {
    await autoMapCampaigns();
  } catch (e: any) {
    console.error('[campaign-automap] run failed:', e?.message || e);
  }
}

export function startCampaignAutoMapScheduler(): void {
  if (timer || process.env.CAMPAIGN_AUTOMAP_DISABLED === '1') return;
  console.log(`[campaign-automap] starting, interval=${INTERVAL_MS / 60000}min`);
  setTimeout(() => { void tick(); }, 2 * 60_000);
  timer = setInterval(() => { void tick(); }, INTERVAL_MS);
}

export function stopCampaignAutoMapScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
