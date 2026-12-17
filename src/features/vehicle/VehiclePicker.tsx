/**
 * WORKSTREAM A: pick the user's car three ways (EPA listing, VIN, manual) and
 * store the modeled VehicleProfile via useAppStore().setVehicle.
 */
import { useId, useRef, useState } from 'react';
import { DRIVER_KG } from '../../engine/vehicleData/classTables';
import { type UpgradeAction, ratingSource } from '../../engine/vehicleData/confidence';
import type { ManualVehicleInput } from '../../engine/vehicleProfile';
import type { VehicleProfile } from '../../shared/types';
import { useAppStore } from '../../state/store';
import { FindByModel } from './FindByModel';
import { ManualEntry } from './ManualEntry';
import { FuelLog } from './FuelLog';
import { SelectedVehicle } from './SelectedVehicle';
import { TuneMyCar } from './TuneMyCar';
import { VinDecoder } from './VinDecoder';
import './VehiclePicker.css';

type Mode = 'model' | 'vin' | 'manual';

const KNOWN_POWER: ReadonlyArray<string | undefined> = ['owner', 'epa', 'vin', 'learned'];

/**
 * What manual entry can start from for the car already chosen. Ratings, weight and power are carried over only when
 * they are known values; estimates stay blank so the owner enters real ones.
 */
function manualInputFrom(v: VehicleProfile): Partial<ManualVehicleInput> {
  const sel = v.selection;
  const p = v.provenance;
  const source = ratingSource(v);
  // Ratings the owner partly entered ('derived') come back as the combined figure, which keeps them 'derived'
  // instead of passing the filled-in city/highway split off as the owner's own numbers.
  const ratingsKnown = source === 'epa' || (source === 'owner' && p?.ratings !== 'derived');
  const combinedOnly = p?.ratings === 'derived';
  return {
    year: sel.year,
    make: sel.make,
    model: sel.model,
    trim: sel.trim,
    powertrain: v.powertrain,
    transmission: v.transmission,
    gears: v.gears,
    drivetrain: v.drivetrain,
    vehicleClass: v.vehicleClass,
    turbo: v.forcedInduction,
    startStop: v.startStop,
    displacementL: v.epa?.displacementL,
    cylinders: v.epa?.cylinders,
    evRangeMi: v.epa?.evRangeMi,
    cityMpg: ratingsKnown ? v.ratedCityMpg : undefined,
    highwayMpg: ratingsKnown ? v.ratedHighwayMpg : undefined,
    combinedMpg: ratingsKnown || combinedOnly ? v.ratedCombinedMpg : undefined,
    curbWeightLb: p?.massKg === 'owner' ? Math.round((v.massKg - DRIVER_KG) / 0.45359237) : undefined,
    horsepower: p && KNOWN_POWER.includes(p.peakPowerKw) ? Math.round(v.peakPowerKw / 0.7457) : undefined,
    vin: sel.vin,
  };
}
const MODES: Array<{ id: Mode; label: string; hint: string }> = [
  { id: 'model', label: 'Find by model', hint: 'Year, make, model' },
  { id: 'vin', label: 'Decode VIN', hint: '17 characters' },
  { id: 'manual', label: 'Enter manually', hint: 'Not on the EPA list' },
];

