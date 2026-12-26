// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import { personalizeDrives } from '../../engine/drives/personalize';
import { DRIVE_PRESETS } from '../../engine/drives/preferences';
import { SAMPLE_DRIVE_CENTER, SAMPLE_DRIVE_RESPONSE, SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../shared/fixtures/drives';
import { F150_2019, MX5_2020 } from '../../shared/fixtures/vehicles';
import type { DriveDiscoveryResponse, DriveFit, LatLng, SpiritedDrive } from '../../shared/types';
import { useAppStore } from '../../state/store';
import { setBackgroundPrefetchDelayMs, useDrivesStore } from './drivesStore';
import { SAFETY_STORAGE_KEY, useSafetyStore } from './conditions/safetyStore';
import { useDrivesUi } from './drivesUiStore';
import { DRIVE_PREFS_STORAGE_KEY, usePreferencesStore } from './preferencesStore';
import { PreferencesPane } from './PreferencesPane';
import { useMyDrives } from './saved/myDrivesStore';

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
const store = () => usePreferencesStore.getState();
const pill = (name: string) => within(screen.getByRole('group', { name: 'Mix' })).getByRole('button', { name });
const choice = (group: string, name: string) => within(screen.getByRole('radiogroup', { name: group })).getByRole('radio', { name });
const slider = (name: string) => screen.getByRole('slider', { name });
const save = () => screen.queryByRole('button', { name: 'Save this mix' });
const openPrefs = () => act(() => useDrivesUi.getState().openPrefs());
const onClose = vi.fn();
const pane = (shownCount?: number) => render(<PreferencesPane backLabel="Four good drives" shownCount={shownCount} onClose={onClose} />);
async function search() {
  render(<SpiritedDrives />);
  fireEvent.click(screen.getByText('map-click'));
  fireEvent.click(screen.getByRole('button', { name: 'Find drives' }));
  await screen.findAllByRole('article');
}

beforeEach(() => {
  hideIds.ids = [];
  onClose.mockClear();
  window.localStorage.clear();
  useDrivesStore.getState().reset();
  setBackgroundPrefetchDelayMs(0);
  store().setPreset('balanced');
  usePreferencesStore.setState({ custom: null });
  useSafetyStore.getState().resetImportance();
  useSafetyStore.getState().setHideHighRisk(false);
  useMyDrives.setState({ hideMostlyDriven: false });
  useAppStore.setState({ vehicle: MX5_2020, setStep: vi.fn(), planDrive: vi.fn(async () => true) });
  vi.spyOn(api, 'discoverDrives').mockResolvedValue(SAMPLE_DRIVE_RESPONSE);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Roads you like', () => {
  it('takes focus, and closes with the back button, the footer button or Escape', () => {
    pane(3);
    const heading = screen.getByRole('heading', { level: 1, name: 'Roads you like' });
    expect(heading).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Four good drives' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show 3 drives' }));
    fireEvent.keyDown(heading, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('counts one drive in the singular, and just says Done before a search', () => {
    pane(1);
    expect(screen.getByRole('button', { name: 'Show 1 drive' })).toBeInTheDocument();
    cleanup();
    pane();
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  });

  it('picks a mix and describes it, says when it was changed, and resets', () => {
    pane();
    fireEvent.click(pill('Twisties'));
    expect(pill('Twisties')).toHaveAttribute('aria-pressed', 'true');
    expect(store().prefs).toEqual(DRIVE_PRESETS.find((p) => p.id === 'twisties')!.prefs);
    expect(screen.getByRole('status')).toHaveTextContent('Tight, technical back roads away from town.');
    expect(choice('Corners', 'Tight')).toBeChecked();
    expect(save()).toBeNull();

    fireEvent.click(choice('Corners', 'Sweeping'));
    expect(store().prefs.roadCharacter).toBe('flowing');
    expect(pill('Twisties')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('status')).toHaveTextContent('Changed. Save it to come back to it.');
    // Editing alone never saves.
    expect(store().custom).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(choice('Corners', 'Tight')).toBeChecked();
    expect(pill('Twisties')).toHaveAttribute('aria-pressed', 'true');
    expect(save()).toBeNull();
  });

  it('saves your own mix only when asked and keeps it, risk settings included, across the other mixes', () => {
    pane();
    expect(within(screen.getByRole('group', { name: 'Mix' })).queryByRole('button', { name: 'Your own' })).toBeNull();
    fireEvent.click(pill('Twisties'));
    fireEvent.click(choice('Hills', 'Flat'));
    fireEvent.click(choice('Corners', 'Sweeping'));
    fireEvent.click(choice('Weather', 'Top'));
    const mine = { ...store().prefs };
    expect(mine).toMatchObject({ hills: 'flat', roadCharacter: 'flowing' });

    fireEvent.click(save()!);
    expect(pill('Your own')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Your own mix.');
    expect(save()).toBeNull();

    // Further edits leave the saved mix alone until saved again.
    fireEvent.click(choice('Hills', 'Mountains'));
    expect(pill('Your own')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('status')).toHaveTextContent('Changed. Saving replaces your own mix.');
    expect(store().custom?.prefs).toEqual(mine);

    fireEvent.click(pill('Easy cruiser'));
    expect(store().prefs).toEqual(DRIVE_PRESETS.find((p) => p.id === 'easy')!.prefs);
    expect(useSafetyStore.getState().importance.weather).toBe(2);
    expect(save()).toBeNull();

    fireEvent.click(pill('Your own'));
    expect(store().prefs).toEqual(mine);
    expect(store().basePresetId).toBe('twisties');
    expect(useSafetyStore.getState().importance.weather).toBe(4);
    expect(choice('Hills', 'Flat')).toBeChecked();

    // Reset leaves the saved mix alone.
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(store().custom?.prefs).toEqual(mine);
    expect(useSafetyStore.getState().importance.weather).toBe(2);
  });

  it('offers to save changed risk settings on a mix', () => {
    pane();
    expect(save()).toBeNull();
    fireEvent.click(choice('Traffic', 'Ignore'));
    fireEvent.click(save()!);
    expect(store().custom).toMatchObject({ basePresetId: 'balanced', importance: { traffic: 0 } });
    // Both the preset values and the saved mix match: only the saved one shows as picked.
    expect(pill('Your own')).toHaveAttribute('aria-pressed', 'true');
    expect(pill('Balanced')).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps the shortest time at or below the longest', () => {
    pane();
    fireEvent.change(slider('At most'), { target: { value: '60' } });
    fireEvent.change(slider('At least'), { target: { value: '120' } });
    expect(store().prefs).toMatchObject({ minMinutes: 120, maxMinutes: 120 });
    expect(slider('At most')).toHaveAttribute('aria-valuetext', '2 h');
    fireEvent.change(slider('At most'), { target: { value: '90' } });
    expect(store().prefs).toMatchObject({ minMinutes: 90, maxMinutes: 90 });
    expect(slider('At least')).toHaveAttribute('aria-valuetext', '1 h 30 min');
  });

  it('sets the highway, stops and switches', () => {
    pane();
    fireEvent.click(choice('Highway', 'None'));
    fireEvent.change(slider('Stops every 10 mi'), { target: { value: '3' } });
    expect(slider('Stops every 10 mi')).toHaveAttribute('aria-valuetext', 'Up to 3');
    const before = store().prefs;
    fireEvent.click(screen.getByRole('switch', { name: 'Out-and-back drives' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Roads through towns' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Only new roads' }));
    expect(store().prefs).toMatchObject({
      highways: 'none',
      maxStopsPer10Mi: 3,
      allowOutAndBack: !before.allowOutAndBack,
      allowPopulated: !before.allowPopulated,
    });
    expect(useMyDrives.getState().hideMostlyDriven).toBe(true);
  });

  it('a slider step re-renders only that slider, not the choices and switches around it', async () => {
    await search();
    openPrefs();
    // React re-applies an input's attributes whenever it re-renders it: watch every other input in the pane.
    const others = screen.getAllByRole('radio').concat(screen.getAllByRole('switch'));
    const touched = new Set<Element>();
    const obs = new MutationObserver((list) => list.forEach((m) => touched.add(m.target as Element)));
    others.forEach((el) => obs.observe(el, { attributes: true }));
    for (const v of ['3', '2', '6']) fireEvent.change(slider('Stops every 10 mi'), { target: { value: v } });
    fireEvent.change(slider('At most'), { target: { value: '90' } });
    await act(async () => {});
    obs.disconnect();
    expect(store().prefs.maxStopsPer10Mi).toBe(6);
    expect([...touched]).toEqual([]);
  });

  it('every input has a name', () => {
    pane();
    const inputs = [...screen.getAllByRole('radio'), ...screen.getAllByRole('switch'), ...screen.getAllByRole('slider')];
    expect(inputs.length).toBeGreaterThan(15);
    for (const input of inputs) expect(input).toHaveAccessibleName();
  });
});

describe('how much each risk matters', () => {
  const split = () => screen.getByRole('img', { name: /^Share of the risk score/ });

  it('shows the share of each risk, starting from the mix, and moves it with each step', () => {
    pane();
    fireEvent.click(pill('Easy cruiser'));
    expect(split()).toHaveAccessibleName('Share of the risk score: Weather 35%, Traffic 30%, Light 20%, Road & car 15%');
    expect(screen.getByText('From the Easy cruiser mix')).toBeInTheDocument();
    expect(screen.getByText(/Traffic counts more: a relaxed drive/)).toBeInTheDocument();
    fireEvent.click(choice('Light', 'Ignore'));
    expect(split()).toHaveAccessibleName('Share of the risk score: Weather 44%, Traffic 37%, Light 0%, Road & car 19%');
    expect(screen.getByText('Adjusted')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to the Easy cruiser split' }));
    expect(split()).toHaveAccessibleName(/Light 20%/);
    expect(choice('Light', 'Normal')).toBeChecked();
  });

  it('saves each step, and resets', () => {
    pane();
    expect(choice('Weather', 'Normal')).toBeChecked();
    fireEvent.click(choice('Weather', 'Top'));
    expect(choice('Weather', 'Top')).toBeChecked();
    expect(JSON.parse(window.localStorage.getItem(SAFETY_STORAGE_KEY)!).importance.weather).toBe(4);
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(choice('Weather', 'Normal')).toBeChecked();
  });

  it('says what still warns when every risk is ignored', () => {
    pane();
    for (const name of ['Weather', 'Traffic', 'Light', 'Road & car']) {
      expect(screen.queryByText(/With all four ignored/)).toBeNull();
      fireEvent.click(choice(name, 'Ignore'));
    }
    expect(screen.getByRole('note')).toHaveTextContent('With all four ignored, only ice, storms and closures are flagged.');
  });

  it('hides risky drives', () => {
    pane();
    fireEvent.click(screen.getByRole('switch', { name: 'Hide risky drives' }));
    expect(useSafetyStore.getState().hideHighRisk).toBe(true);
  });

  it('says grip depends most on tires and which tires it assumes', () => {
    pane();
    expect(screen.getByText(/Grip depends most on your tires\. This assumes stock tires: performance \(summer\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Set your tires' }));
    expect(useAppStore.getState().setStep).toHaveBeenCalledWith('vehicle');
    act(() => useAppStore.setState({ vehicle: F150_2019 }));
    expect(screen.getByText(/This assumes stock tires: all-season/)).toBeInTheDocument();
  });
});

describe('saved preferences', () => {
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
});

describe('preferences in the search flow', () => {
  it('re-personalizes only for ranking preferences: drive time and out-and-back just re-filter', async () => {
    await search();
    const calls = () => vi.mocked(personalizeDrives).mock.calls.length;
    const before = calls();
    act(() => usePreferencesStore.getState().update({ minMinutes: 60, maxMinutes: 120 }));
    act(() => usePreferencesStore.getState().update({ allowOutAndBack: false }));
    expect(calls()).toBe(before);
    act(() => usePreferencesStore.getState().update({ hills: 'flat' }));
    expect(calls()).toBe(before + 1);
    expect(vi.mocked(personalizeDrives).mock.lastCall?.[5]).toEqual({ roadCharacter: 'mixed', hills: 'flat', maxStopsPer10Mi: expect.any(Number), highways: expect.any(String) });
  });

  it('prefetches the complementary avoidPopulated variant and switches instantly without re-searching', async () => {
    const allRes: DriveDiscoveryResponse = { ...SAMPLE_DRIVE_RESPONSE, drives: [SAMPLE_OPEN_ROAD_DRIVE] };
    const quietRes: DriveDiscoveryResponse = { ...SAMPLE_DRIVE_RESPONSE, drives: [SAMPLE_TWISTY_DRIVE] };
    const discover = vi.mocked(api.discoverDrives).mockImplementation(async (body) => (body.avoidPopulated ? quietRes : allRes));

    await search();
    expect(discover.mock.calls[0][0].avoidPopulated).toBe(false);
    expect(screen.getByRole('article', { name: SAMPLE_OPEN_ROAD_DRIVE.name })).toBeInTheDocument();

    await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    expect(discover.mock.calls[1][0].avoidPopulated).toBe(true);
    expect(discover.mock.calls[1][2]).toEqual({ priority: 'background' });

    openPrefs();
    fireEvent.click(screen.getByRole('switch', { name: 'Roads through towns' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 drive' }));
    expect(screen.queryByText(/You changed the area/)).toBeNull();
    expect(screen.getByRole('article', { name: SAMPLE_TWISTY_DRIVE.name })).toBeInTheDocument();
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('says how many drives are hidden and why, and shows them on request', async () => {
    hideIds.ids = [IDS[0]];
    await search();
    expect(screen.getByText(/1 more hidden/)).toHaveTextContent('1 more hidden: 1 longer than your maximum. Show it');
    expect(screen.getAllByRole('article')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Show it' }));
    expect(screen.getAllByRole('article')).toHaveLength(3);
  });

  it('explains an empty filtered view and offers to relax it', async () => {
    hideIds.ids = IDS;
    render(<SpiritedDrives />);
    fireEvent.click(screen.getByText('map-click'));
    fireEvent.click(screen.getByRole('button', { name: 'Find drives' }));
    await screen.findByText('No drives match your preferences');
    expect(screen.getByText(/3 longer than your maximum/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getAllByRole('article')).toHaveLength(3);
  });
});
