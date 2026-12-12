/**
 * C:S:A inputs + "Repeat to fill" (§5.1). `n` may sit at one level only:
 * picking it at one level turns another `n` back into 1. "Split by angle"
 * makes the ad sets from the creatives' angles instead of the counts.
 */
import { Layers, Repeat } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import type { Count, Structure } from '@contract/ads-launcher';
import { CountInput } from './form-inputs';
import { groupByAngle } from '../lib/structure';
import type { PoolItem } from '../lib/pool';

type Level = 'campaigns' | 'adsetsPerCampaign' | 'adsPerAdset';
const LEVELS: Array<{ key: Level; label: string }> = [
  { key: 'campaigns', label: 'Campaigns' },
  { key: 'adsetsPerCampaign', label: 'Ad sets / campaign' },
  { key: 'adsPerAdset', label: 'Ads / ad set' }
];

/** One ad set per angle, on or off. Shared by the wizard and Quick launch. */
export function SplitByAngleSwitch({ structure, onChange, pool, disabled, id = 'al-split-angle' }: {
  structure: Structure;
  onChange: (s: Structure) => void;
  /** The current pool, to say what the switch would do. */
  pool?: PoolItem[];
  disabled?: boolean;
  id?: string;
}) {
  const on = structure.splitByAngle === true;
  const angles = pool?.length ? groupByAngle(pool) : [];
  return (
    <div className="flex items-start gap-2.5">
      <Switch
        id={id}
        checked={on}
        onCheckedChange={v => onChange({ ...structure, splitByAngle: v })}
        disabled={disabled}
        className="mt-0.5 data-[state=checked]:bg-teal-600"
      />
      <div className="min-w-0">
        <Label htmlFor={id} className="flex items-center gap-1 text-xs font-medium text-slate-700">
          <Layers className="h-3.5 w-3.5 text-slate-400" /> Split ad sets by angle
        </Label>
        <p className="text-[11px] text-slate-500">
          {on
            ? 'One ad set per angle, with all its creatives. Ad sets per campaign and ads per ad set no longer apply.'
            : 'On: one ad set per creative angle, with all its creatives.'}
          {angles.length > 0 && (
            <span className="font-medium text-slate-700">
              {' '}{angles.length} angle{angles.length === 1 ? '' : 's'}: {angles.slice(0, 4).map(a => a.label || 'no angle').join(', ')}{angles.length > 4 ? ` +${angles.length - 4}` : ''}.
            </span>
          )}
        </p>
      </div>
    </div>
  );
}

export function StructureFields({ structure, onChange, disabled }: { structure: Structure; onChange: (s: Structure) => void; disabled?: boolean }) {
  const set = (key: Level, v: Count) => {
    const next: Structure = { ...structure, [key]: v };
    if (v === 'n') for (const l of LEVELS) if (l.key !== key && next[l.key] === 'n') next[l.key] = 1;
    onChange(next);
  };
  const repeatOn = structure.repeatToFill !== false;
  const split = structure.splitByAngle === true;
  const repeatMatters = structure.adsPerAdset !== 'n' && !split;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-x-2 gap-y-3">
        {LEVELS.map((l, i) => (
          <div key={l.key} className="flex items-end gap-2">
            <div className="space-y-1">
              <Label className="block text-[11px] font-medium text-slate-600">{l.label}</Label>
              <CountInput value={structure[l.key]} onChange={v => set(l.key, v)} disabled={disabled || (split && l.key !== 'campaigns')} label={l.label} />
            </div>
            {i < LEVELS.length - 1 && <span className="pb-2 font-mono text-lg text-slate-300">:</span>}
          </div>
        ))}
      </div>
      <div className="flex items-start gap-2.5">
        <Switch
          id="al-repeat"
          checked={repeatOn}
          onCheckedChange={v => onChange({ ...structure, repeatToFill: v })}
          disabled={disabled || !repeatMatters}
          className="mt-0.5 data-[state=checked]:bg-teal-600"
        />
        <div>
          <Label htmlFor="al-repeat" className="flex items-center gap-1 text-xs font-medium text-slate-700">
            <Repeat className="h-3.5 w-3.5 text-slate-400" /> Repeat to fill
          </Label>
          <p className="text-[11px] text-slate-500">
            {repeatMatters
              ? `Every ad set gets exactly ${structure.adsPerAdset} ad${structure.adsPerAdset === 1 ? '' : 's'}: a short ad set repeats its items in order. Off: an item never appears twice in an ad set.`
              : split ? 'No effect while splitting by angle.' : 'No effect while ads per ad set is "n".'}
          </p>
        </div>
      </div>
    </div>
  );
}
