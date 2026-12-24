// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mapEpaRecord } from '../../../server/lib/fueleconomy';
import { estimateStyle } from '../../engine/coach';
import samples from '../../engine/vehicleData/fixtures/epa-raw-samples.json';
import { carKey } from '../../engine/vehicleData/tuning';
import { buildManualProfile, buildVehicleProfile } from '../../engine/vehicleProfile';
import { CIVIC_2020, MODEL3_2022 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import type { VehicleProfile } from '../../shared/types';
import { useOwnerData } from '../../state/ownerData';
import { DEFAULT_PRICES, useAppStore } from '../../state/store';
import { CarPage } from './CarPage';
import { requestCarTips } from './openTips';
import { resetVehicleCache } from './vehicleApi';

const raw = (category: string) => (samples as Array<{ category: string; raw: Record<string, unknown> }>).find((s) => s.category === category)!.raw;
const epaGas = () => buildVehicleProfile(mapEpaRecord(raw('gas-compact-cvt')));
const zephyr = (extra: Record<string, number> = {}) =>
  buildManualProfile({
    year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize', ...extra,
  });
const rated = { cityMpg: 24, highwayMpg: 33 };
const specified = () => zephyr({ ...rated, curbWeightLb: 3400, horsepower: 190 });

const show = (vehicle?: VehicleProfile) => {
  useAppStore.setState({ vehicle });
  return render(<CarPage />);
};
const section = (name: RegExp) => within(screen.getByRole('navigation', { name: 'Your car' })).getByRole('button', { name });
const openModel = () => fireEvent.click(section(/^How we modeled your car/));
const spec = (term: string) => screen.getByText(term, { selector: 'dt' }).nextElementSibling as HTMLElement;

beforeEach(() => {
  resetVehicleCache();
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  useOwnerData.setState({ tuning: {}, fuelLog: {} });
  useAppStore.setState({ step: 'vehicle', vehicle: undefined, style: DEFAULT_STYLE, prices: DEFAULT_PRICES });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CarPage without a car', () => {
  it('asks for one', () => {
    show();
    expect(screen.getByRole('heading', { level: 1, name: 'Which car do you drive?' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Find by model/ })).toHaveAttribute('aria-selected', 'true');
  });
});

it('says the make once when the model name already has it', () => {
  show({ ...MODEL3_2022, selection: { ...MODEL3_2022.selection, year: 2022, make: 'Mazda', model: 'Mazda3 Hatchback' } });
  expect(screen.getByRole('heading', { level: 1, name: '2022 Mazda3 Hatchback' })).toBeInTheDocument();
});

describe('How the car is known', () => {
  it('shows an EPA car as estimates, in ranges', () => {
    show(epaGas());
    expect(section(/^How we modeled your car/)).toHaveTextContent('Based on EPA ratings; weight and power estimated');
    expect(section(/^Tune for my car/)).toHaveTextContent('Add power, weight and tires for exact numbers');
    expect(screen.getByText('EPA combined')).toBeInTheDocument();
    openModel();
    expect(screen.getByText(/Numbers for your car are estimates, shown as ranges/)).toBeInTheDocument();
    expect(spec('Weight (with driver)')).toHaveTextContent(/^[\d,]+-[\d,]+ lb$/);
    expect(spec('Peak power')).toHaveTextContent(/^[\d,]+-[\d,]+ hp$/);
    expect(spec('0-45 mph, flat out')).toHaveTextContent(/^[\d.]+-[\d.]+ s$/);
  });

  it('labels a class-only car as general advice and lets its owner update it, filled in as entered', async () => {
    show(zephyr());
    expect(section(/^How we modeled your car/)).toHaveTextContent('General advice for a gas car');
    expect(screen.getByText('Est. combined')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Update your car' }));
    // In the card beside the car, in place of the section that was there; not a window over the page.
    const form = within(screen.getByRole('region', { name: 'Update your car' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Update your car' })).toHaveFocus();
    expect(form.queryByRole('tab')).toBeNull();
    expect(form.getByLabelText(/^Make/)).toHaveValue('Novus');
    expect(form.getByLabelText(/^Model/)).toHaveValue('Zephyr');
    // Estimated weight and power are not copied over as if they were known.
    expect(form.getByLabelText(/^Curb weight/)).toHaveValue('');
    expect(form.getByLabelText(/^Horsepower/)).toHaveValue('');
    fireEvent.change(form.getByLabelText(/^City MPG/), { target: { value: '24' } });
    fireEvent.change(form.getByLabelText(/^Highway MPG/), { target: { value: '33' } });
    fireEvent.click(form.getByRole('button', { name: 'Save changes' }));
    expect(screen.queryByRole('region', { name: 'Update your car' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Update your car' })).toHaveFocus();
    expect(useAppStore.getState().vehicle).toMatchObject({ ratedCityMpg: 24, ratedHighwayMpg: 33 });
    // Still the owner's to edit; a car from the EPA's list is not.
    expect(screen.getByRole('button', { name: 'Update your car' })).toBeInTheDocument();
    cleanup();
    show(epaGas());
    expect(screen.getByRole('button', { name: 'Change car' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update your car' })).toBeNull();
  });

  it('goes back from changing the car to the section that was open, with nothing changed', () => {
    show(epaGas());
    const car = useAppStore.getState().vehicle;
    fireEvent.click(section(/^Fuel log/));
    const change = screen.getByRole('button', { name: 'Change car' });
    for (const leave of [() => fireEvent.click(screen.getByRole('button', { name: 'Fuel log' })), () => fireEvent.keyDown(screen.getByRole('heading', { name: 'Change car' }), { key: 'Escape' })]) {
      fireEvent.click(change);
      expect(change).toHaveAttribute('aria-current', 'true');
      expect(screen.queryByRole('heading', { name: 'Fuel log' })).toBeNull();
      leave();
      expect(screen.queryByRole('region', { name: 'Change car' })).toBeNull();
      expect(screen.getByRole('heading', { name: 'Fuel log' })).toBeInTheDocument();
      expect(change).toHaveFocus();
    }
    expect(useAppStore.getState().vehicle).toBe(car);
  });

  it('closes the form of a car that is replaced meanwhile, so that saving it cannot bring the old one back', () => {
    show(zephyr());
    fireEvent.click(screen.getByRole('button', { name: 'Update your car' }));
    act(() => useAppStore.getState().setVehicle(epaGas()));
    expect(screen.queryByRole('region', { name: 'Update your car' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(screen.getByRole('heading', { name: /tips for your/i })).toBeInTheDocument();
  });

  it('keeps the tuning and fuel log of a car whose name is corrected', async () => {
    show(zephyr());
    const before = carKey(useAppStore.getState().vehicle!);
    useOwnerData.getState().saveTuning(before, { sportMode: true });
    useOwnerData.getState().addLogEntry(before, { date: '2026-12-01', kind: 'fill-up', distanceMi: 250, amount: 9, unit: 'gal', expectedMpg: 28 });
    fireEvent.click(screen.getByRole('button', { name: 'Update your car' }));
    fireEvent.change(await screen.findByLabelText(/^Model/), { target: { value: 'Zephyr GT' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const car = useAppStore.getState().vehicle!;
    expect(carKey(car)).not.toBe(before);
    expect(car.tuning).toEqual({ sportMode: true });
    expect(useOwnerData.getState().fuelLog[carKey(car)]).toHaveLength(1);
    expect(useOwnerData.getState().fuelLog[before]).toBeUndefined();
  });

  it('shows exact numbers for a tuned (tier 2) car', () => {
    show(specified());
    expect(screen.queryByText(/^Add the city and highway MPG/)).not.toBeInTheDocument();
    expect(section(/^How we modeled your car/)).toHaveTextContent('Tuned to your car');
    expect(screen.getByText('Your combined')).toBeInTheDocument();
    openModel();
    expect(screen.queryByText(/shown as ranges/)).not.toBeInTheDocument();
    expect(spec('Weight (with driver)')).toHaveTextContent(/^[\d,]+ lb$/);
    expect(spec('Peak power')).toHaveTextContent('190 hp');
    expect(spec('0-45 mph, flat out')).toHaveTextContent(/^\d+\.\d s$/);
  });

  it('removes the car from its model section', () => {
    show(CIVIC_2020);
    openModel();
    fireEvent.click(screen.getByRole('button', { name: 'Remove this car' }));
    expect(useAppStore.getState().vehicle).toBeUndefined();
    expect(screen.getByRole('heading', { level: 1, name: 'Which car do you drive?' })).toBeInTheDocument();
  });
});

describe('Sections', () => {
  it('opens each one beside the car, marks it and moves focus to its heading', () => {
    show(CIVIC_2020);
    expect(section(/^Tips for your Civic/)).toHaveAttribute('aria-current', 'true');
    for (const [name, heading] of [[/^Tune for my car/, 'Tune for my car'], [/^Fuel log/, 'Fuel log'], [/^Tips for your Civic/, /tips for your Civic$/]] as const) {
      fireEvent.click(section(name));
      expect(section(name)).toHaveAttribute('aria-current', 'true');
      expect(screen.getByRole('heading', { level: 2, name: heading })).toHaveFocus();
    }
  });

});

describe('Driving styles', () => {
  const radio = (name: RegExp) => screen.getByRole('radio', { name });

  it('compares the fuel all five use, and picks one', () => {
    show(CIVIC_2020);
    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => r.querySelector('.level-bar-name')!.textContent)).toEqual(['Hypermiler', 'Eco', 'Balanced', 'Spirited', 'Exhilarating']);
    expect(radios[1]).toHaveAttribute('aria-checked', 'true'); // DEFAULT_STYLE is Eco
    expect(radios[0]).toHaveAccessibleName('Hypermiler, least fuel');
    expect(radios[4]).toHaveAccessibleName(/^Exhilarating, about \d+% more fuel$/);
    fireEvent.click(radio(/^Exhilarating/));
    expect(useAppStore.getState().style).toMatchObject({ exhilaration: 100, levelId: 'exhilarating' });
    expect(screen.getByRole('heading', { name: 'Driving Exhilarating' })).toBeInTheDocument();
    expect(screen.getByText('Braking later and firmer')).toBeInTheDocument();
  });

  it('keeps MPG and cost in their own table: ranges until the numbers are known', () => {
    const row = () => within(screen.getByRole('table')).getByRole('row', { name: /^Hypermiler/ });
    show(CIVIC_2020);
    expect(row()).toHaveTextContent(/^Hypermiler\d+-\d+\$\d+\.\d\d-\$\d+\.\d\d$/);
    cleanup();
    show(specified());
    expect(row()).toHaveTextContent(/^Hypermiler\d+\$\d+\.\d\d$/);
  });

  it('moves with the arrow keys and keeps focus on the picked one', () => {
    show(CIVIC_2020);
    fireEvent.keyDown(radio(/^Eco/), { key: 'ArrowDown' });
    expect(useAppStore.getState().style.levelId).toBe('balanced');
    expect(radio(/^Balanced/)).toHaveFocus();
    fireEvent.keyDown(radio(/^Balanced/), { key: 'ArrowLeft' });
    expect(useAppStore.getState().style.levelId).toBe('eco');
  });

  it('uses MPGe and energy cost for an electric car', () => {
    show(MODEL3_2022);
    expect(screen.getByRole('heading', { name: 'How your style changes energy use' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Average MPGe' })).toBeInTheDocument();
    // No engine, so no rev range.
    expect(screen.queryByText('rpm to upshift')).not.toBeInTheDocument();
  });
});

describe('How to accelerate', () => {
  it('gives the time to 45 mph for the exact fine-tuned level, not the nearest style', () => {
    const x = 62;
    // A specified (tier 2) car, so the time is a single exact value rather than a range.
    const tuned = specified();
    const exact = estimateStyle(tuned, x).zeroTo45S.toFixed(1);
    expect(exact).not.toBe(estimateStyle(tuned, 75).zeroTo45S.toFixed(1)); // otherwise this test could not tell the two apart
    useAppStore.setState({ style: { ...DEFAULT_STYLE, exhilaration: x, levelId: 'spirited' } });
    show(tuned);
    expect(spec('to 45 mph')).toHaveTextContent(`${exact} s`);
  });

  it('describes the rev range in words for screen readers', () => {
    show(specified());
    expect(screen.getByRole('img', { name: /^Rev range: thriftiest from [\d,]+ to [\d,]+ rpm.* Upshift at / })).toBeInTheDocument();
  });
});

describe('How to accelerate with a CVT', () => {
  it('says which revs to hold: there are no gears to change', () => {
    show({ ...specified(), transmission: 'cvt' });
    expect(spec('rpm to hold')).toBeInTheDocument();
    expect(screen.getByText('Engine rpm. The outline shows where to hold it.')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /^Rev range: .* Hold about [\d,-]+ rpm\.$/ })).toBeInTheDocument();
    expect(screen.queryByText('rpm to upshift')).not.toBeInTheDocument();
  });
});

describe('Tips', () => {
  it('lists 8 to 14 tips, most fuel saved first', () => {
    show(CIVIC_2020);
    const tips = document.querySelectorAll('.cp-tip');
    expect(tips.length).toBeGreaterThanOrEqual(8);
    expect(tips.length).toBeLessThanOrEqual(14);
    expect(screen.getByRole('heading', { level: 2, name: `${tips.length} tips for your Civic` })).toBeInTheDocument();
    const road = within(screen.getByRole('region', { name: 'On the road' }));
    const saved = road.getAllByRole('listitem').map((li) => Number.parseFloat(li.querySelector('.cp-tip-save strong')!.textContent!.replace('Saves about ', '')) || 0);
    expect(saved).toEqual([...saved].sort((a, b) => b - a));
  });

  it('adds the fun ones at the exhilarating end', () => {
    show(CIVIC_2020);
    expect(screen.queryByRole('heading', { name: 'Fun (and legal)' })).not.toBeInTheDocument();
    act(() => useAppStore.getState().setExhilaration(100));
    expect(screen.getByRole('heading', { name: 'Fun (and legal)' })).toBeInTheDocument();
  });
});

describe('CarPage on a phone', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width: 860px'), media: q, addEventListener: () => undefined, removeEventListener: () => undefined }));
  });

  it('opens on the tips when the plan asks for them, once', () => {
    requestCarTips();
    show(CIVIC_2020);
    expect(screen.getByRole('heading', { name: /tips for your Civic/ })).toBeInTheDocument();
    cleanup();
    show(CIVIC_2020);
    expect(screen.queryByRole('heading', { name: /tips for your Civic/ })).toBeNull();
  });

  it('leaves a section for the comparison of the styles, each time it is asked for', () => {
    show(CIVIC_2020);
    for (let i = 0; i < 2; i++) {
      fireEvent.click(section(/^Fuel log/));
      expect(screen.queryByRole('heading', { name: /^How your style changes/ })).toBeNull();
      act(() => useAppStore.setState({ step: 'style' }));
      expect(screen.getByRole('heading', { name: /^How your style changes/ })).toBeInTheDocument();
      expect(useAppStore.getState().step).toBe('vehicle');
    }
  });

  it('opens a section as a page of its own, and goes back to the car', () => {
    show(specified());
    expect(screen.getByRole('heading', { level: 1, name: '2019 Novus Zephyr' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /tips for your Zephyr/ })).toBeNull();
    fireEvent.click(section(/^Fuel log/));
    expect(screen.getByRole('heading', { name: 'Fuel log' })).toHaveFocus();
    expect(screen.queryByRole('navigation', { name: 'Your car' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '2019 Novus Zephyr' }));
    expect(section(/^Fuel log/)).toHaveFocus();
  });
});
