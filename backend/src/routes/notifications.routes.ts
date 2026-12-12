/**
 * Per-store notification settings — mounted at /api/notifications.
 *
 *   GET  /telegram               current settings (the bot token is never returned)
 *   PUT  /telegram               save { enabled, chatId, botToken?, adAlerts?, adAlertPercent? }
 *   POST /telegram/test          send a test message
 *   POST /telegram/detect-chats  chats that recently messaged the bot
 *
 *   GET  /ad-accounts            ad accounts watched for this store + last figures
 *   POST /ad-accounts/check      re-read them from Meta now (sends nothing)
 *   PUT  /ad-accounts/:id        { muted?, manualThreshold? }
 *
 * botToken: omitted = keep the saved one, '' = clear it (fall back to the
 * app-wide TELEGRAM_BOT_TOKEN bot), anything else = replace (checked with
 * Telegram before saving). Changing settings needs the 'manage' capability;
 * the ad account figures also need 'facebook.view' — a manager who was not
 * given the Facebook side does not get it through this door.
 */
import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { requireAuth, requireActive } from '../middleware/require-auth';
import { resolveStore, requireStoreCapability } from '../middleware/resolve-store';
import { encryptToken } from '../lib/token-crypto';
import { audit } from '../lib/audit';
import { botTokenFor, getBotInfo, recentChats, sendMessage, TelegramError } from '../services/telegram.service';
import { checkStore, clampPercent, listWatched } from '../services/ad-account-alerts.service';

const router = Router();
const prisma = new PrismaClient();

router.use(requireAuth, requireActive, resolveStore);

const SELECT = {
  name: true, storeDomain: true,
  telegramEnabled: true, telegramChatId: true, telegramBotToken: true, telegramError: true,
  telegramAdAlerts: true, telegramAdAlertPercent: true
} as const;

const loadStore = (req: Request) =>
  prisma.shopifyStore.findUnique({ where: { id: req.resolved!.storeId }, select: SELECT });

const CHAT_ID = /^(-?\d{1,20}|@[A-Za-z0-9_]{5,64})$/;
const BOT_TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,}$/;

/** Token for a request: a freshly typed one wins over the saved / app bot. */
function tokenFrom(body: any, store: { telegramBotToken: string | null }): string | null {
  const typed = typeof body?.botToken === 'string' ? body.botToken.trim() : '';
  return typed || botTokenFor(store);
}

async function botName(token: string | null): Promise<string | null> {
  if (!token) return null;
  try { return (await getBotInfo(token)).username; } catch { return null; }
}

router.get('/telegram', async (req: Request, res: Response) => {
  try {
    const store = await loadStore(req);
    if (!store) return res.status(404).json({ error: 'Store not found' });
    res.json({
      enabled: store.telegramEnabled,
      chatId: store.telegramChatId,
      hasOwnBot: !!store.telegramBotToken,
      appBotAvailable: !!process.env.TELEGRAM_BOT_TOKEN,
      botUsername: await botName(botTokenFor(store)),
      error: store.telegramError,
      adAlerts: store.telegramAdAlerts,
      adAlertPercent: store.telegramAdAlertPercent
    });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Failed to load Telegram settings' });
  }
});

router.put('/telegram', requireStoreCapability('manage'), async (req: Request, res: Response) => {
  try {
    const store = await loadStore(req);
    if (!store) return res.status(404).json({ error: 'Store not found' });

    const enabled = !!req.body?.enabled;
    const chatId = typeof req.body?.chatId === 'string' ? req.body.chatId.trim() || null : null;
    if (chatId && !CHAT_ID.test(chatId)) {
      return res.status(400).json({ error: 'Chat ID must be a number (e.g. -1001234567890) or a @channel name' });
    }

    // Older clients do not send the ad-alert fields: keep what is saved.
    const adAlerts = typeof req.body?.adAlerts === 'boolean' ? req.body.adAlerts : store.telegramAdAlerts;
    const adAlertPercent = req.body?.adAlertPercent === undefined ? store.telegramAdAlertPercent : clampPercent(req.body.adAlertPercent);

    const data: Record<string, unknown> = {
      telegramEnabled: enabled, telegramChatId: chatId, telegramError: null,
      telegramAdAlerts: adAlerts, telegramAdAlertPercent: adAlertPercent
    };
    if (typeof req.body?.botToken === 'string') {
      const typed = req.body.botToken.trim();
      if (typed) {
        if (!BOT_TOKEN.test(typed)) return res.status(400).json({ error: 'That does not look like a bot token from @BotFather' });
        try { await getBotInfo(typed); } catch (e: any) {
          return res.status(400).json({ error: `Telegram rejected the bot token: ${e?.message}` });
        }
        data.telegramBotToken = encryptToken(typed);
      } else {
        data.telegramBotToken = null;
      }
    }

    const willHaveBot = data.telegramBotToken !== undefined ? !!data.telegramBotToken || !!process.env.TELEGRAM_BOT_TOKEN : !!botTokenFor(store);
    if ((enabled || adAlerts) && (!chatId || !willHaveBot)) {
      return res.status(400).json({ error: !chatId ? 'Enter a chat ID to turn alerts on' : 'Add a bot token to turn alerts on' });
    }

    await prisma.shopifyStore.update({ where: { id: req.resolved!.storeId }, data });
    await audit({
      userId: req.resolved!.userId,
      actorUserId: req.resolved!.actorId,
      action: 'store.telegram_updated',
      target: req.resolved!.storeId,
      metadata: { enabled, adAlerts, adAlertPercent, chatId, botChanged: data.telegramBotToken !== undefined }
    });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Failed to save Telegram settings' });
  }
});

