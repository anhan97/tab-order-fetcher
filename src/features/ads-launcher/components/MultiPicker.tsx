/**
 * Searchable multi-select: pick from a list instead of typing ids or codes.
 * The trigger shows what is picked as chips; the list stays open while
 * ticking, with the picks on top where one click removes them.
 *
 * A picked value that is not in the list (a code no longer offered, an
 * audience of another ad account) still shows, so it can be seen and removed.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { Check, ChevronsUpDown, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

export interface MultiPickerItem {
  value: string;
  label: string;
  /** Short form for the chip (a country code); defaults to the label. */
  chip?: string;
  /** Right of the label: size, type… */
  trailing?: ReactNode;
  /** Extra text the search matches. */
  keywords?: string[];
}

export interface MultiPickerGroup {
  heading?: string;
  items: MultiPickerItem[];
  /** A shortcut to items that are also further down: hidden while searching. */
  shortcut?: boolean;
}

/**
 * Plain matching instead of cmdk's fuzzy one: "GB" must find the United
 * Kingdom, not every name with a g and a b in it. An exact code first, then
 * names that start with the text, then names that contain it.
 */
export function matchScore(_value: string, search: string, keywords?: string[]): number {
  const q = search.trim().toLowerCase();
  if (!q) return 1;
  let best = 0;
  for (const keyword of keywords ?? []) {
    const k = keyword.toLowerCase();
    if (k === q) return 1;
    if (k.startsWith(q)) best = Math.max(best, 0.8);
    else if (k.includes(q)) best = Math.max(best, 0.5);
  }
  return best;
}

export function MultiPicker({
  groups,
  values,
  onChange,
  placeholder,
  searchPlaceholder = 'Search…',
  emptyText = 'Nothing found.',
  ariaLabel,
  max,
  disabled,
  modal,
  maxChips = 6,
  unknownLabel = v => v,
  className
}: {
  groups: MultiPickerGroup[];
  values: string[];
  onChange: (values: string[]) => void;
  placeholder: string;
  searchPlaceholder?: string;
  emptyText?: string;
  ariaLabel: string;
  /** Most that can be picked. */
  max?: number;
  disabled?: boolean;
  /** Inside a Dialog: modal popover so the list scrolls with the wheel. */
  modal?: boolean;
  /** Chips shown on the trigger before "+n". */
  maxChips?: number;
  /** Name for a picked value the list does not have. */
  unknownLabel?: (value: string) => string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const searching = search.trim() !== '';
  const byValue = useMemo(() => {
    const map = new Map<string, MultiPickerItem>();
    for (const g of groups) for (const i of g.items) if (!map.has(i.value)) map.set(i.value, i);
    return map;
  }, [groups]);
  const picked = new Set(values);
  const full = max !== undefined && values.length >= max;

  const itemOf = (value: string): MultiPickerItem => byValue.get(value) ?? { value, label: unknownLabel(value) };
  const toggle = (value: string) => {
    if (picked.has(value)) onChange(values.filter(v => v !== value));
    else if (!full) onChange([...values, value]);
  };

  return (
    <Popover open={open} onOpenChange={o => { setOpen(o); if (!o) setSearch(''); }} modal={modal}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={open}
          disabled={disabled}
          className={cn('h-auto min-h-9 w-full min-w-0 justify-between gap-2 px-2 py-1 text-sm font-normal', className)}
        >
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            {values.length === 0 ? (
              <span className="truncate px-1 text-slate-500">{placeholder}</span>
            ) : (
              <>
                {values.slice(0, maxChips).map(v => {
                  const item = itemOf(v);
                  return (
                    <span key={v} title={item.label} className="max-w-[9rem] truncate rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-700">
                      {item.chip ?? item.label}
                    </span>
                  );
                })}
                {values.length > maxChips && <span className="text-xs text-slate-500">+{values.length - maxChips}</span>}
              </>
            )}
          </span>
          <ChevronsUpDown className="h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[var(--radix-popover-trigger-width)] min-w-[min(320px,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] p-0">
        {values.length > 0 && (
          <div className="flex max-h-24 flex-wrap items-center gap-1 overflow-y-auto border-b border-slate-200 p-2">
            {values.map(v => {
              const item = itemOf(v);
              return (
                <button
                  key={v}
                  type="button"
                  onClick={() => toggle(v)}
                  title={`Remove ${item.label}`}
                  aria-label={`Remove ${item.label}`}
                  className="flex max-w-full items-center gap-1 rounded bg-teal-50 px-1.5 py-0.5 text-xs font-medium text-teal-800 hover:bg-rose-50 hover:text-rose-700"
                >
                  <span className="truncate">{item.chip ? `${item.chip} · ${item.label}` : item.label}</span>
                  <X className="h-3 w-3 shrink-0" />
                </button>
              );
            })}
            <button type="button" className="ml-auto px-1 text-[11px] text-slate-500 hover:text-rose-700 hover:underline" onClick={() => onChange([])}>
              Clear
            </button>
          </div>
        )}
        <Command filter={matchScore}>
          <CommandInput placeholder={searchPlaceholder} value={search} onValueChange={setSearch} />
          <CommandList className="max-h-[min(18rem,45vh)]">
            <CommandEmpty>{emptyText}</CommandEmpty>
            {groups.map((g, gi) => searching && g.shortcut ? null : (
              <CommandGroup key={g.heading ?? gi} heading={g.heading}>
                {g.items.map(i => {
                  const on = picked.has(i.value);
                  return (
                    <CommandItem
                      // The same item may sit in two groups ("Most used" and "All").
                      key={`${gi}:${i.value}`}
                      value={`${gi}:${i.value}`}
                      keywords={[i.label, i.value, ...(i.chip ? [i.chip] : []), ...(i.keywords ?? [])]}
                      onSelect={() => toggle(i.value)}
                      disabled={!on && full}
                      aria-selected={on}
                      className="gap-2"
                    >
                      <span className={cn('flex h-4 w-4 shrink-0 items-center justify-center rounded border', on ? 'border-teal-600 bg-teal-600 text-white' : 'border-slate-300')}>
                        {on && <Check className="h-3 w-3" />}
                      </span>
                      <span className="min-w-0 flex-1 truncate" title={i.label}>{i.label}</span>
                      {i.chip && <span className="shrink-0 font-mono text-[11px] text-slate-400">{i.chip}</span>}
                      {i.trailing}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
        {max !== undefined && (
          <p className={cn('border-t border-slate-200 px-3 py-1.5 text-[11px]', full ? 'text-amber-700' : 'text-slate-500')}>
            {values.length} of {max} picked{full ? ' — remove one to pick another' : ''}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
