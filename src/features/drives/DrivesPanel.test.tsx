// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MX5_2020 } from '../../shared/fixtures/vehicles';
import { useAppStore } from '../../state/store';
import { DrivesPanel } from './DrivesPanel';
import { useDrivesStore } from './drivesStore';
import { useDrivesUi } from './drivesUiStore';
import { usePreferencesStore } from './preferencesStore';

const onDone = vi.fn();
const show = (part: 'area' | 'mix') => render(<DrivesPanel part={part} onDone={onDone} />);
const button = (name: string | RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
  window.localStorage.clear();
  vi.clearAllMocks();
  useDrivesStore.getState().reset();
  useDrivesUi.getState().reset();
  usePreferencesStore.getState().setPreset('balanced');
  useAppStore.setState({ vehicle: MX5_2020 });
});
afterEach(cleanup);

it('picks a mix with one tap, and marks changes that are not saved', () => {
  show('mix');
  expect(button(/^Balanced/)).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(button(/^Twisties/));
  expect(usePreferencesStore.getState().presetId).toBe('twisties');
  expect(onDone).toHaveBeenCalledOnce();
  act(() => usePreferencesStore.getState().update({ hills: 'flat' }));
  expect(button(/^Changed mix/)).toHaveAttribute('aria-pressed', 'true');
});

it('opens the road preferences in the panel', () => {
  show('mix');
  fireEvent.click(button('Road preferences'));
  expect(useDrivesUi.getState().prefsOpen).toBe(true);
  expect(onDone).toHaveBeenCalledOnce();
});

it('searches the area it is set to and closes', () => {
  const search = vi.spyOn(useDrivesStore.getState(), 'search').mockResolvedValue(undefined);
  useDrivesStore.setState({ search });
  useDrivesUi.setState({ tab: 'mine' });
  show('area');
  expect(button('Find drives')).toBeDisabled();
  act(() => useDrivesStore.getState().setCenter({ lat: 37.2, lng: -122, label: 'Los Gatos' }));
  fireEvent.click(screen.getByRole('radio', { name: '35 mi' }));
  fireEvent.click(button('Find drives'));
  expect(useDrivesStore.getState().radiusMi).toBe(35);
  expect(search).toHaveBeenCalledOnce();
  expect(useDrivesUi.getState().tab).toBe('nearby');
  expect(onDone).toHaveBeenCalledOnce();
});

it('starts drawing on the map', () => {
  show('area');
  fireEvent.click(button('Draw on the map'));
  expect(useDrivesStore.getState().drawing).toBe(true);
  expect(onDone).toHaveBeenCalledOnce();
});

it('asks for the car first', () => {
  useAppStore.setState({ vehicle: undefined });
  show('area');
  act(() => useDrivesStore.getState().setCenter({ lat: 37.2, lng: -122, label: 'Los Gatos' }));
  expect(screen.getByText('Pick your car first.')).toBeInTheDocument();
  expect(button('Find drives')).toBeDisabled();
});
