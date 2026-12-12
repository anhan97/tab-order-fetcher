/**
 * API tokens for agents (user menu → "API tokens (MCP)").
 *
 * A token lets an AI agent read this user's store metrics through the MCP
 * endpoint (/api/mcp): P&L, KPIs, products, orders, mapped Facebook
 * campaigns, costs. Read-only, never more than the user can see, optionally
 * limited to some stores. The token itself is shown once, right after
 * creation; only a hash is kept on the server.
 */
import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Check, Copy, KeyRound, Loader2 } from 'lucide-react';
import { apiFetch } from '@/utils/apiClient';
import { useToast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';

export interface ApiTokenRow {
  id: string;
  name: string;
  prefix: string;
  storeIds: string[];
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

interface StoreOption {
  id: string;
  storeDomain: string;
  name: string | null;
  access: string;
}

const EXPIRY_OPTIONS = [
  { value: 'never', label: 'Never expires' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' }
];

export function tokenState(t: ApiTokenRow, now = new Date()): 'active' | 'revoked' | 'expired' {
  if (t.revokedAt) return 'revoked';
  if (t.expiresAt && new Date(t.expiresAt).getTime() <= now.getTime()) return 'expired';
  return 'active';
}

const fmtDate = (s: string | null) => (s ? new Date(s).toLocaleDateString() : '—');

export function mcpUrl(origin = window.location.origin): string {
  return `${origin}/api/mcp`;
}

export function connectCommand(token: string, origin?: string): string {
  return `claude mcp add --transport http store-metrics ${mcpUrl(origin)} --header "Authorization: Bearer ${token}"`;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? <Check className="h-3.5 w-3.5 mr-1" /> : <Copy className="h-3.5 w-3.5 mr-1" />}
      {done ? 'Copied' : label}
    </Button>
  );
}

export function ApiTokensDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { toast } = useToast();
  const [tokens, setTokens] = useState<ApiTokenRow[]>([]);
  const [stores, setStores] = useState<StoreOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [expiry, setExpiry] = useState('never');
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const r = await apiFetch<{ tokens: ApiTokenRow[]; stores: StoreOption[] }>('/api/api-tokens');
      setTokens(r.tokens);
      setStores(r.stores);
    } catch (e: any) {
      toast({ title: 'Could not load API tokens', description: e?.message, variant: 'destructive' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      setCreated(null);
      void load();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const create = async () => {
    setCreating(true);
    try {
      const r = await apiFetch<{ token: string; apiToken: ApiTokenRow }>('/api/api-tokens', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          storeIds: selected,
          expiresInDays: expiry === 'never' ? null : Number(expiry)
        })
      });
      setCreated(r.token);
      setTokens(prev => [r.apiToken, ...prev]);
      setName('');
      setSelected([]);
      setExpiry('never');
    } catch (e: any) {
      toast({ title: 'Could not create the token', description: e?.message, variant: 'destructive' });
    } finally {
      setCreating(false);
    }
  };

  const revoke = async (t: ApiTokenRow) => {
    if (!window.confirm(`Revoke "${t.name}"? Agents using it lose access immediately.`)) return;
    try {
      const r = await apiFetch<{ apiToken: ApiTokenRow }>(`/api/api-tokens/${t.id}/revoke`, { method: 'POST', body: '{}' });
      setTokens(prev => prev.map(x => (x.id === t.id ? r.apiToken : x)));
    } catch (e: any) {
      toast({ title: 'Could not revoke the token', description: e?.message, variant: 'destructive' });
    }
  };

  const storeLabel = (id: string) => {
    const s = stores.find(x => x.id === id);
    return s ? s.name || s.storeDomain : 'store no longer accessible';
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5" /> API tokens for agents (MCP)
          </DialogTitle>
          <DialogDescription>
            Lets an AI agent read store metrics — P&amp;L, KPIs, products, orders, Facebook campaigns, costs — through
            the MCP endpoint. Read-only, and never more than you can see yourself.
          </DialogDescription>
        </DialogHeader>

        {created && (
          <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 space-y-2" data-testid="new-token">
            <p className="text-sm font-medium text-emerald-900">Copy this token now — it will not be shown again.</p>
            <code className="block break-all rounded bg-white px-2 py-1.5 text-xs border">{created}</code>
            <div className="flex flex-wrap gap-2">
              <CopyButton text={created} label="Copy token" />
              <CopyButton text={connectCommand(created)} label="Copy Claude Code command" />
            </div>
            <p className="text-xs text-emerald-900">
              MCP URL <code>{mcpUrl()}</code>, header <code>Authorization: Bearer &lt;token&gt;</code>.
            </p>
          </div>
        )}

        <div className="rounded-lg border p-3 space-y-3">
          <p className="text-sm font-medium">New token</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="token-name">Name</Label>
              <Input id="token-name" placeholder="e.g. Ads analyst agent" value={name} maxLength={60} onChange={e => setName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>Expires</Label>
              <Select value={expiry} onValueChange={setExpiry}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {EXPIRY_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          {stores.length > 1 && (
            <div className="space-y-1">
              <Label>Stores <span className="font-normal text-slate-500">(none ticked = every store you can open)</span></Label>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                {stores.map(s => (
                  <label key={s.id} className="flex items-center gap-1.5 text-sm cursor-pointer">
                    <Checkbox
                      checked={selected.includes(s.id)}
                      onCheckedChange={v => setSelected(prev => (v ? [...prev, s.id] : prev.filter(x => x !== s.id)))}
                    />
                    {s.name || s.storeDomain}
                  </label>
                ))}
              </div>
            </div>
          )}
          <Button onClick={create} disabled={creating || !name.trim()}>
            {creating && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            Create token
          </Button>
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium">Your tokens</p>
          {loading ? (
            <p className="text-sm text-slate-500 flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>
          ) : tokens.length === 0 ? (
            <p className="text-sm text-slate-500">No tokens yet.</p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {tokens.map(t => {
                const state = tokenState(t);
                return (
                  <li key={t.id} className="flex items-start justify-between gap-3 p-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-sm truncate">{t.name}</span>
                        <span className={cn(
                          'text-[10px] uppercase tracking-wider font-semibold px-1.5 py-0.5 rounded',
                          state === 'active' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'
                        )}>{state}</span>
                      </div>
                      <p className="text-xs text-slate-500">
                        <code>{t.prefix}…</code> · {t.storeIds.length ? t.storeIds.map(storeLabel).join(', ') : 'all stores'}
                      </p>
                      <p className="text-xs text-slate-500">
                        Created {fmtDate(t.createdAt)} · last used {fmtDate(t.lastUsedAt)} · expires {t.expiresAt ? fmtDate(t.expiresAt) : 'never'}
                      </p>
                    </div>
                    {state === 'active' && (
                      <Button variant="outline" size="sm" className="text-rose-600 shrink-0" onClick={() => revoke(t)}>Revoke</Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
