import { describe, it, expect } from 'vitest';
import {
  evaluate,
  fetchBilling,
  formatAdAccountAlert,
  formatMoney,
  majorToMinor,
  parseBilling,
  usagePercent,
  type BillingSnapshot,
  type WatchMemory
} from '../src/services/ad-account-alerts.service';

const snap = (over: Partial<BillingSnapshot> = {}): BillingSnapshot => ({
  adAccountId: '123',
  name: 'Hairzo US',
  currency: 'USD',
  accountStatus: 1,
  isPrepay: false,
  balance: 10_000n,
  threshold: 25_000n,
  amountSpent: 0n,
  spendCap: null,
  ...over
});

const memory = (over: Partial<WatchMemory> = {}): WatchMemory => ({
  thresholdLevel: 0, capLevel: 0, statusAlerted: null, manualThreshold: null, seenBefore: true, ...over
});

describe('money', () => {
  it('formats minor units, whole-unit currencies as they are', () => {
    expect(formatMoney(21_240n, 'USD')).toBe('212.40 USD');
    expect(formatMoney(1_500_000n, 'VND')).toBe('1,500,000 VND');
  });

  it('reads a typed threshold in the account currency', () => {
    expect(majorToMinor('250', 'USD')).toBe(25_000n);
    expect(majorToMinor('250.5', 'USD')).toBe(25_050n);
    expect(majorToMinor('2000000', 'VND')).toBe(2_000_000n);
    expect(majorToMinor('abc', 'USD')).toBeNull();
    expect(majorToMinor(null, 'USD')).toBeNull();
  });

  it('a percentage needs a real limit', () => {
    expect(usagePercent(21_240n, 25_000n)).toBe(84.9);
    expect(usagePercent(1n, 0n)).toBeNull();
    expect(usagePercent(null, 100n)).toBeNull();
  });
});

describe('parseBilling', () => {
  it('reads Meta\'s account fields', () => {
    expect(parseBilling('123', {
      name: 'Hairzo US', currency: 'USD', account_status: 1, is_prepay_account: false,
      balance: '21240', amount_spent: '981234', spend_cap: '1000000',
      adspaymentcycle: { data: [{ threshold_amount: 25000 }] }
    })).toEqual({
      adAccountId: '123', name: 'Hairzo US', currency: 'USD', accountStatus: 1, isPrepay: false,
      balance: 21_240n, threshold: 25_000n, amountSpent: 981_234n, spendCap: 1_000_000n
    });
  });

  it('a spend cap of 0 means no limit; a missing threshold stays unknown', () => {
    const s = parseBilling('123', { balance: '10', amount_spent: '5', spend_cap: '0' });
    expect(s.spendCap).toBeNull();
    expect(s.threshold).toBeNull();
  });
});

describe('fetchBilling', () => {
  const reply = (body: any, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });

  it('drops the threshold field when Meta refuses it', async () => {
    const urls: string[] = [];
    const s = await fetchBilling('tok', '123', async url => {
      urls.push(decodeURIComponent(url));
      return urls.length === 1
        ? reply({ error: { message: '(#100) Tried accessing nonexisting field (adspaymentcycle)', code: 100 } }, false)
        : reply({ name: 'A', currency: 'USD', account_status: 1, balance: '500', amount_spent: '900', spend_cap: '1000' });
    });
    expect(urls[0]).toContain('adspaymentcycle{threshold_amount}');
    expect(urls[1]).not.toContain('adspaymentcycle');
    expect(s).toMatchObject({ balance: 500n, threshold: null, spendCap: 1000n });
  });

  it('does not retry an expired token', async () => {
    let calls = 0;
    await expect(fetchBilling('tok', '123', async () => {
      calls++;
      return reply({ error: { message: 'Error validating access token', code: 190 } }, false);
    })).rejects.toThrow('Error validating access token');
    expect(calls).toBe(1);
  });
});

