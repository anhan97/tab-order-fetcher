/**
 * Campaign names typed by hand, the customer lifecycle strategy and the
 * country list.
 */
import { describe, expect, it } from 'vitest';
import {
  STARTER_PRESETS,
  launchRequestSchema,
  presetConfigSchema,
  type LaunchPresetConfig,
  type LauncherAudience,
  type Lifecycle
} from '@contract/ads-launcher';
import { COMMON_COUNTRIES, allCountries, countryName, isKnownCountry } from './countries';
import { lifecycleText } from './format';
import type { PoolItem } from './pool';
import { audienceRefIssues, buildStructureRequests, newCustomersFor, planStructure, type LaunchSetup } from './structure';
import { initialWizardState, wizardReducer, type WizardState } from './wizard-state';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const creative = (name: string, n: number, angle = 'Angle'): PoolItem => ({
  key: uuid(n), kind: 'creative', creativeId: uuid(n), postId: null, name, angle,
  thumbUrl: null, mediaUrl: null, mediaType: 'image',
  productId: '111', productTitle: 'Comb', productCode: 'COMB',
  primaryText: 'P', headline: 'H', description: ''
});

const config = (patch: (c: LaunchPresetConfig) => void = () => {}): LaunchPresetConfig => {
  const c: LaunchPresetConfig = JSON.parse(JSON.stringify(STARTER_PRESETS[0].config));
  patch(c);
  return c;
};

const NOW = new Date('2026-10-07T08:00:00Z');
const plan = (c: LaunchPresetConfig, items: PoolItem[], campaignNames?: Record<number, string>) =>
  planStructure({ config: c, items, campaignNames, product: { title: 'Comb', code: 'COMB' }, presetName: 'P', now: NOW, timeZone: 'UTC' });

const SETUP: LaunchSetup = {
  adAccountId: '900000000000001', pixelId: '2000000002', pageId: '1000000001', instagramUserId: '',
  storeId: 's', landingUrl: 'https://shop.com/products/comb', displayLink: 'shop.com', urlTags: 'utm_source=fb'
};

const NEW_CUSTOMERS: Lifecycle = { strategy: 'new_customers', purchaseWindowDays: 180 };

