/**
 * Ad account alerts inside the Telegram dialog: the switch, the level, and
 * the ad accounts watched for this store with what Meta last reported.
 *
 * The accounts are found by the server (campaigns mapped to the store, or
 * launched for it). Meta does not always share the billing threshold; the
 * user can then type the one Ads Manager shows.
 */
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Check, Loader2, Pencil, RefreshCw, X } from 'lucide-react';
import { apiFetch } from '@/utils/apiClient';
import { useToast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';

export interface WatchedAccount {
  adAccountId: string;
  name: string | null;
  currency: string | null;
  accountStatus: number | null;
  statusLabel: string;
  isPrepay: boolean | null;
  balance: string | null;
  threshold: string | null;
  thresholdPercent: number | null;
  thresholdSource: 'meta' | 'manual' | null;
  manualThreshold: string | null;
  amountSpent: string | null;
  spendCap: string | null;
  capPercent: number | null;
  muted: boolean;
  error: string | null;
  checkedAt: string | null;
}

export const MIN_PERCENT = 10;
export const MAX_PERCENT = 99;

function Meter({ label, percent, alertAt, text }: { label: string; percent: number; alertAt: number; text: string }) {
  const tone = percent >= 100 ? 'bg-rose-500' : percent >= alertAt ? 'bg-amber-500' : 'bg-teal-500';
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-slate-500">{label}</span>
        <span className="min-w-0 truncate text-right tabular-nums text-slate-700">
          {text} · <b className={cn(percent >= alertAt && 'text-amber-700', percent >= 100 && 'text-rose-700')}>{Math.floor(percent)}%</b>
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-slate-100" role="progressbar" aria-label={label} aria-valuenow={Math.min(100, Math.floor(percent))} aria-valuemin={0} aria-valuemax={100}>
        <div className={cn('h-full rounded-full', tone)} style={{ width: `${Math.min(100, Math.max(2, percent))}%` }} />
      </div>
    </div>
  );
}

function ThresholdEditor({ account, busy, onSave, onCancel }: {
  account: WatchedAccount;
  busy: boolean;
  onSave: (value: string | null) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(account.manualThreshold ?? '');
  const valid = text.trim() === '' || (/^\d{1,12}(\.\d{1,2})?$/.test(text.trim()) && Number(text) > 0);
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        <Input
          autoFocus
          inputMode="decimal"
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && valid) onSave(text.trim() || null); if (e.key === 'Escape') onCancel(); }}
          placeholder="e.g. 250"
          className="h-8 w-28 text-sm"
          aria-label={`Billing threshold for ${account.name || account.adAccountId}`}
        />
        <span className="text-xs text-slate-500">{account.currency}</span>
        <Button size="icon" variant="outline" className="h-8 w-8" disabled={!valid || busy} onClick={() => onSave(text.trim() || null)} aria-label="Save threshold">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
        </Button>
        <Button size="icon" variant="ghost" className="h-8 w-8" onClick={onCancel} aria-label="Cancel"><X className="h-3.5 w-3.5" /></Button>
      </div>
      <p className="text-[11px] text-slate-500">
        The payment threshold shown in Ads Manager → Billing. Leave empty to use what Meta reports.
      </p>
    </div>
  );
}

function AccountRow({ account, alertAt, busy, onPatch }: {
  account: WatchedAccount;
  alertAt: number;
  busy: boolean;
  onPatch: (patch: { muted?: boolean; manualThreshold?: string | null }) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const active = account.accountStatus === 1;
  const title = account.name || `act_${account.adAccountId}`;
  return (
    <div className={cn('space-y-2 rounded-lg border border-slate-200 p-3', account.muted && 'opacity-60')}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-slate-900">{title}</p>
          <p className="truncate text-xs text-slate-500">
            {[account.name ? `act_${account.adAccountId}` : '', account.currency ?? ''].filter(Boolean).join(' · ')}
            {account.accountStatus !== null && (
              <>{(account.name || account.currency) && ' · '}<span className={cn(!active && 'font-medium text-rose-700')}>{account.statusLabel}</span></>
            )}
          </p>
        </div>
        <label className="flex shrink-0 items-center gap-1.5 text-xs text-slate-500">
          {account.muted ? 'Muted' : 'Alerts on'}
          <Switch
            checked={!account.muted}
            disabled={busy}
            onCheckedChange={on => void onPatch({ muted: !on })}
            aria-label={`Alerts for ${title}`}
          />
        </label>
      </div>

      {account.error ? (
        <p className="text-xs text-rose-700">Could not read this account: {account.error}</p>
      ) : !account.checkedAt ? (
        <p className="text-xs text-slate-500">Not checked yet — press "Check now".</p>
      ) : (
        <>
          {editing ? (
            <ThresholdEditor
              account={account}
              busy={busy}
              onCancel={() => setEditing(false)}
              onSave={value => void onPatch({ manualThreshold: value }).then(() => setEditing(false))}
            />
          ) : account.isPrepay ? (
            <p className="text-xs text-slate-500">Prepaid account — no billing threshold.</p>
          ) : account.thresholdPercent !== null ? (
            <div className="flex items-end gap-1.5">
              <div className="min-w-0 flex-1">
                <Meter
                  label={account.thresholdSource === 'manual' ? 'Billing threshold (typed)' : 'Billing threshold'}
                  percent={account.thresholdPercent}
                  alertAt={alertAt}
                  text={`${account.balance} of ${account.threshold}`}
                />
              </div>
              <Button size="icon" variant="ghost" className="h-6 w-6 shrink-0 text-slate-400" onClick={() => setEditing(true)} aria-label="Change the billing threshold" title="Change the billing threshold">
                <Pencil className="h-3 w-3" />
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-amber-700">
                Meta did not share the billing threshold{account.balance ? ` (unbilled: ${account.balance})` : ''}.
              </span>
              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setEditing(true)}>Enter threshold</Button>
            </div>
          )}

          {account.capPercent !== null && (
            <Meter label="Account spending limit" percent={account.capPercent} alertAt={alertAt} text={`${account.amountSpent} of ${account.spendCap}`} />
          )}
        </>
      )}
    </div>
  );
}

