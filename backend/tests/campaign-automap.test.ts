/**
 * Pure parts of the campaign auto-mapper: host normalisation, landing URLs
 * in every creative shape, host → store index and the per-campaign decision.
 */
import { describe, it, expect } from 'vitest';
import {
  normalizeHost, landingUrlsOfCreative, buildHostIndex, storeForHost, decideStoreByUrls, pickPreferred
} from '../src/services/campaign-automap.service';

describe('normalizeHost', () => {
  it.each([
    ['https://WWW.Shop.com:443/products/x?utm_source=fb', 'shop.com'],
    ['http://shop.com.', 'shop.com'],
    ['shop.com/products/x', 'shop.com'],
    ['abc.myshopify.com', 'abc.myshopify.com'],
    ['  https://sub.brand.co.uk/p  ', 'sub.brand.co.uk']
  ])('%s → %s', (input, host) => expect(normalizeHost(input)).toBe(host));
  it.each([[''], ['not a url'], [null], [42], ['localhost']])('%s → null', input => expect(normalizeHost(input)).toBeNull());
});

describe('landingUrlsOfCreative', () => {
  it('reads single image / video, carousel, catalog and dynamic creative links', () => {
    const urls = landingUrlsOfCreative({
      link_url: 'https://a.com/1',
      object_story_spec: {
        link_data: {
          link: 'https://a.com/2',
          call_to_action: { value: { link: 'https://a.com/3' } },
          child_attachments: [{ link: 'https://a.com/4' }, { call_to_action: { value: { link: 'https://a.com/5' } } }]
        },
        video_data: { call_to_action: { value: { link: 'https://a.com/6' } } },
        template_data: { link: 'https://a.com/7' }
      },
      asset_feed_spec: { link_urls: [{ website_url: 'https://a.com/8' }, { website_url: 'https://a.com/8' }] }
    });
    expect(urls).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map(n => `https://a.com/${n}`));
  });
  it('is empty for post-based ads and junk', () => {
    expect(landingUrlsOfCreative({ effective_object_story_id: '1_2' })).toEqual([]);
    expect(landingUrlsOfCreative(null)).toEqual([]);
  });
});

describe('host index', () => {
  const index = buildHostIndex([
    { storeId: 's1', hosts: ['alpha.myshopify.com', 'www.alpha.com'] },
    { storeId: 's2', hosts: ['beta.myshopify.com', 'beta.com', 'shared.com'] },
    { storeId: 's3', hosts: ['shared.com'] }
  ]);
  it('maps each host to its store rows (two rows = same storefront connected twice)', () => {
    expect(index.get('alpha.com')).toEqual(['s1']);
    expect(index.get('beta.myshopify.com')).toEqual(['s2']);
    expect(index.get('shared.com')).toEqual(['s2', 's3']);
  });
  it('matches subdomains to the parent domain', () => {
    expect(storeForHost('shop.alpha.com', index)).toEqual(['s1']);
    expect(storeForHost('alpha.com', index)).toEqual(['s1']);
    expect(storeForHost('gamma.com', index)).toEqual([]);
    expect(storeForHost('com', index)).toEqual([]);
  });
  it('pickPreferred chooses the row with the most mappings', () => {
    expect(pickPreferred(['a'])).toBe('a');
    expect(pickPreferred(['a', 'b'])).toBeNull();
    expect(pickPreferred(['a', 'b'], new Map([['b', 6]]))).toBe('b');
    expect(pickPreferred(['a', 'b'], new Map([['a', 2], ['b', 2]]))).toBeNull();
  });
});

describe('decideStoreByUrls', () => {
  const index = buildHostIndex([
    { storeId: 's1', hosts: ['alpha.com'] },
    { storeId: 's2', hosts: ['beta.com'] }
  ]);
  it('one store when every recognised link points at it', () => {
    expect(decideStoreByUrls(['https://alpha.com/p/1', 'https://www.alpha.com/p/2', 'https://m.me/page'], index))
      .toEqual({ kind: 'match', storeId: 's1', url: 'https://alpha.com/p/1' });
  });
  it('conflict when links point at two stores', () => {
    const d = decideStoreByUrls(['https://alpha.com/p', 'https://beta.com/p'], index);
    expect(d.kind).toBe('conflict');
    expect(d.kind === 'conflict' && d.storeIds.sort()).toEqual(['s1', 's2']);
  });
  it('ignores Facebook / Instagram / WhatsApp destinations and unknown hosts', () => {
    expect(decideStoreByUrls(['https://www.facebook.com/x', 'https://wa.me/1', 'https://other.com'], index)).toEqual({ kind: 'none' });
  });
  it('two rows of one storefront: account access, then existing mappings decide', () => {
    const dup = buildHostIndex([{ storeId: 'r1', hosts: ['caryona.com'] }, { storeId: 'r2', hosts: ['caryona.com'] }]);
    expect(decideStoreByUrls(['https://caryona.com/p'], dup, new Set(['r2']))).toEqual({ kind: 'match', storeId: 'r2', url: 'https://caryona.com/p' });
    expect(decideStoreByUrls(['https://caryona.com/p'], dup, undefined, new Map([['r2', 6]]))).toEqual({ kind: 'match', storeId: 'r2', url: 'https://caryona.com/p' });
    expect(decideStoreByUrls(['https://caryona.com/p'], dup).kind).toBe('conflict');
  });
  it('only considers stores the ad account may map to', () => {
    expect(decideStoreByUrls(['https://alpha.com/p', 'https://beta.com/p'], index, new Set(['s2'])))
      .toEqual({ kind: 'match', storeId: 's2', url: 'https://beta.com/p' });
    expect(decideStoreByUrls(['https://alpha.com/p'], index, new Set(['s2']))).toEqual({ kind: 'none' });
  });
});
