/**
 * Ads Manager's "Customer lifecycle strategy" for the ad sets (Meta:
 * ad_set_goal). All audiences, or "Acquire new customers": the ad sets stay
 * away from people who already bought — purchasers of a time window, and /
 * or the customer lists of the ad account. Sales campaigns only.
 */
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  LIMITS,
  PURCHASE_WINDOWS,
  type Lifecycle,
  type LauncherAudience,
  type LifecycleStrategy,
  type NamedRef,
  type Objective,
  type PurchaseWindow
} from '@contract/ads-launcher';
import { compactNumber } from '../lib/format';
import { MultiPicker } from './MultiPicker';
import { Field } from './setup-fields';

export const DEFAULT_PURCHASE_WINDOW: PurchaseWindow = 180;

const windowLabel = (days: number) => (days === 730 ? '2 years' : `${days} days`);

function AudienceRefPicker({ refs, onChange, audiences, ariaLabel, placeholder, disabled }: {
  refs: NamedRef[];
  onChange: (refs: NamedRef[]) => void;
  /** null = no ad account picked yet. */
  audiences: LauncherAudience[] | null;
  ariaLabel: string;
  placeholder: string;
  disabled?: boolean;
}) {
  const items = (audiences ?? []).map(a => ({
    value: a.externalId,
    label: a.name,
    trailing: (
      <span className="shrink-0 text-[10px] text-slate-400">
        {[a.subtype?.toLowerCase(), a.approximateCount ? compactNumber(a.approximateCount) : ''].filter(Boolean).join(' · ')}
      </span>
    )
  }));
  const nameOf = (id: string) => audiences?.find(a => a.externalId === id)?.name ?? refs.find(r => r.id === id)?.name ?? id;
  return (
    <MultiPicker
      groups={[{ items }]}
      values={refs.map(r => r.id)}
      onChange={ids => onChange(ids.map(id => ({ id, name: nameOf(id).slice(0, 300) })))}
      placeholder={placeholder}
      searchPlaceholder="Search an audience…"
      emptyText={audiences === null ? 'Pick an ad account in Setup to see its audiences.' : 'This ad account has no custom audiences.'}
      ariaLabel={ariaLabel}
      max={LIMITS.customAudiencesPerAudience}
      maxChips={3}
      unknownLabel={nameOf}
      disabled={disabled}
    />
  );
}

export function LifecycleFields({ lifecycle, onChange, objective, audiences, disabled }: {
  lifecycle: Lifecycle | undefined;
  onChange: (lifecycle: Lifecycle) => void;
  objective: Objective;
  audiences: LauncherAudience[] | null;
  disabled?: boolean;
}) {
  const sales = objective === 'OUTCOME_SALES';
  const strategy: LifecycleStrategy = lifecycle?.strategy ?? 'all';
  const current: Lifecycle = lifecycle ?? { strategy: 'all' };
  const set = (patch: Partial<Lifecycle>) => onChange({ ...current, ...patch });

  const onStrategy = (next: LifecycleStrategy) => {
    // Turning it on with nothing defined: start from Meta's usual window.
    const needsDefault = next === 'new_customers' && !current.purchaseWindowDays && !current.existingCustomers?.length;
    set({ strategy: next, ...(needsDefault ? { purchaseWindowDays: DEFAULT_PURCHASE_WINDOW } : {}) });
  };

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/60 p-2.5">
      <Field
        label="Customer lifecycle strategy"
        hint={
          !sales
            ? 'Sales campaigns only: it is not sent for this objective.'
            : strategy === 'new_customers'
              ? 'Ad sets leave out people who already bought. Meta knows them from the pixel, the Conversions API and your customer lists.'
              : 'Ad sets reach new and existing customers.'
        }
      >
        <Select value={strategy} onValueChange={v => onStrategy(v as LifecycleStrategy)} disabled={disabled || !sales}>
          <SelectTrigger className="h-9 w-full text-sm" aria-label="Customer lifecycle strategy"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All audiences</SelectItem>
            <SelectItem value="new_customers">Acquire new customers</SelectItem>
          </SelectContent>
        </Select>
      </Field>

      {sales && strategy === 'new_customers' && (
        <>
          <Field label="Existing customers: purchased in the last">
            <Select
              value={String(current.purchaseWindowDays ?? 0)}
              onValueChange={v => {
                const days = Number(v);
                const next: Lifecycle = { ...current };
                if (days) next.purchaseWindowDays = days as PurchaseWindow;
                else delete next.purchaseWindowDays;
                onChange(next);
              }}
              disabled={disabled}
            >
              <SelectTrigger className="h-9 w-full text-sm" aria-label="Purchase window"><SelectValue /></SelectTrigger>
              <SelectContent>
                {PURCHASE_WINDOWS.map(d => <SelectItem key={d} value={String(d)}>{windowLabel(d)}</SelectItem>)}
                <SelectItem value="0">Off — only the customer lists below</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Customer lists" hint="Custom audiences of people who bought. Optional with a purchase window.">
            <AudienceRefPicker
              refs={current.existingCustomers ?? []}
              onChange={existingCustomers => set({ existingCustomers })}
              audiences={audiences}
              ariaLabel="Customer lists"
              placeholder="No list"
              disabled={disabled}
            />
          </Field>
          <Field label="Also leave out engaged audiences" hint="Optional: people who engaged but have not bought (visitors, add-to-cart…).">
            <AudienceRefPicker
              refs={current.engagedAudiences ?? []}
              onChange={engagedAudiences => set({ engagedAudiences })}
              audiences={audiences}
              ariaLabel="Engaged audiences"
              placeholder="None"
              disabled={disabled}
            />
          </Field>
        </>
      )}
    </div>
  );
}