describe('campaign names typed by hand', () => {
  it('win over the template, and the ad sets follow', () => {
    const p = plan(config(), [creative('A', 1)], { 0: '  Comb   launch  week 41 ' });
    expect(p.campaigns[0]).toMatchObject({ name: 'Comb launch week 41', templateName: 'COMB | CBO | 07/10', renamed: true });
    expect(p.campaigns[0].adsets[0].name).toBe('Comb launch week 41 | Broad');
  });

  it('only the campaign named: the others keep the template', () => {
    const p = plan(config(c => { c.structure.campaigns = 3; }), [creative('A', 1)], { 1: 'Second' });
    expect(p.campaigns.map(c => c.name)).toEqual(['COMB | CBO | 07/10 #1', 'Second', 'COMB | CBO | 07/10 #3']);
    expect(p.campaigns.map(c => c.renamed)).toEqual([false, true, false]);
  });

  it('a blank name is no name; a name for a campaign that is not there is ignored', () => {
    const p = plan(config(), [creative('A', 1)], { 0: '   ', 7: 'Ghost' });
    expect(p.campaigns).toHaveLength(1);
    expect(p.campaigns[0]).toMatchObject({ name: 'COMB | CBO | 07/10', renamed: false });
  });

  it('is what the launch sends', () => {
    const c = config();
    const [r] = buildStructureRequests({ plan: plan(c, [creative('A', 1)], { 0: 'My campaign' }), config: c, setup: SETUP });
    expect(r.campaign).toMatchObject({ mode: 'new', name: 'My campaign' });
    expect(launchRequestSchema.safeParse({ ...r, requestId: uuid(99) }).success).toBe(true);
  });

  describe('state', () => {
    const start = (patch: (c: LaunchPresetConfig) => void = () => {}): WizardState => {
      let s = initialWizardState();
      s = wizardReducer(s, { type: 'preset', presetId: 'p1', config: config(patch) });
      return wizardReducer(s, { type: 'campaignName', index: 0, name: ' Typed ' });
    };

    it('keeps the name, drops it when cleared', () => {
      const s = start();
      expect(s.campaignNames).toEqual({ 0: 'Typed' });
      expect(wizardReducer(s, { type: 'campaignName', index: 0, name: null }).campaignNames).toEqual({});
      expect(wizardReducer(s, { type: 'campaignName', index: 0, name: '  ' }).campaignNames).toEqual({});
    });

    it('survives a pool change with a fixed number of campaigns and a settings edit', () => {
      let s = wizardReducer(start(), { type: 'pool/add', items: [creative('A', 1)] });
      expect(s.campaignNames).toEqual({ 0: 'Typed' });
      s = wizardReducer(s, { type: 'config', config: config(c => { c.campaign.dailyBudget = '75'; }) });
      expect(s.campaignNames).toEqual({ 0: 'Typed' });
      // The ad sets are cut differently; the campaign is still the same one.
      s = wizardReducer(s, { type: 'config', config: config(c => { c.structure.splitByAngle = true; }) });
      expect(s.campaignNames).toEqual({ 0: 'Typed' });
      s = wizardReducer(s, { type: 'config', config: config(c => { c.structure.adsetsPerCampaign = 'n'; c.structure.adsPerAdset = 1; }) });
      expect(s.campaignNames).toEqual({ 0: 'Typed' });
    });

    it('goes when the campaigns are no longer the same ones', () => {
      // One campaign per item: another item shifts which campaign is which.
      const perItem = start(c => { c.structure = { campaigns: 'n', adsetsPerCampaign: 1, adsPerAdset: 1 }; });
      expect(wizardReducer(perItem, { type: 'pool/add', items: [creative('A', 1)] }).campaignNames).toEqual({});
      const perAngle = config(c => { c.structure = { campaigns: 'n', adsetsPerCampaign: 1, adsPerAdset: 1, splitByAngle: true }; });
      expect(wizardReducer(perItem, { type: 'config', config: perAngle }).campaignNames).toEqual({});
      // Another structure, another preset, another launch.
      expect(wizardReducer(start(), { type: 'config', config: config(c => { c.structure.campaigns = 2; }) }).campaignNames).toEqual({});
      expect(wizardReducer(start(), { type: 'preset', presetId: 'p2', config: config() }).campaignNames).toEqual({});
      expect(wizardReducer(start(), { type: 'launchMore' }).campaignNames).toEqual({});
    });
  });
});

