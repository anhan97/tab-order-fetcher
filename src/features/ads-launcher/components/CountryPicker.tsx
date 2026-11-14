/**
 * The countries of an audience, picked from the full list (name or code) —
 * typing codes by hand is how a wrong country ends up in an ad set.
 */
import { useMemo } from 'react';
import { LIMITS } from '@contract/ads-launcher';
import { COMMON_COUNTRIES, allCountries, countryName } from '../lib/countries';
import { MultiPicker, type MultiPickerGroup } from './MultiPicker';

export function CountryPicker({ value, onChange, disabled, modal, ariaLabel = 'Countries' }: {
  value: string[];
  onChange: (codes: string[]) => void;
  disabled?: boolean;
  modal?: boolean;
  ariaLabel?: string;
}) {
  const groups = useMemo<MultiPickerGroup[]>(() => {
    const all = allCountries().map(c => ({ value: c.code, label: c.name, chip: c.code }));
    const byCode = new Map(all.map(i => [i.value, i]));
    return [
      { heading: 'Most used', shortcut: true, items: COMMON_COUNTRIES.map(c => byCode.get(c)).filter((i): i is (typeof all)[number] => !!i) },
      { heading: 'All countries', items: all }
    ];
  }, []);
  return (
    <MultiPicker
      groups={groups}
      values={value}
      onChange={onChange}
      placeholder="Pick countries"
      searchPlaceholder="Search a country or code…"
      emptyText="No country matches."
      ariaLabel={ariaLabel}
      max={LIMITS.countriesPerAudience}
      unknownLabel={countryName}
      disabled={disabled}
      modal={modal}
    />
  );
}
