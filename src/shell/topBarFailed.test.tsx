// @vitest-environment jsdom
/** The bar outlives a dropdown whose code can't be loaded. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { useAppStore } from '../state/store';

vi.mock('../features/account/AccountMenu', () => ({ AccountControl: () => null }));
vi.mock('./BarDropdown', () => {
  throw new TypeError('Failed to fetch dynamically imported module');
});

const { TopBar } = await import('./TopBar');
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('says so under the bar once a dropdown is opened, and nothing before', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  useAppStore.setState({ step: 'plan', vehicle: CIVIC_2020 });
  render(<TopBar />);
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^Style/ }));
  expect(await screen.findByRole('heading', { name: 'Couldn’t load this' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^Car/ })).toBeInTheDocument();
});