describe('customer lifecycle strategy', () => {
  it('a preset without one reaches everyone', () => {
    expect(newCustomersFor(config(), 'OUTCOME_SALES')).toBeNull();
    expect(newCustomersFor(config(c => { c.adset.lifecycle = { strategy: 'all', purchaseWindowDays: 180 }; }), 'OUTCOME_SALES')).toBeNull();
  });

  it('acquire new customers: every new ad set carries who to leave out', () => {
    const c = config(cfg => {
      cfg.structure = { campaigns: 1, adsetsPerCampaign: 2, adsPerAdset: 'n' };
      cfg.adset.lifecycle = {
        strategy: 'new_customers',
        purchaseWindowDays: 90,
        existingCustomers: [{ id: '501', name: 'Buyers' }, { id: '501', name: 'Buyers again' }],
        engagedAudiences: [{ id: '601', name: 'Visitors 30d' }]
      };
    });
    const [r] = buildStructureRequests({ plan: plan(c, [creative('A', 1)]), config: c, setup: SETUP });
    expect(r.adsets).toHaveLength(2);
    for (const a of r.adsets) {
      expect(a).toMatchObject({ newCustomers: { purchaseWindowDays: 90, existingCustomerIds: ['501'], engagedAudienceIds: ['601'] } });
    }
    expect(launchRequestSchema.safeParse({ ...r, requestId: uuid(99) }).success).toBe(true);
  });

  it('only Sales campaigns: another objective sends nothing', () => {
    const c = config(cfg => { cfg.adset.lifecycle = NEW_CUSTOMERS; cfg.campaign.objective = 'OUTCOME_TRAFFIC'; cfg.adset.optimizationGoal = 'LINK_CLICKS'; });
    const [r] = buildStructureRequests({ plan: plan(c, [creative('A', 1)]), config: c, setup: SETUP });
    expect(r.adsets[0]).not.toHaveProperty('newCustomers');
  });

  it('an existing campaign decides by its own objective', () => {
    const c = config(cfg => { cfg.adset.lifecycle = NEW_CUSTOMERS; });
    const existing = (objective: string) => ({
      externalId: '700', name: 'Old', status: 'ACTIVE', objective, dailyBudget: '5000', lifetimeBudget: null, bidStrategy: 'LOWEST_COST_WITHOUT_CAP' as const, adsets: []
    });
    const build = (objective: string) =>
      buildStructureRequests({
        plan: plan(c, [creative('A', 1)]), config: c, setup: SETUP,
        target: { mode: 'existing', campaignId: '700' }, existingCampaign: existing(objective)
      })[0].adsets[0];
    expect(build('OUTCOME_SALES')).toMatchObject({ newCustomers: { purchaseWindowDays: 180 } });
    expect(build('OUTCOME_TRAFFIC')).not.toHaveProperty('newCustomers');
  });

  it('must say who an existing customer is', () => {
    const bad = presetConfigSchema.safeParse(config(c => { c.adset.lifecycle = { strategy: 'new_customers' }; }));
    expect(bad.success).toBe(false);
    expect(plan(config(c => { c.adset.lifecycle = { strategy: 'new_customers' }; }), [creative('A', 1)]).issues.join(' ')).toMatch(/existing customer/);
    expect(presetConfigSchema.safeParse(config(c => { c.adset.lifecycle = { strategy: 'new_customers', existingCustomers: [{ id: '501', name: 'Buyers' }] }; })).success).toBe(true);
    expect(presetConfigSchema.safeParse(config(c => { c.adset.lifecycle = { strategy: 'all' }; })).success).toBe(true);
  });

  it('lists from another ad account block the launch', () => {
    const c = config(cfg => {
      cfg.adset.lifecycle = { strategy: 'new_customers', existingCustomers: [{ id: '501', name: 'Buyers' }], engagedAudiences: [{ id: '601', name: 'Visitors' }] };
    });
    const account: LauncherAudience[] = [{ externalId: '501', name: 'Buyers', subtype: 'CUSTOM', approximateCount: 1000 }];
    expect(audienceRefIssues(c, account)).toEqual(["Customer lifecycle: engaged audience 'Visitors' is not in this ad account"]);
    expect(audienceRefIssues(c, null)).toEqual([]);
    // Switched off: the lists it remembers do not matter.
    expect(audienceRefIssues(config(cfg => { cfg.adset.lifecycle = { ...c.adset.lifecycle!, strategy: 'all' }; }), [])).toEqual([]);
  });

  it('reads back in one line', () => {
    expect(lifecycleText(NEW_CUSTOMERS)).toBe('New customers only · buyers of 180 days');
    expect(lifecycleText({ strategy: 'new_customers', purchaseWindowDays: 730, existingCustomers: [{ id: '1', name: 'a' }, { id: '2', name: 'b' }], engagedAudiences: [{ id: '3', name: 'c' }] }))
      .toBe('New customers only · buyers of 2 years · 2 lists · −1 engaged');
    expect(lifecycleText({ strategy: 'all' })).toBe('');
    expect(lifecycleText(undefined)).toBe('');
  });
});

describe('countries', () => {
  it('lists every country once, by name, with its code', () => {
    const all = allCountries();
    expect(all.length).toBeGreaterThan(200);
    expect(new Set(all.map(c => c.code)).size).toBe(all.length);
    expect(all.every(c => /^[A-Z]{2}$/.test(c.code) && c.name.length > 1)).toBe(true);
    expect(all.find(c => c.code === 'US')?.name).toBe('United States');
    expect(all.find(c => c.code === 'VN')?.name).toBe('Vietnam');
    const names = all.map(c => c.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'en')));
  });

  it('leaves out what Meta cannot target; the usual ones are all in the list', () => {
    for (const code of ['CU', 'IR', 'KP', 'SY']) expect(isKnownCountry(code)).toBe(false);
    for (const code of COMMON_COUNTRIES) expect(isKnownCountry(code)).toBe(true);
    expect(isKnownCountry('us')).toBe(true);
  });

  it('names a code that is not in the list as best it can', () => {
    expect(countryName('CU')).toBe('Cuba');
    expect(countryName('ZZ')).toMatch(/ZZ|Unknown/);
  });
});
