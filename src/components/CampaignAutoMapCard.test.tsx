import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CampaignAutoMapCard, storeHostsLabel, summaryLine, type AutoMapSummary } from './CampaignAutoMapCard';

vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

const store = {
  id: 's1', storeDomain: 'alpha.myshopify.com', name: 'Alpha',
  domains: ['alpha.myshopify.com', 'alpha.com'], extraDomains: ['old-alpha.com'], domainsCheckedAt: null
};
const summary = (o: Partial<AutoMapSummary> = {}): AutoMapSummary => ({
  ranAt: '2026-12-13T10:00:00Z', campaignsSeen: 12, accounts: 2,
  mapped: [{ campaignId: 'c1', campaignName: 'Mug - Broad', storeDomain: 'alpha.myshopify.com', via: 'auto_url', matchedOn: 'https://alpha.com/p' }],
  moved: [], conflicts: [], alreadyMapped: 5, keptManual: 1, skippedByUser: 0, unmatched: 3, errors: [], ...o
});
const res = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body }) as Response;

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

it('summaryLine and storeHostsLabel', () => {
  expect(summaryLine(summary({ conflicts: [{ campaignId: 'c9', campaignName: null, storeDomains: ['a', 'b'], urls: [] }] })))
    .toBe('1 newly mapped · 1 need a decision · 6 already mapped — 12 campaigns in 2 ad accounts');
  expect(storeHostsLabel(store)).toEqual(['alpha.myshopify.com', 'alpha.com', 'old-alpha.com']);
});

describe('CampaignAutoMapCard', () => {
  const headers = { Authorization: 'Bearer x' };

  it('shows the last run and the matched domains', async () => {
    fetchMock.mockResolvedValueOnce(res({ stores: [store], last: summary() }));
    render(<CampaignAutoMapCard authHeaders={headers} onMapped={() => {}} />);
    expect(await screen.findByTestId('automap-summary')).toHaveTextContent('1 newly mapped');
    fireEvent.click(screen.getByRole('button', { name: /details/i }));
    expect(screen.getByText('old-alpha.com')).toBeInTheDocument();
    expect(screen.getByText('Mug - Broad')).toBeInTheDocument();
  });

  it('"Map now" runs the mapper and refreshes the list when something changed', async () => {
    fetchMock
      .mockResolvedValueOnce(res({ stores: [store], last: null }))
      .mockResolvedValueOnce(res({ stores: [store], last: summary({ conflicts: [{ campaignId: 'c2', campaignName: 'Split', storeDomains: ['alpha.myshopify.com', 'beta.myshopify.com'], urls: [] }] }) }));
    const onMapped = vi.fn();
    render(<CampaignAutoMapCard authHeaders={headers} onMapped={onMapped} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: /map now/i }));
    await waitFor(() => expect(onMapped).toHaveBeenCalled());
    expect(fetchMock.mock.calls[1][0]).toBe('/api/facebook/campaign-mapping/auto');
    expect(fetchMock.mock.calls[1][1].method).toBe('POST');
    expect(screen.getByText(/Split → alpha.myshopify.com, beta.myshopify.com/)).toBeInTheDocument();
  });

  it('saves extra domains', async () => {
    fetchMock
      .mockResolvedValueOnce(res({ stores: [store], last: null }))
      .mockResolvedValueOnce(res({ store: { ...store, extraDomains: ['new-alpha.com'] } }));
    render(<CampaignAutoMapCard authHeaders={headers} onMapped={() => {}} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: /details/i }));
    fireEvent.click(await screen.findByRole('button', { name: /extra domains/i }));
    fireEvent.change(screen.getByPlaceholderText('old-domain.com, other.com'), { target: { value: 'new-alpha.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('new-alpha.com')).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('/api/facebook/campaign-mapping/store-domains');
    expect(JSON.parse(init.body)).toEqual({ storeId: 's1', extraDomains: ['new-alpha.com'] });
  });
});
