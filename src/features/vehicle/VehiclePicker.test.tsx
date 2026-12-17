// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mapEpaRecord } from '../../../server/lib/fueleconomy';
import samples from '../../engine/vehicleData/fixtures/epa-raw-samples.json';
import { buildManualProfile, buildVehicleProfile } from '../../engine/vehicleProfile';
import { DEFAULT_STYLE } from '../../shared/style';
import { useOwnerData } from '../../state/ownerData';
import { useAppStore } from '../../state/store';
import { VehiclePicker } from './VehiclePicker';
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

describe('VehiclePicker: find by model', () => {
  it('cascades year -> make -> model, auto-picks a single option and stores the profile', async () => {
    mockApi();
    render(<VehiclePicker />);
    const year = await screen.findByLabelText('Year');
    await waitFor(() => expect(year).not.toBeDisabled());
    fireEvent.change(year, { target: { value: '2021' } });

    const make = screen.getByLabelText('Make');
    await waitFor(() => expect(screen.getByRole('option', { name: 'Toyota' })).toBeInTheDocument());
    fireEvent.change(make, { target: { value: 'Toyota' } });

    await waitFor(() => expect(screen.getByRole('option', { name: 'Camry LE/SE' })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'Camry LE/SE' } });

    await waitFor(() => expect(useAppStore.getState().vehicle?.id).toBe(`epa-${camry.id}`));
    expect(useAppStore.getState().vehicle?.ratedCombinedMpg).toBe(32);
    expect(await screen.findByText(/How we modeled your car/)).toBeInTheDocument();
    expect(screen.getByText('EPA combined')).toBeInTheDocument();
  });

  it('clears make, model and version when the year changes (no stale option re-picked)', async () => {
    const fetchMock = mockApi();
    render(<VehiclePicker />);
    const year = await screen.findByLabelText('Year');
    await waitFor(() => expect(year).not.toBeDisabled());
    fireEvent.change(year, { target: { value: '2021' } });
    await waitFor(() => expect(screen.getByRole('option', { name: 'Toyota' })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Make'), { target: { value: 'Toyota' } });
    await waitFor(() => expect(screen.getByRole('option', { name: 'Camry LE/SE' })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'Camry LE/SE' } });
    await waitFor(() => expect(useAppStore.getState().vehicle?.id).toBe(`epa-${camry.id}`));
    const recordCalls = () =>
      fetchMock.mock.calls.filter(([u]) => new RegExp(`^/api/vehicles/${camry.id}(\\?|$)`).test(String(u))).length;
    expect(recordCalls()).toBe(1);

    fireEvent.change(screen.getByLabelText('Year'), { target: { value: '2022' } });
    await waitFor(() => expect(screen.getByLabelText('Make')).not.toBeDisabled());
    expect(screen.getByLabelText('Make')).toHaveValue('');
    expect(screen.getByLabelText('Model')).toHaveValue('');
    expect(screen.getByLabelText('Engine & transmission')).toHaveValue('');
    expect(screen.queryByRole('option', { name: String(camry.id) })).not.toBeInTheDocument();
    expect(recordCalls()).toBe(1);
  });

  it('shows tidied model names while keeping the raw EPA value', async () => {
    mockApi({
      '/api/vehicles/makes': () => json(['Mazda']),
      '/api/vehicles/models': () => json(['3 4-Door 2WD', '3 5-Door 2WD']),
    });
    render(<VehiclePicker />);
    const year = await screen.findByLabelText('Year');
    await waitFor(() => expect(year).not.toBeDisabled());
    fireEvent.change(year, { target: { value: '2021' } });
    await waitFor(() => expect(screen.getByRole('option', { name: 'Mazda' })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Make'), { target: { value: 'Mazda' } });
    const sedan = await screen.findByRole('option', { name: 'Mazda3 Sedan' });
    const hatch = screen.getByRole('option', { name: 'Mazda3 Hatchback' });
    expect(sedan).toHaveValue('3 4-Door 2WD');
    expect(hatch).toHaveValue('3 5-Door 2WD');
  });

  it('shows an error with a retry when the year list fails', async () => {
    let fail = true;
    mockApi({ '/api/vehicles/years': () => (fail ? json({ error: 'fueleconomy.gov did not respond in time', code: 'UPSTREAM_FAILED' }, 502) : json([2021])) });
    render(<VehiclePicker />);
    expect(await screen.findByText(/did not respond in time/)).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('option', { name: '2021' })).toBeInTheDocument());
  });

  it('offers manual entry, pre-filled with the year and make, when a menu fails', async () => {
    mockApi({
      '/api/vehicles/models': () =>
        json({ error: 'fueleconomy.gov is down for maintenance right now. Try again later.', code: 'UPSTREAM_MAINTENANCE' }, 503),
    });
    render(<VehiclePicker />);
    const year = await screen.findByLabelText('Year');
    await waitFor(() => expect(year).not.toBeDisabled());
    fireEvent.change(year, { target: { value: '2021' } });
    await waitFor(() => expect(screen.getByRole('option', { name: 'Toyota' })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Make'), { target: { value: 'Toyota' } });

    expect(await screen.findByText(/down for maintenance/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Enter manually' }));
    expect(screen.getByRole('tab', { name: /Enter manually/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText(/^Make/)).toHaveValue('Toyota');
  });
});

describe('VehiclePicker: VIN', () => {
  it('validates the VIN before calling the server', async () => {
    const fetchMock = mockApi();
    render(<VehiclePicker />);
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
    render(<VehiclePicker />);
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
    render(<VehiclePicker />);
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
    render(<VehiclePicker />);
    fireEvent.click(screen.getByRole('tab', { name: /Decode VIN/ }));
    fireEvent.change(screen.getByLabelText(/Vehicle identification number/), { target: { value: '1HGCM82633A004352' } });
    fireEvent.click(screen.getByRole('button', { name: 'Decode' }));
    expect(await screen.findByRole('radio', { name: 'Mazda3 Sedan · Auto (S6), 4 cyl, 2.5 L' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Mazda3 Hatchback · Auto (S6), 4 cyl, 2.5 L' })).toBeInTheDocument();
  });

  it('shows a short body class in the decoded summary', async () => {
    mockApi();
    render(<VehiclePicker />);
    fireEvent.click(screen.getByRole('tab', { name: /Decode VIN/ }));
    fireEvent.change(screen.getByLabelText(/Vehicle identification number/), { target: { value: '1HGCM82633A004352' } });
    fireEvent.click(screen.getByRole('button', { name: 'Decode' }));
    expect(await screen.findByText(/^Sedan · 2\.5 L/)).toBeInTheDocument();
    expect(screen.queryByText(/Sedan\/Saloon/)).not.toBeInTheDocument();
  });

  it('does not cap the box at 17 characters, so a pasted VIN with spaces or hyphens survives', () => {
    mockApi();
    render(<VehiclePicker />);
    fireEvent.click(screen.getByRole('tab', { name: /Decode VIN/ }));
    const input = screen.getByLabelText(/Vehicle identification number/);
    // A maxLength would truncate the paste to 17 raw characters before the separators are stripped.
    expect(input).not.toHaveAttribute('maxlength');
    fireEvent.change(input, { target: { value: '1hgcm-826 33a0-04352' } });
    expect(input).toHaveValue('1HGCM82633A004352');
  });

  it('hands a decode to manual entry, pre-filled', async () => {
    mockApi();
    render(<VehiclePicker />);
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

describe('VehiclePicker: manual entry', () => {
  it('validates required fields, then models the car with estimated ratings', () => {
    mockApi();
    render(<VehiclePicker />);
    fireEvent.click(screen.getByRole('tab', { name: /Enter manually/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Model my car' }));
    expect(screen.getByText(/Fix the highlighted fields/)).toBeInTheDocument();
    expect(useAppStore.getState().vehicle).toBeUndefined();

    fireEvent.change(screen.getByLabelText(/^Year/), { target: { value: '1998' } });
    fireEvent.change(screen.getByLabelText(/^Make/), { target: { value: 'Lada' } });
    fireEvent.change(screen.getByLabelText(/^Model/), { target: { value: 'Niva' } });
    fireEvent.change(screen.getByLabelText('Transmission'), { target: { value: 'manual' } });
    fireEvent.change(screen.getByLabelText('Drive'), { target: { value: '4wd' } });
    fireEvent.change(screen.getByLabelText('Body type'), { target: { value: 'suv-small' } });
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
    render(<VehiclePicker />);
    const first = screen.getByRole('tab', { name: /Find by model/ });
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: /Decode VIN/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(screen.getByRole('tab', { name: /Decode VIN/ }), { key: 'ArrowLeft' });
    expect(first).toHaveAttribute('aria-selected', 'true');
  });
});

describe('VehiclePicker: upgrade prompt', () => {
  const ratedManual = (extra: Record<string, number> = {}) =>
    buildManualProfile({
      year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize',
      cityMpg: 24, highwayMpg: 33, ...extra,
    });

  it('"Tune for my car" opens the tune panel and focuses its first field', async () => {
    mockApi();
    useAppStore.getState().setVehicle(buildVehicleProfile(camry));
    render(<VehiclePicker />);
    expect(screen.getByText('Based on EPA ratings; weight and power estimated')).toBeInTheDocument();
    const changeSection = screen.getByRole('region', { name: 'Change car' });
    const panel = screen.getByText('Tune for my car', { selector: '.owner-panel-title' }).closest('details')!;
    const logPanel = screen.getByText('Fuel log', { selector: '.owner-panel-title' }).closest('details')!;
    expect(changeSection.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(changeSection.compareDocumentPosition(logPanel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel).not.toHaveAttribute('open');
    fireEvent.click(screen.getByRole('button', { name: 'Tune for my car' }));
    await waitFor(() => expect(panel).toHaveAttribute('open'));
    await waitFor(() => expect(screen.getByLabelText('Curb weight (lb)')).toHaveFocus());
    // The way of finding the car did not change.
    expect(screen.getByRole('tab', { name: /Find by model/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('"Log your fill-ups" opens the fuel log and focuses its first field', async () => {
    mockApi();
    useAppStore.getState().setVehicle(ratedManual({ horsepower: 190, curbWeightLb: 3400 }));
    render(<VehiclePicker />);
    const panel = screen.getByText('Fuel log', { selector: '.owner-panel-title' }).closest('details')!;
    fireEvent.click(screen.getByRole('button', { name: 'Log your fill-ups' }));
    await waitFor(() => expect(panel).toHaveAttribute('open'));
    await waitFor(() => expect(screen.getByLabelText('Date')).toHaveFocus());
  });

  it('"Add your MPG" opens manual entry pre-filled with the current car', () => {
    mockApi();
    useAppStore.getState().setVehicle(buildManualProfile({
      year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize',
    }));
    render(<VehiclePicker />);
    fireEvent.click(screen.getByRole('button', { name: 'Add your MPG' }));
    expect(screen.getByRole('tab', { name: /Enter manually/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText(/^Make/)).toHaveValue('Novus');
    expect(screen.getByLabelText(/^Model/)).toHaveValue('Zephyr');
    // Estimated weight and power are not copied over as if they were known.
    const form = within(screen.getByRole('tabpanel'));
    expect(form.getByLabelText(/^Curb weight/)).toHaveValue('');
    expect(form.getByLabelText(/^Horsepower/)).toHaveValue('');
  });
});
