/**
 * POST /api/mcp — the store-metrics MCP server (Streamable HTTP, stateless).
 *
 * Auth: `Authorization: Bearer mcp_…`, an API token made under the user menu
 * → "API token (MCP)". Connect an agent with e.g.
 *   claude mcp add --transport http store-metrics https://<host>/api/mcp \
 *     --header "Authorization: Bearer mcp_…"
 */
import { Router, type Request, type Response, type NextFunction } from 'express';
import { verifyApiToken, type ApiTokenPrincipal } from '../lib/api-token';
import { handleMcpPost } from '../mcp/protocol';
import { STORE_TOOLS, SERVER_INFO } from '../mcp/tools';

const router = Router();

/**
 * The Dashboard's default timezone (src/utils/dateUtils DEFAULT_TZ, sent as
 * X-Tz), so "today" and the live last 3 days match what the merchant sees.
 */
export const MCP_DEFAULT_TZ = process.env.MCP_DEFAULT_TZ || 'America/Los_Angeles';

// Per-token budget: an agent loop gone wrong should not hammer the database.
const WINDOW_MS = 60_000;
const MAX_CALLS_PER_WINDOW = Number(process.env.MCP_RATE_LIMIT_PER_MIN || 120);
const usage = new Map<string, { windowStart: number; calls: number }>();

export function overRateLimit(tokenId: string, now = Date.now()): boolean {
  const u = usage.get(tokenId);
  if (!u || now - u.windowStart >= WINDOW_MS) {
    usage.set(tokenId, { windowStart: now, calls: 1 });
    return false;
  }
  u.calls++;
  return u.calls > MAX_CALLS_PER_WINDOW;
}

interface McpRequest extends Request {
  apiPrincipal?: ApiTokenPrincipal;
}

// Header values must be plain ASCII (Node throws otherwise), so the readable
// explanation goes in the body only.
const unauthorized = (res: Response, detail: string) =>
  res
    .status(401)
    .set('WWW-Authenticate', 'Bearer realm="store-metrics", error="invalid_token"')
    .json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: `Unauthorized: ${detail}` } });

async function requireApiToken(req: McpRequest, res: Response, next: NextFunction) {
  const auth = req.header('authorization') || '';
  if (!auth.startsWith('Bearer ')) return unauthorized(res, 'missing Bearer token (create one under the user menu → API token)');
  try {
    const principal = await verifyApiToken(auth.slice(7).trim());
    if (!principal) return unauthorized(res, 'token is unknown, revoked or expired, or the account is not active');
    if (overRateLimit(principal.tokenId)) {
      return res.status(429).json({ jsonrpc: '2.0', id: null, error: { code: -32002, message: `Rate limit: at most ${MAX_CALLS_PER_WINDOW} calls per minute per token` } });
    }
    req.apiPrincipal = principal;
    next();
  } catch (e: any) {
    console.error('[mcp] auth failed:', e?.message);
    res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
  }
}

router.post('/', requireApiToken, async (req: McpRequest, res: Response) => {
  try {
    const out = await handleMcpPost(req.body, STORE_TOOLS, {
      principal: req.apiPrincipal!,
      now: new Date(),
      defaultTz: MCP_DEFAULT_TZ
    }, SERVER_INFO);
    if (out.body === undefined) return res.status(out.status).end();
    res.status(out.status).json(out.body);
  } catch (e: any) {
    // Tool failures are already answered inside handleMcpPost; this is the transport itself.
    console.error('[mcp] request failed:', e);
    res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
  }
});

// No server-initiated stream and no sessions: the spec allows 405 for both.
const notAllowed = (_req: Request, res: Response) =>
  res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed: this MCP server only accepts POST' } });
router.get('/', notAllowed);
router.delete('/', notAllowed);

export default router;