export function AdAccountAlertsSection({ headers, enabled, onEnabled, percent, onPercent, open }: {
  headers: Record<string, string>;
  enabled: boolean;
  onEnabled: (v: boolean) => void;
  percent: string;
  onPercent: (v: string) => void;
  open: boolean;
}) {
  const { toast } = useToast();
  /** null = loading, 'hidden' = this person may not see the Facebook side. */
  const [accounts, setAccounts] = useState<WatchedAccount[] | 'hidden' | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setAccounts(null);
    apiFetch<{ accounts: WatchedAccount[] }>('/api/notifications/ad-accounts', { headers })
      .then(r => setAccounts(r.accounts))
      .catch(() => setAccounts('hidden'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, headers['X-Shopify-Store-Domain']]);

  const check = async () => {
    setBusy('check');
    try {
      const r = await apiFetch<{ accounts: WatchedAccount[] }>('/api/notifications/ad-accounts/check', { method: 'POST', headers });
      setAccounts(r.accounts);
    } catch (e: any) {
      toast({ title: 'Could not check the ad accounts', description: e?.message, variant: 'destructive' });
    } finally { setBusy(null); }
  };

  const patch = async (adAccountId: string, body: { muted?: boolean; manualThreshold?: string | null }) => {
    setBusy(adAccountId);
    try {
      const r = await apiFetch<{ accounts: WatchedAccount[] }>(`/api/notifications/ad-accounts/${adAccountId}`, {
        method: 'PUT', headers, body: JSON.stringify(body)
      });
      setAccounts(r.accounts);
    } catch (e: any) {
      toast({ title: 'Could not save', description: e?.message, variant: 'destructive' });
    } finally { setBusy(null); }
  };

  const alertAt = Math.min(MAX_PERCENT, Math.max(MIN_PERCENT, Number(percent) || 80));

  return (
    <div className="space-y-3 border-t border-slate-200 pt-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <Label htmlFor="tg-ad-alerts" className="text-sm font-medium">Send ad account alerts</Label>
          <p className="text-xs text-slate-500">
            When an ad account nears its billing threshold or spending limit, or stops delivering.
          </p>
        </div>
        <Switch id="tg-ad-alerts" checked={enabled} onCheckedChange={onEnabled} />
      </div>

      <div className="flex items-center gap-2 text-sm text-slate-700">
        <Label htmlFor="tg-ad-percent" className="font-normal">Warn at</Label>
        <Input
          id="tg-ad-percent"
          inputMode="numeric"
          value={percent}
          onChange={e => onPercent(e.target.value.replace(/[^\d]/g, '').slice(0, 2))}
          onBlur={() => onPercent(String(alertAt))}
          className="h-8 w-16 text-center"
        />
        <span>% of the limit</span>
      </div>

      {accounts !== 'hidden' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Ad accounts watched</p>
            <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => void check()} disabled={busy !== null || accounts === null || accounts.length === 0}>
              {busy === 'check' ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <RefreshCw className="mr-1 h-3 w-3" />}
              Check now
            </Button>
          </div>
          {accounts === null ? (
            <p className="py-2 text-xs text-slate-400"><Loader2 className="mr-1.5 inline h-3 w-3 animate-spin" />Loading…</p>
          ) : accounts.length === 0 ? (
            <p className="rounded-md border border-dashed border-slate-200 p-3 text-xs text-slate-500">
              No ad account runs ads for this store yet. Accounts appear here once their campaigns are mapped to the store
              (Facebook page) or ads are launched for it from the Ads Launcher.
            </p>
          ) : (
            accounts.map(a => (
              <AccountRow key={a.adAccountId} account={a} alertAt={alertAt} busy={busy !== null} onPatch={body => patch(a.adAccountId, body)} />
            ))
          )}
        </div>
      )}
    </div>
  );
}
