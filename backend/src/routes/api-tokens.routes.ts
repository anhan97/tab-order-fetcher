/**
 * /api/api-tokens — a user's own read-only API tokens for agents (MCP).
 *
 *   GET    /                → tokens (never the token itself) + stores a token may be limited to
 *   POST   /                → { name, storeIds?, expiresInDays? } → the token, shown once
 *   POST   /:id/revoke      → stop a token working (kept for the audit trail)
 *
 * Any active user may make tokens for themselves: a token reads only what its
 * owner can read, so it never widens access.
 */
import { Router } from 'express';
import { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { requireAuth, requireActive } from '../middleware/require-auth';
import { listAccessibleStores } from '../lib/store-access';
import { generateApiToken } from '../lib/api-token';
import { audit } from '../lib/audit';

const router = Router();
const prisma = new PrismaClient();

router.use(requireAuth, requireActive);

const MAX_ACTIVE_TOKENS = 20;

const PUBLIC_FIELDS = {
  id: true, name: true, prefix: true, storeIds: true,
  lastUsedAt: true, expiresAt: true, revokedAt: true, createdAt: true
} as const;

router.get('/', async (req, res) => {
  try {
    const userId = req.userId!;
    const [tokens, stores] = await Promise.all([
      prisma.apiToken.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, select: PUBLIC_FIELDS }),
      listAccessibleStores(userId)
    ]);
    res.json({
      tokens,
      stores: stores.map(s => ({ id: s.id, storeDomain: s.storeDomain, name: s.name, access: s.access }))
    });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Internal error' });
  }
});

const createSchema = z.object({
  name: z.string().trim().min(1).max(60),
  storeIds: z.array(z.string().min(1)).max(50).optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional()
});

router.post('/', async (req, res) => {
  try {
    const userId = req.userId!;
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.map(i => i.message).join('; ') });
    const { name, storeIds = [], expiresInDays } = parsed.data;

    const accessible = new Set((await listAccessibleStores(userId)).map(s => s.id));
    const unknown = storeIds.filter(id => !accessible.has(id));
    if (unknown.length) return res.status(400).json({ error: 'You cannot open one of the selected stores.' });

    const now = new Date();
    const active = await prisma.apiToken.count({
      where: { userId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }
    });
    if (active >= MAX_ACTIVE_TOKENS) {
      return res.status(400).json({ error: `At most ${MAX_ACTIVE_TOKENS} active tokens — revoke one first.` });
    }

    const { token, hash, prefix } = generateApiToken();
    const row = await prisma.apiToken.create({
      data: {
        userId,
        name,
        tokenHash: hash,
        prefix,
        storeIds: [...new Set(storeIds)],
        expiresAt: expiresInDays ? new Date(now.getTime() + expiresInDays * 86_400_000) : null
      },
      select: PUBLIC_FIELDS
    });
    await audit({ userId, actorUserId: userId, action: 'api_token.create', target: row.id, metadata: { name, storeIds: row.storeIds, expiresAt: row.expiresAt } });
    res.status(201).json({ token, apiToken: row });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Internal error' });
  }
});

router.post('/:id/revoke', async (req, res) => {
  try {
    const userId = req.userId!;
    const row = await prisma.apiToken.findFirst({ where: { id: req.params.id, userId } });
    if (!row) return res.status(404).json({ error: 'Token not found' });
    const updated = row.revokedAt
      ? await prisma.apiToken.findUnique({ where: { id: row.id }, select: PUBLIC_FIELDS })
      : await prisma.apiToken.update({ where: { id: row.id }, data: { revokedAt: new Date() }, select: PUBLIC_FIELDS });
    if (!row.revokedAt) await audit({ userId, actorUserId: userId, action: 'api_token.revoke', target: row.id, metadata: { name: row.name } });
    res.json({ apiToken: updated });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Internal error' });
  }
});

export default router;
