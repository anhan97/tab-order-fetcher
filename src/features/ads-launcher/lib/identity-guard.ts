/**
 * Wrong page / wrong pixel guard. Ads under the wrong page or feeding the
 * wrong pixel run fine and are expensive to notice, so past launches decide
 * what is unusual: a pick that differs from what this product — else this
 * store — has always used is a warning the user must confirm. Pure.
 */
import type { LauncherOptions, LauncherUsage, LauncherUsageRow } from '@contract/ads-launcher';
import type { PoolItem } from './pool';

export interface IdentityWarning {
  kind: 'page' | 'pixel' | 'post';
  /** What the warning is about: confirming it does not cover another pick. */
  id: string;
  message: string;
}

export interface IdentityInput {
  pageId: string;
  pixelId: string;
  /** False when the pixel is not used (ads go into an existing ad set). */
  pixelMatters: boolean;
  options: LauncherOptions | null;
  usage: LauncherUsage | null;
  productTitle?: string | null;
  items?: PoolItem[];
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function listNames(rows: LauncherUsageRow[], name: (id: string) => string, count: (r: LauncherUsageRow) => number): string {
  const shown = rows.slice(0, 2).map(r => `${name(r.id)} (${plural(count(r), 'ad')})`);
  return rows.length > 2 ? `${shown.join(', ')} +${rows.length - 2}` : shown.join(', ');
}

function warningFor(
  noun: 'page' | 'pixel',
  pickedId: string,
  rows: LauncherUsageRow[],
  name: (id: string) => string,
  productTitle: string | null | undefined
): string | null {
  const picked = rows.find(r => r.id === pickedId);
  const forProduct = rows.filter(r => r.productAds > 0);
  if (forProduct.length > 0) {
    if (picked && picked.productAds > 0) return null;
    return `"${productTitle || 'This product'}" has only run on ${noun} ${listNames(forProduct, name, r => r.productAds)}. You picked ${name(pickedId)}.`;
  }
  const forStore = rows.filter(r => r.storeAds > 0);
  if (forStore.length > 0) {
    if (picked && picked.storeAds > 0) return null;
    return `This store's ads have only run on ${noun} ${listNames(forStore, name, r => r.storeAds)}. You picked ${name(pickedId)}.`;
  }
  if (picked && picked.otherStoreAds > 0) {
    return `${noun === 'page' ? 'Page' : 'Pixel'} ${name(pickedId)} has only run ads for another store (${plural(picked.otherStoreAds, 'ad')}).`;
  }
  return null;
}

export function identityWarnings(input: IdentityInput): IdentityWarning[] {
  const { pageId, pixelId, options, usage, productTitle } = input;
  const out: IdentityWarning[] = [];
  const pageName = (id: string) => options?.pages?.find(p => p.externalId === id)?.name || id;
  const pixelName = (id: string) => options?.pixels?.find(p => p.externalId === id)?.name || id;

  // History can name a page or pixel this ad account no longer offers: it is
  // no alternative to the pick, so it does not count against it.
  const offered = (rows: LauncherUsageRow[], list: Array<{ externalId: string }> | undefined) =>
    list?.length ? rows.filter(r => r.id === pageId || r.id === pixelId || list.some(x => x.externalId === r.id)) : rows;

  if (usage && pageId) {
    const message = warningFor('page', pageId, offered(usage.pages, options?.pages), pageName, productTitle);
    if (message) out.push({ kind: 'page', id: pageId, message });
  }
  if (usage && pixelId && input.pixelMatters) {
    const message = warningFor('pixel', pixelId, offered(usage.pixels, options?.pixels), pixelName, productTitle);
    if (message) out.push({ kind: 'pixel', id: pixelId, message });
  }
  // A post belongs to the page in its id (pageId_postId).
  if (pageId) {
    const foreign = (input.items ?? []).filter(i => i.kind === 'post' && i.postId && i.postId.split('_')[0] !== pageId);
    if (foreign.length > 0) {
      const page = foreign[0].pageName;
      out.push({
        kind: 'post',
        id: pageId,
        message: `${plural(foreign.length, 'selected post')} ${foreign.length === 1 ? 'belongs' : 'belong'} to another page${page ? ` (${page})` : ''}. You picked ${pageName(pageId)}.`
      });
    }
  }
  return out;
}

/** What a confirmation covers: another pick needs confirming again. */
export const identityAckKey = (warnings: IdentityWarning[]) => warnings.map(w => `${w.kind}:${w.id}`).join('|');

/** The page or pixel to offer first: this product's, else this store's. Null without history. */
export function suggestedRow(rows: LauncherUsageRow[] | undefined, offeredIds?: string[]): LauncherUsageRow | null {
  const usable = (rows ?? []).filter(r => (r.productAds > 0 || r.storeAds > 0) && (!offeredIds?.length || offeredIds.includes(r.id)));
  return usable[0] ?? null;
}

/** Short tag for a page or pixel in its picker. */
export function usageLabel(row: LauncherUsageRow | undefined): string | null {
  if (!row) return null;
  if (row.productAds > 0) return `This product · ${plural(row.productAds, 'ad')}`;
  if (row.storeAds > 0) return `This store · ${plural(row.storeAds, 'ad')}`;
  return row.otherStoreAds > 0 ? 'Another store' : null;
}