describe('evaluate', () => {
  it('quiet below the level, warns once at it', () => {
    expect(evaluate(snap({ balance: 19_900n }), memory(), 80).alerts).toEqual([]);

    const first = evaluate(snap({ balance: 20_000n }), memory(), 80);
    expect(first.alerts).toEqual(['threshold']);
    expect(first.next.thresholdLevel).toBe(1);
    expect(first.threshold).toMatchObject({ percent: 80 });

    // Still above on the next run: already said.
    expect(evaluate(snap({ balance: 24_000n }), memory({ thresholdLevel: 1 }), 80).alerts).toEqual([]);
  });

  it('re-arms after the charge, not on a small dip', () => {
    const dip = evaluate(snap({ balance: 19_000n }), memory({ thresholdLevel: 1 }), 80);
    expect(dip.next.thresholdLevel).toBe(1);

    const charged = evaluate(snap({ balance: 300n }), memory({ thresholdLevel: 1 }), 80);
    expect(charged.alerts).toEqual([]);
    expect(charged.next.thresholdLevel).toBe(0);

    expect(evaluate(snap({ balance: 21_000n }), memory(charged.next as Partial<WatchMemory>), 80).alerts).toEqual(['threshold']);
  });

  it('a typed threshold wins over Meta\'s, and stands in when Meta gives none', () => {
    expect(evaluate(snap({ balance: 20_000n }), memory({ manualThreshold: '900' }), 80).alerts).toEqual([]);
    const typed = evaluate(snap({ balance: 80_000n, threshold: null }), memory({ manualThreshold: '900' }), 80);
    expect(typed.alerts).toEqual(['threshold']);
    expect(typed.threshold).toMatchObject({ limit: 90_000n });
  });

  it('no threshold known, or a prepaid account: no threshold alert', () => {
    expect(evaluate(snap({ threshold: null, balance: 99_999n }), memory(), 80).alerts).toEqual([]);
    expect(evaluate(snap({ isPrepay: true, balance: 24_999n }), memory(), 80).alerts).toEqual([]);
  });

  it('spending limit: near, then reached, each once', () => {
    const near = evaluate(snap({ amountSpent: 92_000n, spendCap: 100_000n }), memory(), 80);
    expect(near.alerts).toEqual(['cap_near']);
    expect(near.next.capLevel).toBe(1);

    const reached = evaluate(snap({ amountSpent: 100_000n, spendCap: 100_000n }), memory({ capLevel: 1 }), 80);
    expect(reached.alerts).toEqual(['cap_reached']);
    expect(reached.next.capLevel).toBe(2);
    expect(evaluate(snap({ amountSpent: 100_500n, spendCap: 100_000n }), memory({ capLevel: 2 }), 80).alerts).toEqual([]);

    // Straight past the limit between two runs: one message, the serious one.
    expect(evaluate(snap({ amountSpent: 100_000n, spendCap: 100_000n }), memory(), 80).alerts).toEqual(['cap_reached']);
  });

  it('limit raised: quiet again, and warns anew next time', () => {
    const raised = evaluate(snap({ amountSpent: 100_000n, spendCap: 500_000n }), memory({ capLevel: 2 }), 80);
    expect(raised.alerts).toEqual([]);
    expect(raised.next.capLevel).toBe(0);
  });

  it('account stops, then recovers', () => {
    const down = evaluate(snap({ accountStatus: 3 }), memory(), 80);
    expect(down.alerts).toEqual(['status_down']);
    expect(down.next.statusAlerted).toBe(3);
    expect(evaluate(snap({ accountStatus: 3 }), memory({ statusAlerted: 3 }), 80).alerts).toEqual([]);
    // A different bad status is news.
    expect(evaluate(snap({ accountStatus: 2 }), memory({ statusAlerted: 3 }), 80).alerts).toEqual(['status_down']);

    const up = evaluate(snap({ accountStatus: 1 }), memory({ statusAlerted: 3 }), 80);
    expect(up.alerts).toEqual(['status_up']);
    expect(up.next.statusAlerted).toBeNull();
  });

  it('an account already down on the first look is not announced', () => {
    const first = evaluate(snap({ accountStatus: 2 }), memory({ seenBefore: false }), 80);
    expect(first.alerts).toEqual([]);
    expect(first.next.statusAlerted).toBe(2);
  });

  it('the level is the store\'s to choose', () => {
    expect(evaluate(snap({ balance: 15_000n }), memory(), 60).alerts).toEqual(['threshold']);
    expect(evaluate(snap({ balance: 15_000n }), memory(), 90).alerts).toEqual([]);
  });
});

describe('formatAdAccountAlert', () => {
  it('threshold: the figures, the percentage and where to fix it', () => {
    const s = snap({ balance: 21_240n, name: 'Hairzo <US>' });
    const text = formatAdAccountAlert('threshold', s, evaluate(s, memory(), 80), 'Hairzo');
    expect(text).toContain('Billing threshold almost reached');
    expect(text).toContain('<b>Hairzo &lt;US&gt;</b> · act_123');
    expect(text).toContain('Unbilled spend: <b>212.40 USD</b> of 250.00 USD (84%)');
    expect(text).toContain('billing_hub/accounts/details?asset_id=123');
  });

  it('spending limit: what is left', () => {
    const s = snap({ amountSpent: 92_000n, spendCap: 100_000n });
    const text = formatAdAccountAlert('cap_near', s, evaluate(s, memory(), 80), 'Hairzo');
    expect(text).toContain('Spent: <b>920.00 USD</b> of 1,000.00 USD (92%) — 80.00 USD left');
  });

  it('stopped: says why', () => {
    const s = snap({ accountStatus: 3 });
    expect(formatAdAccountAlert('status_down', s, evaluate(s, memory(), 80), 'Hairzo')).toContain('Status: <b>Unsettled — a payment failed</b>');
  });
});
