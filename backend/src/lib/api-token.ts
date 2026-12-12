/**
 * Long-lived read-only API tokens, for agents calling the MCP endpoint.
 *
 * The plain token ("mcp_" + 43 base64url chars) is shown once at creation;
 * only its SHA-256 is stored. A token acts as its owner and never more: each
 * MCP call still resolves the store through the owner's own access, so
 * revoking a store grant also cuts off every token of that member.
 */
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export const API_TOKEN_PREFIX = 'mcp_';
/** "mcp_" + 8 chars, stored to tell tokens apart in the UI. */
const SHOWN_PREFIX_LENGTH = 12;

export const hashApiToken = (token: string): string =>
  crypto.createHash('sha256').update(token).digest('hex');

export function generateApiToken(): { token: string; hash: string; prefix: string } {
  const token = API_TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  return { token, hash: hashApiToken(token), prefix: token.slice(0, SHOWN_PREFIX_LENGTH) };
}

export const looksLikeApiToken = (s: string): boolean =>
  s.startsWith(API_TOKEN_PREFIX) && s.length >= 40 && s.length <= 128;

export interface ApiTokenPrincipal {
  tokenId: string;
  userId: string;
  /** Stores the token is limited to; empty = every store the user can open. */
  storeIds: string[];
}

export interface ApiTokenRow {
  id: string;
  userId: string;
  storeIds: string[];
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  user: { status: string | null };
}

/** Why a stored token cannot be used right now, or null when it can. */
export function apiTokenRejection(row: ApiTokenRow | null, now: Date): string | null {
  if (!row) return 'unknown token';
  if (row.revokedAt) return 'token revoked';
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return 'token expired';
  // Same gate as requireActive: a PENDING or SUSPENDED owner's tokens stop working.
  if ((row.user.status || 'ACTIVE') !== 'ACTIVE') return 'account not active';
  return null;
}

// An agent fires many calls per session: write lastUsedAt at most once a minute.
const TOUCH_EVERY_MS = 60_000;

/** The principal behind a bearer token, or null when it is not a usable API token. */
export async function verifyApiToken(token: string, now: Date = new Date()): Promise<ApiTokenPrincipal | null> {
  if (!looksLikeApiToken(token)) return null;
  const row = await prisma.apiToken.findUnique({
    where: { tokenHash: hashApiToken(token) },
    select: {
      id: true, userId: true, storeIds: true, expiresAt: true, revokedAt: true, lastUsedAt: true,
      user: { select: { status: true } }
    }
  });
  if (apiTokenRejection(row, now)) return null;
  if (!row!.lastUsedAt || now.getTime() - row!.lastUsedAt.getTime() >= TOUCH_EVERY_MS) {
    prisma.apiToken.update({ where: { id: row!.id }, data: { lastUsedAt: now } }).catch(() => {});
  }
  return { tokenId: row!.id, userId: row!.userId, storeIds: row!.storeIds };
}
