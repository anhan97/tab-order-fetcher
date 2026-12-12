/**
 * Customer lifecycle strategy → Meta's ad_set_goal.
 */
import { describe, it, expect } from 'vitest';
import { adSetGoalFields, adsetFields } from '../src/ads-launcher/meta-params';
import { activeLifecycle, launchRequestSchema, type LaunchAdsetSpec } from '../src/ads-launcher/contract';

type NewAdset = Extract<LaunchAdsetSpec, { mode: 'new' }>;

const adset = (over: Partial<NewAdset> = {}): NewAdset => ({
  mode: 'new',
  name: 'AS',
  optimizationGoal: 'OFFSITE_CONVERSIONS',
  conversionEvent: 'PURCHASE',
  targeting: { countries: ['US'], ageMin: 18, ageMax: 65, genders: [], advantagePlacements: true },
  status: 'PAUSED',
  ...over
});

const CTX = { campaignId: '1', holder: { mode: 'CBO' as const, strategy: 'LOWEST_COST_WITHOUT_CAP' as const }, pixelId: '9' };

describe('adSetGoalFields', () => {
  it('existing customers only: type 2', () => {
    expect(adSetGoalFields({ purchaseWindowDays: 180 })).toEqual({ type: 2, existing_customers_auto_exclusion_retention_days: 180 });
    expect(adSetGoalFields({ existingCustomerIds: ['501', '502'] })).toEqual({ type: 2, existing_customers_exclusions: ['501', '502'] });
  });

  it('engaged audiences too: type 1', () => {
    expect(adSetGoalFields({ purchaseWindowDays: 90, existingCustomerIds: ['501'], engagedAudienceIds: ['601'] })).toEqual({
      type: 1,
      existing_customers_exclusions: ['501'],
      engaged_audiences_exclusions: ['601'],
      existing_customers_auto_exclusion_retention_days: 90
    });
  });
});

describe('adsetFields', () => {
  it('sends ad_set_goal only when the ad set acquires new customers', () => {
    expect(adsetFields(adset(), CTX)).not.toHaveProperty('ad_set_goal');
    expect(adsetFields(adset({ newCustomers: { purchaseWindowDays: 30 } }), CTX).ad_set_goal)
      .toEqual({ type: 2, existing_customers_auto_exclusion_retention_days: 30 });
  });
});

describe('contract', () => {
  const request = (objective: string, newCustomers: unknown) => ({
    adAccountId: '123',
    pageId: '456',
    pixelId: '789',
    campaign: { mode: 'new', name: 'C', objective, dailyBudget: '50', status: 'PAUSED' },
    adsets: [{ ...adset(), newCustomers, ads: [{ creativeId: '7b0c1c9e-8a43-4d36-9e37-111111111111' }] }],
    destination: { url: 'https://s.com/products/x' },
    callToAction: 'SHOP_NOW',
    adStatus: 'PAUSED',
    requestId: '7b0c1c9e-8a43-4d36-9e37-222222222222'
  });

  it('accepts a window, a list, or both', () => {
    expect(launchRequestSchema.safeParse(request('OUTCOME_SALES', { purchaseWindowDays: 180 })).success).toBe(true);
    expect(launchRequestSchema.safeParse(request('OUTCOME_SALES', { existingCustomerIds: ['501'] })).success).toBe(true);
  });

  it('rejects one that names no existing customer, an odd window, and a non-Sales campaign', () => {
    expect(launchRequestSchema.safeParse(request('OUTCOME_SALES', {})).success).toBe(false);
    expect(launchRequestSchema.safeParse(request('OUTCOME_SALES', { engagedAudienceIds: ['601'] })).success).toBe(false);
    expect(launchRequestSchema.safeParse(request('OUTCOME_SALES', { purchaseWindowDays: 45 })).success).toBe(false);
    expect(launchRequestSchema.safeParse(request('OUTCOME_TRAFFIC', { purchaseWindowDays: 180 })).success).toBe(false);
  });

  it('activeLifecycle: on, and a Sales campaign', () => {
    const on = { strategy: 'new_customers' as const, purchaseWindowDays: 180 as const };
    expect(activeLifecycle(on, 'OUTCOME_SALES')).toBe(on);
    expect(activeLifecycle(on, 'OUTCOME_LEADS')).toBeNull();
    expect(activeLifecycle({ ...on, strategy: 'all' }, 'OUTCOME_SALES')).toBeNull();
    expect(activeLifecycle(undefined, 'OUTCOME_SALES')).toBeNull();
  });
});
