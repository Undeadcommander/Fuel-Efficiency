// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { SelectMenu } from './SelectMenu';

const OPTIONS = [
  { value: 'a', label: 'Balanced', note: 'A bit of everything' },
  { value: 'b', label: 'Twisties' },
  { value: 'c', label: 'Mountain climb' },
] as const;
const onChange = vi.fn();
function Host() {
  const [value, setValue] = useState<'a' | 'b' | 'c'>('a');
  return (
    <SelectMenu
      label="Mix"
      options={OPTIONS}
      value={value}
      onChange={(v) => {
        onChange(v);
        setValue(v);
      }}
    />
  );
}
const box = () => screen.getByRole('combobox', { name: 'Mix' });
const key = (k: string) => fireEvent.keyDown(box(), { key: k });
const activeText = () => document.getElementById(box().getAttribute('aria-activedescendant') ?? '')?.textContent;

afterEach(() => {
  cleanup();
  onChange.mockReset();
});

it('opens on click, picks on click and keeps its list hidden while closed', () => {
  render(<Host />);
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.click(box());
  expect(box()).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Balanced');
  fireEvent.click(screen.getByRole('option', { name: 'Twisties' }));
  expect(onChange).toHaveBeenCalledWith('b');
  expect(box()).toHaveTextContent('Twisties');
  expect(screen.queryByRole('listbox')).toBeNull();
});

it('works from the keyboard like a native select', () => {
  render(<Host />);
  key('ArrowDown');
  expect(activeText()).toContain('Balanced');
  key('ArrowDown');
  key('End');
  expect(activeText()).toBe('Mountain climb');
  key('Escape');
  expect(box()).toHaveAttribute('aria-expanded', 'false');
  expect(onChange).not.toHaveBeenCalled();
  key('t');
  expect(activeText()).toBe('Twisties');
  key('Enter');
  expect(onChange).toHaveBeenLastCalledWith('b');
});

it('closes on a press outside', () => {
  render(<Host />);
  fireEvent.click(box());
  fireEvent.pointerDown(document.body);
  expect(box()).toHaveAttribute('aria-expanded', 'false');
  expect(onChange).not.toHaveBeenCalled();
});

it('closes when the card it is in moves', () => {
  render(<Host />);
  fireEvent.click(box());
  fireEvent(window, new Event('sheetmove'));
  expect(box()).toHaveAttribute('aria-expanded', 'false');
});

it('uses up the Escape that closes its list, so that the card around it stays', () => {
  const onEscape = vi.fn();
  render(
    <div onKeyDown={(e) => e.key === 'Escape' && !e.defaultPrevented && onEscape()}>
      <Host />
    </div>,
  );
  fireEvent.click(box());
  key('Escape');
  expect(box()).toHaveAttribute('aria-expanded', 'false');
  expect(onEscape).not.toHaveBeenCalled();
  key('Escape');
  expect(onEscape).toHaveBeenCalledTimes(1);
});