router.post('/telegram/test', requireStoreCapability('manage'), async (req: Request, res: Response) => {
  try {
    const store = await loadStore(req);
    if (!store) return res.status(404).json({ error: 'Store not found' });
    const token = tokenFrom(req.body, store);
    const chatId = (typeof req.body?.chatId === 'string' && req.body.chatId.trim()) || store.telegramChatId;
    if (!token) return res.status(400).json({ error: 'No bot token — add one first' });
    if (!chatId) return res.status(400).json({ error: 'Enter a chat ID first' });

    await sendMessage(token, chatId,
      `✅ <b>Test alert</b> from ${(store.name || store.storeDomain).replace(/[<>&]/g, '')}\nAlerts for this store will be posted here.`);
    res.json({ ok: true });
  } catch (e: any) {
    res.status(e instanceof TelegramError ? 400 : 500).json({ error: e?.message || 'Failed to send the test message' });
  }
});

router.post('/telegram/detect-chats', requireStoreCapability('manage'), async (req: Request, res: Response) => {
  try {
    const store = await loadStore(req);
    if (!store) return res.status(404).json({ error: 'Store not found' });
    const token = tokenFrom(req.body, store);
    if (!token) return res.status(400).json({ error: 'No bot token — add one first' });
    res.json({ chats: await recentChats(token), botUsername: await botName(token) });
  } catch (e: any) {
    res.status(e instanceof TelegramError ? 400 : 500).json({ error: e?.message || 'Failed to read chats' });
  }
});

// ─── Ad account alerts ──────────────────────────────────────────────────────

const AD_ACCOUNT_ID = /^\d{1,30}$/;
const THRESHOLD = /^\d{1,12}(\.\d{1,2})?$/;

router.get('/ad-accounts', requireStoreCapability('manage'), requireStoreCapability('facebook.view'), async (req: Request, res: Response) => {
  try {
    res.json({ accounts: await listWatched(req.resolved!.storeId) });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Failed to load ad accounts' });
  }
});

router.post('/ad-accounts/check', requireStoreCapability('manage'), requireStoreCapability('facebook.view'), async (req: Request, res: Response) => {
  try {
    // Figures only: alerts go out from the scheduler, which also remembers them.
    await checkStore(req.resolved!.storeId, { notify: false });
    res.json({ accounts: await listWatched(req.resolved!.storeId) });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Failed to check ad accounts' });
  }
});

router.put('/ad-accounts/:id', requireStoreCapability('manage'), requireStoreCapability('facebook.view'), async (req: Request, res: Response) => {
  try {
    const storeId = req.resolved!.storeId;
    const adAccountId = String(req.params.id || '').replace(/^act_/, '');
    if (!AD_ACCOUNT_ID.test(adAccountId)) return res.status(400).json({ error: 'Invalid ad account id' });

    const data: { muted?: boolean; manualThreshold?: string | null; thresholdLevel?: number } = {};
    if (typeof req.body?.muted === 'boolean') data.muted = req.body.muted;
    if (req.body?.manualThreshold !== undefined) {
      const typed = req.body.manualThreshold === null ? '' : String(req.body.manualThreshold).trim();
      if (typed && (!THRESHOLD.test(typed) || Number(typed) <= 0)) {
        return res.status(400).json({ error: 'Threshold must be an amount like 250 or 250.50' });
      }
      data.manualThreshold = typed || null;
      // A different threshold is a different question: ask it afresh.
      data.thresholdLevel = 0;
    }
    if (Object.keys(data).length === 0) return res.status(400).json({ error: 'Nothing to change' });

    await prisma.adAccountWatch.upsert({
      where: { storeId_adAccountId: { storeId, adAccountId } },
      create: { storeId, adAccountId, ...data },
      update: data
    });
    res.json({ accounts: await listWatched(storeId) });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Failed to save' });
  }
});

export default router;
