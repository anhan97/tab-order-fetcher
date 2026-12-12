import { describe, expect, it } from 'vitest';
import type { LauncherOptions, LauncherUsageRow } from '@contract/ads-launcher';
import { identityAckKey, identityWarnings, suggestedRow, usageLabel } from './identity-guard';
import { barePostItem } from './pool';

const OPTIONS = {
  pages: [
    { externalId: '1', name: 'Hairzo', pictureUrl: null, instagramUserId: null, linked: true },
    { externalId: '2', name: 'Petzo', pictureUrl: null, instagramUserId: null, linked: true },
    { externalId: '3', name: 'New Page', pictureUrl: null, instagramUserId: null, linked: false }
  ],
  pixels: [{ externalId: '11', name: 'Hairzo pixel' }, { externalId: '12', name: 'Petzo pixel' }]
} as unknown as LauncherOptions;

const row = (id: string, productAds: number, storeAds: number, otherStoreAds = 0): LauncherUsageRow =>
  ({ id, productAds, storeAds, otherStoreAds, lastUsedAt: '2026-10-01T00:00:00Z' });

const warn = (pageId: string, pixelId: string, pages: LauncherUsageRow[], pixels: LauncherUsageRow[] = [], extra = {}) =>
  identityWarnings({ pageId, pixelId, pixelMatters: true, options: OPTIONS, usage: { pages, pixels }, productTitle: 'Comb', ...extra });

describe('identityWarnings', () => {
  it('a page unlike what this product has used', () => {
    const [w] = warn('2', '', [row('1', 12, 12), row('2', 0, 0, 40)]);
    expect(w).toMatchObject({ kind: 'page', id: '2' });
    expect(w.message).toBe('"Comb" has only run on page Hairzo (12 ads). You picked Petzo.');
  });

  it('the page this product used: nothing to say', () => {
    expect(warn('1', '', [row('1', 12, 12)])).toEqual([]);
  });

  it('a new product falls back to the store', () => {
    const [w] = warn('2', '', [row('1', 0, 5)]);
    expect(w.message).toBe("This store's ads have only run on page Hairzo (5 ads). You picked Petzo.");
    expect(warn('1', '', [row('1', 0, 5)])).toEqual([]);
  });

  it('no history in this store: a page another store runs on still warns', () => {
    const [w] = warn('2', '', [row('2', 0, 0, 8)]);
    expect(w.message).toBe('Page Petzo has only run ads for another store (8 ads).');
  });

  it('no history at all: no warning, the forced pick is the guard', () => {
    expect(warn('3', '11', [], [])).toEqual([]);
  });

  it('the pixel is judged the same way, and only when it is used', () => {
    const [w] = warn('1', '12', [row('1', 3, 3)], [row('11', 3, 3)]);
    expect(w).toMatchObject({ kind: 'pixel', id: '12' });
    expect(w.message).toBe('"Comb" has only run on pixel Hairzo pixel (3 ads). You picked Petzo pixel.');
    expect(warn('1', '12', [row('1', 3, 3)], [row('11', 3, 3)], { pixelMatters: false })).toEqual([]);
  });

  it('a page or pixel no longer offered is no alternative to the pick', () => {
    expect(warn('2', '', [row('99', 12, 12)])).toEqual([]);
  });

  it('nothing picked or history not loaded: silent', () => {
    expect(warn('', '', [row('1', 12, 12)])).toEqual([]);
    expect(identityWarnings({ pageId: '2', pixelId: '', pixelMatters: true, options: OPTIONS, usage: null })).toEqual([]);
  });

  it('a post from another page warns even without history', () => {
    const items = [barePostItem('1_100'), barePostItem('1_200'), barePostItem('2_300')];
    const [w] = identityWarnings({ pageId: '2', pixelId: '', pixelMatters: true, options: OPTIONS, usage: null, items });
    expect(w).toMatchObject({ kind: 'post' });
    expect(w.message).toMatch(/^2 selected posts belong to another page\. You picked Petzo\.$/);
    expect(identityWarnings({ pageId: '1', pixelId: '', pixelMatters: true, options: OPTIONS, usage: null, items: [barePostItem('1_100')] })).toEqual([]);
  });

  it('a confirmation covers these picks only', () => {
    const a = identityAckKey(warn('2', '', [row('1', 12, 12)]));
    const b = identityAckKey(warn('3', '', [row('1', 12, 12)]));
    expect(a).not.toBe(b);
    expect(identityAckKey([])).toBe('');
  });
});

describe('suggestions', () => {
  it('offers the first row used here, among what is offered', () => {
    const rows = [row('9', 5, 5), row('1', 3, 3), row('2', 0, 1), row('3', 0, 0, 7)];
    expect(suggestedRow(rows, ['1', '2', '3'])?.id).toBe('1');
    expect(suggestedRow([row('3', 0, 0, 7)], ['3'])).toBeNull();
    expect(suggestedRow(undefined)).toBeNull();
  });

  it('labels how a row was used', () => {
    expect(usageLabel(row('1', 1, 4))).toBe('This product · 1 ad');
    expect(usageLabel(row('1', 0, 4))).toBe('This store · 4 ads');
    expect(usageLabel(row('1', 0, 0, 2))).toBe('Another store');
    expect(usageLabel(undefined)).toBeNull();
  });
});
