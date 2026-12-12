// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import { DRIVE_PRESETS } from '../../engine/drives/preferences';
import { SAMPLE_DRIVE_CENTER, SAMPLE_DRIVE_RESPONSE, SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../shared/fixtures/drives';
import { MX5_2020 } from '../../shared/fixtures/vehicles';
import type { DriveDiscoveryResponse, DriveFit, LatLng, SpiritedDrive } from '../../shared/types';
import { useAppStore } from '../../state/store';
import { setBackgroundPrefetchDelayMs, useDrivesStore } from './drivesStore';
import { useSafetyStore } from './conditions/safetyStore';
import { DRIVE_PREFS_STORAGE_KEY, usePreferencesStore } from './preferencesStore';

vi.mock('../map/RouteMap', () => ({
  RouteMap: (props: { onMapClick?: (p: LatLng) => void }) => (
    <button type="button" onClick={() => props.onMapClick?.(SAMPLE_DRIVE_CENTER)}>
      map-click
    </button>
  ),
}));
vi.mock('../route/geocodeApi', () => ({
  searchAddresses: vi.fn(async () => []),
  reverseGeocode: vi.fn(async (p: LatLng) => ({ ...p, label: 'Somewhere', inUnitedStates: true })),
}));
vi.mock('../../engine/drives/personalize', () => ({
  personalizeDrives: vi.fn((drives: SpiritedDrive[]): DriveFit[] =>
    drives.map((d, i) => ({
      driveId: d.id,
      fitScore: 90 - i * 10,
      rank: i + 1,
      verdict: 'v',
      reasons: [],
      tips: [],
      cautions: [],
      fuel: { liters: 2, mpg: 30, costUsd: 7, co2Kg: 5 },
      timeS: 3600,
    })),
  ),
}));
// Hide the first drive on demand; everything else is the real module.
const hideIds: { ids: string[] } = { ids: [] };
vi.mock('../../engine/drives/preferences', async (orig) => {
  const actual = await orig<typeof import('../../engine/drives/preferences')>();
  return {
    ...actual,
    filterByPreferences: (drives: SpiritedDrive[]) => ({
      shown: drives.filter((d) => !hideIds.ids.includes(d.id)),
      hidden: drives.filter((d) => hideIds.ids.includes(d.id)).map((d) => ({ driveId: d.id, reason: 'too-long' as const })),
    }),
  };
});

const { SpiritedDrives } = await import('./SpiritedDrives');

const IDS = SAMPLE_DRIVE_RESPONSE.drives.map((d) => d.id);
const find = () => screen.getByRole('button', { name: /find spirited drives/i });
const fineTune = () => fireEvent.click(screen.getByRole('button', { name: 'Fine-tune' }));
async function search() {
  render(<SpiritedDrives />);
  fireEvent.click(screen.getByText('map-click'));
  fireEvent.click(find());
  await screen.findAllByRole('article');
}

beforeEach(() => {
  hideIds.ids = [];
  window.localStorage.clear();
  useDrivesStore.getState().reset();
  setBackgroundPrefetchDelayMs(0);
  usePreferencesStore.getState().setPreset('balanced');
  usePreferencesStore.setState({ custom: null });
  useAppStore.setState({ vehicle: MX5_2020, setStep: vi.fn(), planDrive: vi.fn(async () => true) });
  vi.spyOn(api, 'discoverDrives').mockResolvedValue(SAMPLE_DRIVE_RESPONSE);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('PreferencesPanel', () => {
  it('toggles the fine-tune panel with an accessible button', () => {
    render(<SpiritedDrives />);
    const btn = screen.getByRole('button', { name: 'Fine-tune' });
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('radio', { name: 'Flowing sweepers' })).toBeNull();

    fireEvent.click(btn);
    expect(btn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('radio', { name: 'Flowing sweepers' })).toBeInTheDocument();

    fireEvent.click(btn);
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('radio', { name: 'Flowing sweepers' })).toBeNull();
  });

  it('selects presets, shows unsaved changes on an edit, and resets', () => {
    render(<SpiritedDrives />);
    const twisties = screen.getByRole('button', { name: /twisties/i });
    const custom = screen.getByRole('button', { name: 'Custom' });
    fireEvent.click(twisties);
    expect(twisties).toHaveAttribute('aria-pressed', 'true');
    expect(usePreferencesStore.getState().prefs).toEqual(DRIVE_PRESETS.find((p) => p.id === 'twisties')!.prefs);
    expect(screen.queryByText('Unsaved changes')).toBeNull();

    fineTune();
    fireEvent.click(screen.getByRole('radio', { name: 'Flowing sweepers' }));
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(custom).toHaveAttribute('aria-pressed', 'false');
    expect(twisties).toHaveAttribute('aria-pressed', 'false');
    expect(usePreferencesStore.getState().prefs.roadCharacter).toBe('flowing');
    // Editing alone never saves.
    expect(usePreferencesStore.getState().custom).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Reset to preset' }));
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    expect(screen.getByRole('radio', { name: 'Tight & technical' })).toBeChecked();
  });

  it('saves Custom only on Save as Custom and keeps it, safety weights included, across preset switches', () => {
    render(<SpiritedDrives />);
    const custom = screen.getByRole('button', { name: 'Custom' });
    expect(screen.queryByRole('button', { name: 'Save as Custom' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Twisties' }));
    fineTune();
    fireEvent.click(screen.getByRole('radio', { name: 'Flat' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Flowing sweepers' }));
    act(() => useSafetyStore.getState().setImportance('weather', 4));
    const mine = { ...usePreferencesStore.getState().prefs };
    expect(mine).toMatchObject({ hills: 'flat', roadCharacter: 'flowing' });

    fireEvent.click(screen.getByRole('button', { name: 'Save as Custom' }));
    expect(custom).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save as Custom' })).toBeNull();

    // Further edits leave the saved setup alone until saved again.
    fireEvent.click(screen.getByRole('radio', { name: 'Mountain' }));
    expect(custom).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(usePreferencesStore.getState().custom?.prefs).toEqual(mine);

    fireEvent.click(screen.getByRole('button', { name: 'Easy cruiser' }));
    expect(usePreferencesStore.getState().prefs).toEqual(DRIVE_PRESETS.find((p) => p.id === 'easy')!.prefs);
    expect(useSafetyStore.getState().importance.weather).toBe(2);
    expect(custom).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText('Unsaved changes')).toBeNull();

    fireEvent.click(custom);
    expect(usePreferencesStore.getState().prefs).toEqual(mine);
    expect(usePreferencesStore.getState().basePresetId).toBe('twisties');
    expect(useSafetyStore.getState().importance.weather).toBe(4);
    expect(custom).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('radio', { name: 'Flat' })).toBeChecked();

    // Reset to preset leaves the saved setup alone.
    fireEvent.click(screen.getByRole('button', { name: 'Reset to preset' }));
    expect(usePreferencesStore.getState().custom?.prefs).toEqual(mine);
  });

  it('offers to save tweaked safety weights on a preset', () => {
    render(<SpiritedDrives />);
    expect(screen.queryByRole('button', { name: 'Save as Custom' })).toBeNull();
    act(() => useSafetyStore.getState().setImportance('traffic', 0));
    fireEvent.click(screen.getByRole('button', { name: 'Save as Custom' }));
    expect(usePreferencesStore.getState().custom).toMatchObject({ basePresetId: 'balanced', importance: { traffic: 0 } });
    // Both the preset values and the saved setup match: only Custom is shown as selected.
    expect(screen.getByRole('button', { name: 'Custom' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Balanced' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('opens Fine-tune from Custom before a custom setup exists', () => {
    render(<SpiritedDrives />);
    expect(usePreferencesStore.getState().custom).toBeNull();
    const custom = screen.getByRole('button', { name: 'Custom' });
    expect(custom).toHaveAccessibleDescription(/press Save as Custom/);
    fireEvent.click(custom);
    expect(screen.getByRole('button', { name: 'Fine-tune' })).toHaveAttribute('aria-expanded', 'true');
    expect(usePreferencesStore.getState().presetId).toBe('balanced');
  });

  it('saves the Custom setup and restores it after a reload', async () => {
    usePreferencesStore.getState().update({ hills: 'mountain', roadCharacter: 'flowing' });
    usePreferencesStore.getState().saveCustom();
    usePreferencesStore.getState().setPreset('easy');
    vi.resetModules();
    const fresh = await import('./preferencesStore');
    expect(fresh.usePreferencesStore.getState().presetId).toBe('easy');
    fresh.usePreferencesStore.getState().applyCustom();
    expect(fresh.usePreferencesStore.getState().prefs).toMatchObject({ hills: 'mountain', roadCharacter: 'flowing' });
    expect(fresh.usePreferencesStore.getState().presetId).toBe('custom');
  });

  it('keeps minimum at or below maximum', () => {
    render(<SpiritedDrives />);
    fineTune();
    fireEvent.change(screen.getByRole('slider', { name: /at most/i }), { target: { value: '60' } });
    fireEvent.change(screen.getByRole('slider', { name: /at least/i }), { target: { value: '120' } });
    const p = usePreferencesStore.getState().prefs;
    expect(p.minMinutes).toBe(120);
    expect(p.maxMinutes).toBe(120);
  });

  it('persists to localStorage and survives a throwing storage', () => {
    usePreferencesStore.getState().update({ hills: 'mountain' });
    const saved = JSON.parse(window.localStorage.getItem(DRIVE_PREFS_STORAGE_KEY)!);
    expect(saved.prefs.hills).toBe('mountain');
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(() => usePreferencesStore.getState().update({ hills: 'flat' })).not.toThrow();
    expect(usePreferencesStore.getState().prefs.hills).toBe('flat');
    set.mockRestore();
  });

  it('loads saved preferences after a reload', async () => {
    window.localStorage.setItem(DRIVE_PREFS_STORAGE_KEY, JSON.stringify({ presetId: 'custom', prefs: { hills: 'mountain', bogus: 1 } }));
    vi.resetModules();
    const fresh = await import('./preferencesStore');
    expect(fresh.usePreferencesStore.getState().prefs.hills).toBe('mountain');
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.resetModules();
    const broken = await import('./preferencesStore');
    expect(broken.usePreferencesStore.getState().presetId).toBe('balanced');
  });

  it('labels saved prefs by their values and remembers the preset a custom set started from', async () => {
    const twisties = DRIVE_PRESETS.find((p) => p.id === 'twisties')!.prefs;
    // Saved as "twisties" but the values no longer match it: shown as custom, and Reset goes back to Twisties.
    window.localStorage.setItem(
      DRIVE_PREFS_STORAGE_KEY,
      JSON.stringify({ presetId: 'twisties', basePresetId: 'twisties', prefs: { ...twisties, hills: 'flat' } }),
    );
    vi.resetModules();
    const fresh = await import('./preferencesStore');
    expect(fresh.usePreferencesStore.getState().presetId).toBe('custom');
    fresh.usePreferencesStore.getState().resetToPreset();
    expect(fresh.usePreferencesStore.getState().prefs).toEqual(twisties);
    expect(fresh.usePreferencesStore.getState().presetId).toBe('twisties');
  });

  it('gives presets and fine-tune options tooltips that also describe them, and Escape hides them', () => {
    render(<SpiritedDrives />);
    fineTune();
    const twisties = screen.getByRole('button', { name: 'Twisties' });
    expect(twisties).toHaveAccessibleDescription('Tight, technical back roads away from town.');
    expect(screen.getByRole('radio', { name: 'Tight & technical' })).toHaveAccessibleDescription(/hairpins and tight corners/);
    expect(screen.getByRole('radio', { name: 'None' })).toHaveAccessibleDescription('Drives with any highway rank lower.');
    expect(screen.getByRole('checkbox', { name: 'Allow out-and-back drives' })).toHaveAccessibleDescription(/loops only/);
    expect(screen.getByRole('button', { name: 'Reset to preset' })).toHaveAccessibleDescription(/Balanced preset/);
    const tip = twisties.closest('.sd-hint')!;
    fireEvent.keyDown(twisties, { key: 'Escape' });
    expect(tip).toHaveClass('is-dismissed');
    fireEvent.mouseLeave(tip);
    expect(tip).not.toHaveClass('is-dismissed');
  });

  it('every input has an accessible label', () => {
    render(<SpiritedDrives />);
    fineTune();
    const panel = screen.getByRole('region', { name: 'Drive preferences' });
    for (const input of within(panel).getAllByRole('radio').concat(within(panel).getAllByRole('checkbox'), within(panel).getAllByRole('slider'))) {
      expect(input).toHaveAccessibleName();
    }
  });
});

describe('preferences in the search flow', () => {
  it('prefetches the complementary avoidPopulated variant and switches instantly without re-searching', async () => {
    const allRes: DriveDiscoveryResponse = { ...SAMPLE_DRIVE_RESPONSE, drives: [SAMPLE_OPEN_ROAD_DRIVE] };
    const quietRes: DriveDiscoveryResponse = { ...SAMPLE_DRIVE_RESPONSE, drives: [SAMPLE_TWISTY_DRIVE] };
    const discover = vi.mocked(api.discoverDrives).mockImplementation(async (body) => (body.avoidPopulated ? quietRes : allRes));

    await search();
    expect(discover.mock.calls[0][0].avoidPopulated).toBe(false);
    expect(screen.getByText(SAMPLE_OPEN_ROAD_DRIVE.name)).toBeInTheDocument();

    await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    expect(discover.mock.calls[1][0].avoidPopulated).toBe(true);
    expect(discover.mock.calls[1][2]).toEqual({ priority: 'background' });

    fineTune();
    expect(screen.queryByText(/Applies on next search/)).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /moderately populated/i }));
    expect(screen.queryByText(/Search again to apply/)).toBeNull();
    expect(screen.getByText(SAMPLE_TWISTY_DRIVE.name)).toBeInTheDocument();
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('shows X of Y with Show all, and an empty state when everything is hidden', async () => {
    hideIds.ids = [IDS[0]];
    await search();
    expect(screen.getByText('Showing 2 of 3 drives')).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getAllByRole('article')).toHaveLength(3);
  });

  it('explains an empty filtered view and offers to relax it', async () => {
    hideIds.ids = IDS;
    render(<SpiritedDrives />);
    fireEvent.click(screen.getByText('map-click'));
    fireEvent.click(find());
    await screen.findByText('No drives match your preferences');
    expect(screen.getByText(/3 longer than your maximum/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Reset to preset' }).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getAllByRole('article')).toHaveLength(3);
  });
});
