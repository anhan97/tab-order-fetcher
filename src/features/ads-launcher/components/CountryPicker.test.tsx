import { useState } from 'react';
import { beforeAll, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CountryPicker } from './CountryPicker';
import { matchScore } from './MultiPicker';

function Harness({ initial }: { initial: string[] }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <CountryPicker value={value} onChange={setValue} />
      <output data-testid="value">{value.join(',')}</output>
    </>
  );
}

const picked = () => screen.getByTestId('value').textContent;

// The list (cmdk) scrolls its active row into view and watches its size; jsdom has neither.
beforeAll(() => {
  Element.prototype.scrollIntoView ??= () => {};
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

describe('matchScore', () => {
  it('an exact code beats a name that merely contains the letters', () => {
    expect(matchScore('', 'gb', ['United Kingdom', 'GB'])).toBe(1);
    expect(matchScore('', 'gb', ['Bangladesh', 'BD'])).toBe(0);
    expect(matchScore('', 'us', ['Australia', 'AU'])).toBeGreaterThan(0);
    expect(matchScore('', 'us', ['United States', 'US'])).toBeGreaterThan(matchScore('', 'us', ['Australia', 'AU']));
    expect(matchScore('', 'unit', ['United States', 'US'])).toBeGreaterThan(matchScore('', 'unit', ['Reunion', 'RE']));
    expect(matchScore('', '  ', ['Anything'])).toBe(1);
  });
});

describe('CountryPicker', () => {
  const search = (text: string) =>
    fireEvent.change(screen.getByPlaceholderText('Search a country or code…'), { target: { value: text } });

  it('lists the countries by name; ticking adds, ticking again removes', async () => {
    render(<Harness initial={['US']} />);
    const trigger = screen.getByRole('combobox', { name: 'Countries' });
    expect(within(trigger).getByText('US')).toBeInTheDocument();

    fireEvent.click(trigger);
    search('viet');
    fireEvent.click(await screen.findByRole('option', { name: /Vietnam/ }));
    expect(picked()).toBe('US,VN');

    search('GB');
    // The search shows each country once, and only the ones that match.
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(1);
    fireEvent.click(options[0]);
    expect(picked()).toBe('US,VN,GB');

    fireEvent.click(screen.getByRole('button', { name: 'Remove United States' }));
    expect(picked()).toBe('VN,GB');
  });

  it('shows a code the list does not have, so it can be removed', () => {
    render(<Harness initial={['CU', 'US']} />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Countries' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Cuba' }));
    expect(picked()).toBe('US');
  });
});
