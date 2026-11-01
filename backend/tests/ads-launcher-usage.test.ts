import { describe, it, expect } from 'vitest';
import { aggregateUsage, type UsageAd } from '../src/ads-launcher/launch-usage';

const ad = (over: Partial<UsageAd> = {}): UsageAd => ({
  pageId: 'P1',
  pixelId: 'X1',
  storeId: 'S1',
  productId: 'A',
  createdAt: new Date('2026-10-01T00:00:00Z'),
  ...over
});

describe('aggregateUsage', () => {
  it('counts per product, store and other stores', () => {
    const { pages, pixels } = aggregateUsage(
      [ad(), ad(), ad({ productId: 'B' }), ad({ pageId: 'P2', pixelId: 'X2', storeId: 'S2', productId: 'A' })],
      { storeId: 'S1', productId: 'A' }
    );
    expect(pages).toEqual([
      expect.objectContaining({ id: 'P1', productAds: 2, storeAds: 3, otherStoreAds: 0 }),
      // Same product id in another store is not this store's product.
      expect.objectContaining({ id: 'P2', productAds: 0, storeAds: 0, otherStoreAds: 1 })
    ]);
    expect(pixels.map(p => p.id)).toEqual(['X1', 'X2']);
  });

  it('ranks this product first, then this store, then the most recent', () => {
    const { pages } = aggregateUsage(
      [
        ad({ pageId: 'store', productId: 'B' }),
        ad({ pageId: 'store', productId: 'B' }),
        ad({ pageId: 'product' }),
        ad({ pageId: 'old', storeId: 'S2', createdAt: new Date('2026-01-01T00:00:00Z') }),
        ad({ pageId: 'recent', storeId: 'S2', createdAt: new Date('2026-09-01T00:00:00Z') })
      ],
      { storeId: 'S1', productId: 'A' }
    );
    expect(pages.map(p => p.id)).toEqual(['product', 'store', 'recent', 'old']);
  });

  it('skips ads without a page or pixel, keeps the latest use, and works without a product', () => {
    const { pages, pixels } = aggregateUsage(
      [ad({ pixelId: null }), ad({ pageId: null, pixelId: 'X1' }), ad({ createdAt: new Date('2026-10-20T00:00:00Z') })],
      { storeId: 'S1' }
    );
    expect(pages).toEqual([{ id: 'P1', productAds: 0, storeAds: 2, otherStoreAds: 0, lastUsedAt: '2026-10-20T00:00:00.000Z' }]);
    expect(pixels[0]).toMatchObject({ id: 'X1', storeAds: 2 });
  });
});
