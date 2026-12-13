/**
 * Auto-mapping by ad landing URL (top of the Mapping tab).
 *
 * The backend maps every campaign whose ads link to one of the store's
 * domains — automatically every 30 minutes, or now with the button. Manual
 * mappings always win, and a campaign removed by hand stays removed. This
 * card shows the last run, conflicts to resolve by hand, and the domains each
 * store is matched on (with extra domains the user can add).
 */
import { useEffect, useState } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Loader2, Link2, Wand2, ChevronDown, ChevronUp } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';

export interface AutoMapStore {
  id: string;
  storeDomain: string;
  name: string | null;
  domains: string[];
  extraDomains: string[];
  domainsCheckedAt: string | null;
}

interface AutoMapChange {
  campaignId: string;
  campaignName: string | null;
  storeDomain: string;
  via: 'auto_url' | 'auto_utm';
  matchedOn: string;
  previousStoreDomain?: string;
}

export interface AutoMapSummary {
  ranAt: string;
  campaignsSeen: number;
  accounts: number;
  mapped: AutoMapChange[];
  moved: AutoMapChange[];
  conflicts: Array<{ campaignId: string; campaignName: string | null; storeDomains: string[]; urls: string[] }>;
  alreadyMapped: number;
  keptManual: number;
  skippedByUser: number;
  unmatched: number;
  errors: string[];
}

/** Hostnames a store is matched on, deduplicated, for display. */
export function storeHostsLabel(s: AutoMapStore): string[] {
  return [...new Set([s.storeDomain, ...s.domains, ...s.extraDomains].map(h => h.toLowerCase()))];
}

export function summaryLine(r: AutoMapSummary): string {
  const parts = [`${r.mapped.length} newly mapped`];
  if (r.moved.length) parts.push(`${r.moved.length} moved`);
  if (r.conflicts.length) parts.push(`${r.conflicts.length} need a decision`);
  parts.push(`${r.alreadyMapped + r.keptManual} already mapped`);
  return `${parts.join(' · ')} — ${r.campaignsSeen} campaigns in ${r.accounts} ad accounts`;
}

export function CampaignAutoMapCard({ authHeaders, onMapped }: { authHeaders: Record<string, string>; onMapped: () => void }) {
  const { toast } = useToast();
  const [stores, setStores] = useState<AutoMapStore[]>([]);
  const [last, setLast] = useState<AutoMapSummary | null>(null);
  const [running, setRunning] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!authHeaders.Authorization && !authHeaders['X-Shopify-Store-Domain']) return;
    fetch('/api/facebook/campaign-mapping/auto', { headers: authHeaders })
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (d) { setStores(d.stores || []); setLast(d.last || null); } })
      .catch(() => {});
  }, [authHeaders]);

  const runNow = async () => {
    setRunning(true);
    try {
      const res = await fetch('/api/facebook/campaign-mapping/auto', { method: 'POST', headers: authHeaders });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
      setStores(d.stores || []);
      setLast(d.last || null);
      setOpen(true);
      if (d.last && (d.last.mapped.length || d.last.moved.length)) onMapped();
      toast({ title: 'Auto-mapping done', description: d.last ? summaryLine(d.last) : undefined });
    } catch (e: any) {
      toast({ title: 'Auto-mapping failed', description: e.message, variant: 'destructive' });
    } finally {
      setRunning(false);
    }
  };

  const saveDomains = async (s: AutoMapStore) => {
    const extraDomains = (editing[s.id] ?? '').split(/[\s,]+/).filter(Boolean);
    try {
      const res = await fetch('/api/facebook/campaign-mapping/store-domains', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ storeId: s.id, extraDomains })
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
      setStores(prev => prev.map(x => (x.id === s.id ? d.store : x)));
      setEditing(prev => { const n = { ...prev }; delete n[s.id]; return n; });
    } catch (e: any) {
      toast({ title: 'Could not save domains', description: e.message, variant: 'destructive' });
    }
  };

  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 font-medium">
              <Wand2 className="h-4 w-4 text-violet-600" /> Auto-map by ad URL
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Campaigns whose ads link to a store's domain are mapped to that store automatically every 30 minutes.
              Mappings you set by hand are never changed, and a campaign you remove stays removed.
            </p>
            {last && (
              <p className="text-xs text-slate-600 mt-1" data-testid="automap-summary">
                Last run {new Date(last.ranAt).toLocaleString()}: {summaryLine(last)}
              </p>
            )}
          </div>
          <div className="flex gap-2 shrink-0">
            <Button variant="outline" size="sm" onClick={() => setOpen(o => !o)}>
              {open ? <ChevronUp className="h-4 w-4 mr-1" /> : <ChevronDown className="h-4 w-4 mr-1" />} Details
            </Button>
            <Button size="sm" onClick={runNow} disabled={running}>
              {running ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Wand2 className="h-4 w-4 mr-1" />}
              Map now
            </Button>
          </div>
        </div>

        {open && (
          <div className="space-y-3 border-t pt-3">
            {last && last.conflicts.length > 0 && (
              <div className="rounded border border-amber-200 bg-amber-50 p-2 text-xs space-y-1">
                <div className="font-medium text-amber-800">Ads of these campaigns link to several stores — map them by hand:</div>
                {last.conflicts.map(c => (
                  <div key={c.campaignId} className="text-amber-900">
                    {c.campaignName || c.campaignId} → {c.storeDomains.join(', ')}
                  </div>
                ))}
              </div>
            )}
            {last && (last.mapped.length > 0 || last.moved.length > 0) && (
              <div className="text-xs space-y-1">
                <div className="font-medium text-slate-700">Mapped in the last run</div>
                {[...last.mapped, ...last.moved].map(c => (
                  <div key={c.campaignId} className="flex flex-wrap items-center gap-1 text-slate-600">
                    <span className="font-medium text-slate-800">{c.campaignName || c.campaignId}</span>
                    <span>→ {c.storeDomain}</span>
                    {c.previousStoreDomain && <span className="text-slate-400">(was {c.previousStoreDomain})</span>}
                    <Badge variant="secondary" className="bg-violet-50 text-violet-700 border-violet-200" title={c.matchedOn}>
                      {c.via === 'auto_utm' ? 'UTM' : 'URL'}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
            {last && last.errors.length > 0 && (
              <div className="text-xs text-red-600">Some ad accounts could not be read: {last.errors.slice(0, 3).join('; ')}</div>
            )}
            <div className="space-y-2">
              <div className="text-xs font-medium text-slate-700 flex items-center gap-1"><Link2 className="h-3.5 w-3.5" /> Domains each store is matched on</div>
              {stores.map(s => (
                <div key={s.id} className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-medium text-slate-800 min-w-[140px]">{s.name || s.storeDomain}</span>
                  {storeHostsLabel(s).map(h => (
                    <Badge key={h} variant="secondary" className="font-mono">{h}</Badge>
                  ))}
                  {editing[s.id] !== undefined ? (
                    <>
                      <Input
                        className="h-7 w-64 text-xs"
                        placeholder="old-domain.com, other.com"
                        value={editing[s.id]}
                        onChange={e => setEditing(prev => ({ ...prev, [s.id]: e.target.value }))}
                      />
                      <Button size="sm" variant="outline" className="h-7" onClick={() => saveDomains(s)}>Save</Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs"
                      onClick={() => setEditing(prev => ({ ...prev, [s.id]: s.extraDomains.join(', ') }))}
                    >
                      Extra domains
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
