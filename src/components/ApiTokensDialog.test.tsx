import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiTokensDialog, connectCommand, tokenState, type ApiTokenRow } from './ApiTokensDialog';

const apiFetch = vi.fn();
vi.mock('@/utils/apiClient', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

const row = (o: Partial<ApiTokenRow> = {}): ApiTokenRow => ({
  id: 't1', name: 'Ads agent', prefix: 'mcp_AbCdEfGh', storeIds: [], lastUsedAt: null,
  expiresAt: null, revokedAt: null, createdAt: '2026-12-01T00:00:00Z', ...o
});
const stores = [
  { id: 's1', storeDomain: 'alpha.myshopify.com', name: 'Alpha', access: 'owner' },
  { id: 's2', storeDomain: 'beta.myshopify.com', name: null, access: 'viewer' }
];

beforeEach(() => apiFetch.mockReset());

describe('tokenState', () => {
  const now = new Date('2026-12-12T00:00:00Z');
  it('active, revoked, expired', () => {
    expect(tokenState(row(), now)).toBe('active');
    expect(tokenState(row({ revokedAt: '2026-12-02T00:00:00Z' }), now)).toBe('revoked');
    expect(tokenState(row({ expiresAt: '2026-12-11T00:00:00Z' }), now)).toBe('expired');
    expect(tokenState(row({ expiresAt: '2027-01-01T00:00:00Z' }), now)).toBe('active');
  });
});

it('builds the Claude Code connect command', () => {
  expect(connectCommand('mcp_x', 'https://app.example.com')).toBe(
    'claude mcp add --transport http store-metrics https://app.example.com/api/mcp --header "Authorization: Bearer mcp_x"'
  );
});

describe('ApiTokensDialog', () => {
  it('lists tokens with their store limit', async () => {
    apiFetch.mockResolvedValueOnce({ tokens: [row({ storeIds: ['s2'] })], stores });
    render(<ApiTokensDialog open onOpenChange={() => {}} />);
    expect(await screen.findByText('Ads agent')).toBeInTheDocument();
    // The token row names its store (the store checkboxes list it too).
    expect(screen.getByText(/· beta\.myshopify\.com/)).toBeInTheDocument();
    expect(screen.getByText('active')).toBeInTheDocument();
  });

  it('creates a token limited to the ticked store and shows it once', async () => {
    apiFetch
      .mockResolvedValueOnce({ tokens: [], stores })
      .mockResolvedValueOnce({ token: 'mcp_secretvalue', apiToken: row({ id: 't2', name: 'Analyst', storeIds: ['s1'] }) });
    render(<ApiTokensDialog open onOpenChange={() => {}} />);
    await screen.findByText('No tokens yet.');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Analyst' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Alpha' }));
    fireEvent.click(screen.getByRole('button', { name: /create token/i }));

    expect(await screen.findByTestId('new-token')).toHaveTextContent('mcp_secretvalue');
    const [path, init] = apiFetch.mock.calls[1];
    expect(path).toBe('/api/api-tokens');
    expect(JSON.parse(init.body)).toEqual({ name: 'Analyst', storeIds: ['s1'], expiresInDays: null });
    expect(screen.getByText('Analyst')).toBeInTheDocument();
  });

  it('revokes after confirmation', async () => {
    apiFetch
      .mockResolvedValueOnce({ tokens: [row()], stores })
      .mockResolvedValueOnce({ apiToken: row({ revokedAt: '2026-12-12T00:00:00Z' }) });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ApiTokensDialog open onOpenChange={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(screen.getByText('revoked')).toBeInTheDocument());
    expect(apiFetch.mock.calls[1][0]).toBe('/api/api-tokens/t1/revoke');
    expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
  });
});