export function VehiclePicker() {
  const vehicle = useAppStore((s) => s.vehicle);
  const setVehicle = useAppStore((s) => s.setVehicle);
  const [mode, setMode] = useState<Mode>(vehicle?.selection.source === 'manual' ? 'manual' : vehicle?.selection.source === 'vin' ? 'vin' : 'model');
  const [manualPrefill, setManualPrefill] = useState<Partial<ManualVehicleInput> | undefined>();
  const [manualKey, setManualKey] = useState(0);
  const [justPicked, setJustPicked] = useState(false);
  // Bumped by the vehicle card's prompts: each change opens that panel, scrolls to it and focuses its first field.
  const [tuneRequest, setTuneRequest] = useState(0);
  const [logRequest, setLogRequest] = useState(0);
  const tabsId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedRef = useRef<HTMLDivElement>(null);
  const changeRef = useRef<HTMLElement>(null);

  const pick = (profile: VehicleProfile) => {
    setVehicle(profile);
    setJustPicked(true);
    requestAnimationFrame(() => {
      const el = selectedRef.current;
      if (!el || typeof el.scrollIntoView !== 'function') return;
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
    });
  };

  const goManual = (prefill: Partial<ManualVehicleInput>) => {
    setManualPrefill(prefill);
    setManualKey((k) => k + 1);
    setMode('manual');
  };

  /** The vehicle card's upgrade prompt: open the matching panel or way of entering the car and bring it into view. */
  const upgrade = (id: UpgradeAction['id']) => {
    if (id === 'tune') {
      setTuneRequest((n) => n + 1);
      return;
    }
    if (id === 'log-fuel') {
      setLogRequest((n) => n + 1);
      return;
    }
    // 'enter-ratings': manual entry, prefilled with what is known about the current car.
    if (vehicle) goManual(manualInputFrom(vehicle));
    else setMode('manual');
    const idx = MODES.findIndex((m) => m.id === 'manual');
    requestAnimationFrame(() => {
      tabRefs.current[idx]?.focus({ preventScroll: true });
      const el = changeRef.current;
      if (!el || typeof el.scrollIntoView !== 'function') return;
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    });
  };

  const onTabKey = (e: React.KeyboardEvent, index: number) => {
    const delta = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!delta) return;
    e.preventDefault();
    const next = (index + delta + MODES.length) % MODES.length;
    setMode(MODES[next].id);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="stack-lg">
      <div ref={selectedRef} aria-live="polite">
        {vehicle ? (
          <SelectedVehicle
            vehicle={vehicle}
            onUpgrade={upgrade}
            onClear={() => {
              setVehicle(undefined);
              setJustPicked(false);
            }}
          />
        ) : null}
        {vehicle && justPicked && <p className="sr-only">Selected {vehicle.label}.</p>}
      </div>

      <section ref={changeRef} className="card" aria-labelledby={`${tabsId}-title`}>
        <div className="stack gap-xs">
          <h2 id={`${tabsId}-title`}>{vehicle ? 'Change car' : 'Your car'}</h2>
          <p className="muted">
            Any car, any year. We model its weight, aerodynamics and powertrain to coach you on driving <em>this</em> car.
          </p>
        </div>

        <div className="vp-tabs" role="tablist" aria-label="How to find your car">
          {MODES.map((m, i) => (
            <button
              key={m.id}
              ref={(el) => {
                tabRefs.current[i] = el;
              }}
              id={`${tabsId}-${m.id}`}
              role="tab"
              type="button"
              aria-selected={mode === m.id}
              aria-controls={`${tabsId}-${m.id}-panel`}
              tabIndex={mode === m.id ? 0 : -1}
              className={`vp-tab ${mode === m.id ? 'active' : ''}`}
              onClick={() => setMode(m.id)}
              onKeyDown={(e) => onTabKey(e, i)}
            >
              <span className="vp-tab-label">{m.label}</span>
              <span className="vp-tab-hint">{m.hint}</span>
            </button>
          ))}
        </div>

        <div role="tabpanel" id={`${tabsId}-${mode}-panel`} aria-labelledby={`${tabsId}-${mode}`}>
          {mode === 'model' && <FindByModel initial={vehicle?.selection} onPick={pick} onManual={goManual} />}
          {mode === 'vin' && <VinDecoder onPick={pick} onManual={goManual} />}
          {mode === 'manual' && <ManualEntry key={manualKey} prefill={manualPrefill} onPick={pick} />}
        </div>
      </section>

      {vehicle && (
        <div className="stack">
          <TuneMyCar vehicle={vehicle} openRequest={tuneRequest} />
          <FuelLog vehicle={vehicle} openRequest={logRequest} />
        </div>
      )}
    </div>
  );
}
