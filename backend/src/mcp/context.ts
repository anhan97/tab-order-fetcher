/**
 * Who an MCP call acts as and which store it reads. A token never reaches
 * further than its owner: stores come from the owner's own ownership /
 * StoreMember grants (narrowed by the token's store list), and capabilities
 * — fees.view, facebook.view — from resolveStoreForUser, exactly as for a
 * browser session.
 */
import { listAccessibleStores, type AccessibleStore } from '../lib/store-access';
import { resolveStoreForUser, type ResolvedStore } from '../middleware/resolve-store';
import type { ApiTokenPrincipal } from '../lib/api-token';
import { ToolError } from './protocol';

export interface McpContext {
  principal: ApiTokenPrincipal;
  now: Date;
  /** Timezone that decides "today" when a tool call gives none. */
  defaultTz: string;
}

/** Stores this token may read: the owner's accessible stores ∩ the token's list. */
export async function storesFor(ctx: McpContext): Promise<AccessibleStore[]> {
  const all = await listAccessibleStores(ctx.principal.userId);
  const only = ctx.principal.storeIds;
  return only.length ? all.filter(s => only.includes(s.id)) : all;
}

const normalize = (s: string) =>
  s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');

/** Pick a store by id, domain, bare handle ("abc" → abc.myshopify.com) or name. */
export function matchStore(stores: AccessibleStore[], ref: string): AccessibleStore | undefined {
  const raw = ref.trim();
  const q = normalize(ref);
  return stores.find(s => s.id === raw)
    ?? stores.find(s => s.storeDomain.toLowerCase() === q)
    ?? stores.find(s => s.storeDomain.toLowerCase() === `${q}.myshopify.com`)
    ?? stores.find(s => (s.name || '').trim().toLowerCase() === raw.toLowerCase());
}

const listing = (stores: AccessibleStore[]) =>
  stores.map(s => s.storeDomain + (s.name ? ` (${s.name})` : '')).join(', ');

export async function resolveStoreArg(ctx: McpContext, ref?: string): Promise<ResolvedStore> {
  const stores = await storesFor(ctx);
  if (stores.length === 0) throw new ToolError('This token cannot open any store.');
  let pick: AccessibleStore | undefined;
  if (!ref) {
    if (stores.length > 1) throw new ToolError(`Several stores are available — pass "store". Stores: ${listing(stores)}`);
    pick = stores[0];
  } else {
    pick = matchStore(stores, ref);
    if (!pick) throw new ToolError(`Store "${ref}" is not available to this token. Stores: ${listing(stores)}`);
  }
  const resolved = await resolveStoreForUser(ctx.principal.userId, { storeId: pick.id });
  if (!resolved) throw new ToolError(`Store ${pick.storeDomain} is no longer accessible.`);
  return resolved;
}

export const seesFees = (r: ResolvedStore) => !!r.capabilities?.includes('fees.view');
export const seesAds = (r: ResolvedStore) => !!r.capabilities?.includes('facebook.view');
