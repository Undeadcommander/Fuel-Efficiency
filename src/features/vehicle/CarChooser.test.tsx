// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mapEpaRecord } from '../../../server/lib/fueleconomy';
import samples from '../../engine/vehicleData/fixtures/epa-raw-samples.json';
import { DEFAULT_STYLE } from '../../shared/style';
import { useOwnerData } from '../../state/ownerData';
import { useAppStore } from '../../state/store';
import { buildManualProfile } from '../../engine/vehicleProfile';
import { CarChooser, manualInputFrom } from './CarChooser';
import { CarPage } from './CarPage';
import { versionItem } from './FindByModel';
import { resetVehicleCache } from './vehicleApi';

const camryRaw = (samples as Array<{ category: string; raw: Record<string, unknown> }>).find((s) => s.category === 'gas-midsize-8at')!.raw;
const camry = mapEpaRecord(camryRaw);

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

function mockApi(overrides: Record<string, () => Promise<Response>> = {}) {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    for (const [prefix, handler] of Object.entries(overrides)) if (url.startsWith(prefix)) return handler();
    if (url.startsWith('/api/vehicles/years')) return json([2022, 2021, 2020]);
    if (url.startsWith('/api/vehicles/makes')) return json(['Honda', 'Toyota']);
    if (url.startsWith('/api/vehicles/models')) return json(['Camry', 'Camry LE/SE']);
    if (url.startsWith('/api/vehicles/options')) return json([{ id: camry.id, label: 'Auto (S8), 4 cyl, 2.5 L' }]);
    if (url.startsWith('/api/vehicles/vin/')) {
      return json({
        vin: '1HGCM82633A004352',
        year: 2021,
        make: 'Toyota',
        model: 'Camry',
        trim: 'LE',
        options: [{ id: camry.id, label: 'Camry LE/SE · Auto (S8), 4 cyl, 2.5 L' }],
        displacementL: 2.5,
        cylinders: 4,
        fuelType: 'Gasoline',
        driveType: 'FWD/Front-Wheel Drive',
        bodyClass: 'Sedan/Saloon',
        transmissionStyle: 'Automatic',
        transmissionSpeeds: 8,
      });
    }
    if (url.startsWith(`/api/vehicles/${camry.id}`)) return json(camry);
    return json({ error: 'not found', code: 'NOT_FOUND' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const row = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
const choose = (field: string, option: string) => {
  fireEvent.click(screen.getByRole('combobox', { name: field }));
  fireEvent.click(screen.getByRole('option', { name: option }));
};
/** Picks from the list that is open, or about to be. */
const pick = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));

beforeEach(() => {
  resetVehicleCache();
  localStorage.clear();
  useOwnerData.setState({ tuning: {}, fuelLog: {} });
  useAppStore.setState({ vehicle: undefined, style: DEFAULT_STYLE });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CarChooser: find by model', () => {
  it('cascades year -> make -> model, auto-picks a single option and stores the profile', async () => {
    mockApi();
    render(<CarPage />);
    await pick('2021');

    await pick('Toyota');

    await pick('Camry LE/SE');

    await waitFor(() => expect(useAppStore.getState().vehicle?.id).toBe(`epa-${camry.id}`));
    expect(useAppStore.getState().vehicle?.ratedCombinedMpg).toBe(32);
    expect(await screen.findByRole('heading', { level: 1, name: '2021 Toyota Camry LE/SE' })).toBeInTheDocument();
    expect(screen.getByText('EPA combined').nextElementSibling).toHaveTextContent('32');
    fireEvent.click(screen.getByRole('button', { name: /How we modeled your car/ }));
    expect(screen.getByRole('heading', { level: 2, name: 'How we modeled your car' })).toHaveFocus();
  });

  it('clears make, model and version when the year changes (no stale option re-picked)', async () => {
    const fetchMock = mockApi();
    render(<CarChooser onPick={(v) => useAppStore.getState().setVehicle(v)} />);
    await pick('2021');
    await pick('Toyota');
    await pick('Camry LE/SE');
    await waitFor(() => expect(useAppStore.getState().vehicle?.id).toBe(`epa-${camry.id}`));
    const recordCalls = () =>
      fetchMock.mock.calls.filter(([u]) => new RegExp(`^/api/vehicles/${camry.id}(\\?|$)`).test(String(u))).length;
    expect(recordCalls()).toBe(1);

    fireEvent.click(row('Year'));
    await pick('2022');
    expect(await screen.findByRole('button', { name: 'Toyota' })).toHaveAttribute('aria-pressed', 'false');
    expect(row('Make')).toHaveTextContent('Choose a make');
    expect(row('Model')).toBeDisabled();
    expect(row('Engine')).toBeDisabled();
    expect(recordCalls()).toBe(1);
  });

  it('shows tidied model names while keeping the raw EPA value', async () => {
    const fetchMock = mockApi({
      '/api/vehicles/makes': () => json(['Mazda']),
      '/api/vehicles/models': () => json(['3 4-Door 2WD', '3 5-Door 2WD']),
    });
    render(<CarPage />);
    await pick('2021');
    await pick('Mazda');
    await pick('Mazda3 Hatchback');
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('options') && new URL(String(u), 'http://x').searchParams.get('model') === '3 5-Door 2WD')).toBe(true));
    expect(row('Model')).toHaveTextContent('Mazda3 Hatchback');
  });

  it('shows an error with a retry when the year list fails', async () => {
    let fail = true;
    mockApi({ '/api/vehicles/years': () => (fail ? json({ error: 'fueleconomy.gov did not respond in time', code: 'UPSTREAM_FAILED' }, 502) : json([2021])) });
    render(<CarPage />);
    expect(await screen.findByText(/did not respond in time/)).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: '2021' })).toBeInTheDocument();
  });

  it('offers manual entry, pre-filled with the year and make, when a menu fails', async () => {
    mockApi({
      '/api/vehicles/models': () =>
        json({ error: 'fueleconomy.gov is down for maintenance right now. Try again later.', code: 'UPSTREAM_MAINTENANCE' }, 503),
    });
    render(<CarPage />);
    await pick('2021');
    await pick('Toyota');

    expect(await screen.findByText(/down for maintenance/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Enter manually' }));
    expect(screen.getByRole('tab', { name: /Enter manually/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText(/^Make/)).toHaveValue('Toyota');
  });
});

describe('CarChooser: the lists', () => {
  const open = () => render(<CarChooser onPick={(v) => useAppStore.getState().setVehicle(v)} />);

  it('opens the next list after each pick and puts the keyboard in it; arrows move, Escape closes only the list', async () => {
    mockApi();
    open();
    expect(row('Year')).toHaveAttribute('aria-expanded', 'false'); // still loading
    expect(await screen.findByRole('button', { name: '2022' })).not.toHaveFocus();
    await pick('2021');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Honda' })).toHaveFocus());
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(screen.getByRole('button', { name: 'Toyota' })).toHaveFocus();
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Escape' })).toBe(false);
    expect(row('Make')).toHaveFocus();
    expect(row('Make')).toHaveAttribute('aria-expanded', 'false');
  });

  it('searches a long list, and Enter takes the first match', async () => {
    mockApi({ '/api/vehicles/makes': () => json(['Honda', ...Array.from({ length: 14 }, (_, i) => `Make ${i}`), 'Toyota']) });
    open();
    await pick('2021');
    const search = await screen.findByRole('textbox', { name: 'Find a make' });
    fireEvent.change(search, { target: { value: 'toy' } });
    expect(screen.queryByRole('button', { name: 'Honda' })).toBeNull();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(row('Make')).toHaveTextContent('Toyota');
    expect(await screen.findByRole('button', { name: 'Camry LE/SE' })).toBeInTheDocument();
  });

  it('puts the engine first and the transmission under it', () => {
    expect(versionItem({ id: 7, label: 'Auto (S8), 4 cyl, 2.5 L' })).toEqual({ value: '7', label: '4 cyl, 2.5 L', note: 'Auto (S8)' });
    expect(versionItem({ id: 8, label: 'Auto (A1)' })).toEqual({ value: '8', label: 'Auto (A1)' });
  });
});

describe('CarChooser: VIN', () => {
  it('validates the VIN before calling the server', async () => {
    const fetchMock = mockApi();
    render(<CarPage />);
    fireEvent.click(screen.getByRole('tab', { name: /Decode VIN/ }));
    const input = screen.getByLabelText(/Vehicle identification number/);
    fireEvent.change(input, { target: { value: '1hgcm-826' } });
    expect(input).toHaveValue('1HGCM826');
    fireEvent.click(screen.getByRole('button', { name: 'Decode' }));
    expect(screen.getByText(/A VIN has 17 characters; you have 8/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/vin/'))).toBe(false);
  });

  it('decodes, lists EPA matches and stores the chosen one as a VIN selection', async () => {
    mockApi();
    render(<CarPage />);
    fireEvent.click(screen.getByRole('tab', { name: /Decode VIN/ }));
    fireEvent.change(screen.getByLabelText(/Vehicle identification number/), { target: { value: '1HGCM82633A004352' } });
    fireEvent.click(screen.getByRole('button', { name: 'Decode' }));
    const option = await screen.findByRole('radio', { name: /Camry LE\/SE/ });
    fireEvent.click(option);
    await waitFor(() => expect(useAppStore.getState().vehicle?.selection.source).toBe('vin'));
    expect(useAppStore.getState().vehicle?.selection.vin).toBe('1HGCM82633A004352');
    // This decode has no horsepower, so power stays an estimate.
    expect(useAppStore.getState().vehicle?.provenance?.peakPowerKw).toBe('derived');
  });

  it("uses the VIN's horsepower for the chosen EPA listing", async () => {
    mockApi({
      '/api/vehicles/vin/': () =>
        json({
          vin: '1HGCM82633A004352',
          year: 2021,
          make: 'Toyota',
          model: 'Camry',
          options: [{ id: camry.id, label: 'Camry LE/SE · Auto (S8), 4 cyl, 2.5 L' }],
          displacementL: 2.5,
          horsepower: 203,
        }),
    });
    render(<CarPage />);
    fireEvent.click(screen.getByRole('tab', { name: /Decode VIN/ }));
    fireEvent.change(screen.getByLabelText(/Vehicle identification number/), { target: { value: '1HGCM82633A004352' } });
    fireEvent.click(screen.getByRole('button', { name: 'Decode' }));
    fireEvent.click(await screen.findByRole('radio', { name: /Camry LE\/SE/ }));
    await waitFor(() => expect(useAppStore.getState().vehicle?.selection.source).toBe('vin'));
    const v = useAppStore.getState().vehicle!;
    expect(v.provenance?.peakPowerKw).toBe('vin');
    expect(v.peakPowerKw).toBe(Math.round(203 * 0.7457));
  });

  it('prefixes EPA listings with tidied model names when the options span several models', async () => {
    mockApi({
      '/api/vehicles/vin/': () =>
        json({
          vin: '1HGCM82633A004352',
          year: 2025,
          make: 'Mazda',
          model: 'Mazda3',
          options: [
            { id: 1, model: '3 4-Door 2WD', label: 'Auto (S6), 4 cyl, 2.5 L' },
            { id: 2, model: '3 5-Door 2WD', label: 'Auto (S6), 4 cyl, 2.5 L' },
          ],
        }),
    });
    render(<CarPage />);
    fireEvent.click(screen.getByRole('tab', { name: /Decode VIN/ }));
    fireEvent.change(screen.getByLabelText(/Vehicle identification number/), { target: { value: '1HGCM82633A004352' } });
    fireEvent.click(screen.getByRole('button', { name: 'Decode' }));
    expect(await screen.findByRole('radio', { name: 'Mazda3 Sedan · Auto (S6), 4 cyl, 2.5 L' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Mazda3 Hatchback · Auto (S6), 4 cyl, 2.5 L' })).toBeInTheDocument();
  });

  it('shows a short body class in the decoded summary', async () => {
    mockApi();
    render(<CarPage />);
    fireEvent.click(screen.getByRole('tab', { name: /Decode VIN/ }));
    fireEvent.change(screen.getByLabelText(/Vehicle identification number/), { target: { value: '1HGCM82633A004352' } });
    fireEvent.click(screen.getByRole('button', { name: 'Decode' }));
    expect(await screen.findByText(/^Sedan · 2\.5 L/)).toBeInTheDocument();
    expect(screen.queryByText(/Sedan\/Saloon/)).not.toBeInTheDocument();
  });

  it('does not cap the box at 17 characters, so a pasted VIN with spaces or hyphens survives', () => {
    mockApi();
    render(<CarPage />);
    fireEvent.click(screen.getByRole('tab', { name: /Decode VIN/ }));
    const input = screen.getByLabelText(/Vehicle identification number/);
    // A maxLength would truncate the paste to 17 raw characters before the separators are stripped.
    expect(input).not.toHaveAttribute('maxlength');
    fireEvent.change(input, { target: { value: '1hgcm-826 33a0-04352' } });
    expect(input).toHaveValue('1HGCM82633A004352');
  });

  it('hands a decode to manual entry, pre-filled', async () => {
    mockApi();
    render(<CarPage />);
    fireEvent.click(screen.getByRole('tab', { name: /Decode VIN/ }));
    fireEvent.change(screen.getByLabelText(/Vehicle identification number/), { target: { value: '1HGCM82633A004352' } });
    fireEvent.click(screen.getByRole('button', { name: 'Decode' }));
    fireEvent.click(await screen.findByRole('button', { name: /enter details manually/ }));
    expect(screen.getByRole('tab', { name: /Enter manually/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText(/^Make/)).toHaveValue('Toyota');
    expect(screen.getByLabelText(/^Model/)).toHaveValue('Camry');
    expect(screen.getByLabelText('Engine size (L)')).toHaveValue('2.5');
  });
});

describe('CarChooser: manual entry', () => {
  it('validates required fields, then models the car with estimated ratings', () => {
    mockApi();
    render(<CarPage />);
    fireEvent.click(screen.getByRole('tab', { name: /Enter manually/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Model my car' }));
    expect(screen.getByText(/Fix the highlighted fields/)).toBeInTheDocument();
    expect(useAppStore.getState().vehicle).toBeUndefined();

    fireEvent.change(screen.getByLabelText(/^Year/), { target: { value: '1998' } });
    fireEvent.change(screen.getByLabelText(/^Make/), { target: { value: 'Lada' } });
    fireEvent.change(screen.getByLabelText(/^Model/), { target: { value: 'Niva' } });
    choose('Transmission', 'Manual');
    choose('Drive', '4-wheel drive');
    choose('Body type', 'Small SUV / crossover');
    fireEvent.click(screen.getByRole('button', { name: 'Model my car' }));

    const v = useAppStore.getState().vehicle!;
    expect(v.id).toBe('manual-1998-lada-niva');
    expect(v.transmission).toBe('manual');
    expect(v.ratedCombinedMpg).toBeGreaterThan(12);
    expect(v.ratedCombinedMpg).toBeLessThan(35);
    expect(screen.getByText('Est. combined')).toBeInTheDocument();
  });

  it('arrow keys move between the picker tabs', () => {
    mockApi();
    render(<CarPage />);
    const first = screen.getByRole('tab', { name: /Find by model/ });
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: /Decode VIN/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(screen.getByRole('tab', { name: /Decode VIN/ }), { key: 'ArrowLeft' });
    expect(first).toHaveAttribute('aria-selected', 'true');
  });

  it('prefills only combined MPG for a legacy partial-rating manual car so saving unchanged keeps ratings derived', () => {
    const partial = buildManualProfile({
      year: 2024, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd',
      vehicleClass: 'midsize', combinedMpg: 34,
    });
    const legacy = { ...partial, provenance: undefined, buildInput: undefined };
    const prefill = manualInputFrom(legacy);
    expect(prefill.cityMpg).toBeUndefined();
    expect(prefill.highwayMpg).toBeUndefined();
    expect(prefill.combinedMpg).toBe(34);
    const resaved = buildManualProfile({
      year: prefill.year!, make: prefill.make!, model: prefill.model!, powertrain: prefill.powertrain!,
      transmission: prefill.transmission!, drivetrain: prefill.drivetrain!, vehicleClass: prefill.vehicleClass!,
      cityMpg: prefill.cityMpg, highwayMpg: prefill.highwayMpg, combinedMpg: prefill.combinedMpg,
    });
    expect(resaved.provenance?.ratings).toBe('derived');
  });
});
