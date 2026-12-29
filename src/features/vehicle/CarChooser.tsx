/** Pick a car three ways (EPA listing, VIN, manual). The caller stores the modeled profile. */
import '../../styles/later.css';
import { useId, useRef, useState } from 'react';
import { DRIVER_KG } from '../../engine/vehicleData/classTables';
import { ratingSource, ratingsDerived } from '../../engine/vehicleData/confidence';
import type { ManualVehicleInput } from '../../engine/vehicleProfile';
import type { VehicleProfile } from '../../shared/types';
import { FindByModel } from './FindByModel';
import { ManualEntry } from './ManualEntry';
import { VinDecoder } from './VinDecoder';
import './CarChooser.css';

type Mode = 'model' | 'vin' | 'manual';

const KNOWN_POWER: ReadonlyArray<string | undefined> = ['owner', 'epa', 'vin', 'learned'];

/**
 * What manual entry can start from for the car already chosen. Ratings, weight and power are carried over only when
 * they are known values; estimates stay blank so the owner enters real ones.
 */
export function manualInputFrom(v: VehicleProfile): Partial<ManualVehicleInput> {
  const sel = v.selection;
  const p = v.provenance;
  const source = ratingSource(v);
  const derived = ratingsDerived(v);
  // Ratings the owner partly entered ('derived') come back as the combined figure, which keeps them 'derived'
  // instead of passing the filled-in city/highway split off as the owner's own numbers.
  const ratingsKnown = source === 'epa' || (source === 'owner' && !derived);
  const combinedOnly = derived;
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

export function CarChooser({
  vehicle,
  onPick,
}: {
  vehicle?: VehicleProfile;
  onPick: (profile: VehicleProfile) => void;
}) {
  const source = vehicle?.selection.source;
  const [mode, setMode] = useState<Mode>(source === 'vin' ? 'vin' : 'model');
  const [manualPrefill, setManualPrefill] = useState<Partial<ManualVehicleInput>>();
  const [manualKey, setManualKey] = useState(0);
  const tabsId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const goManual = (values: Partial<ManualVehicleInput>) => {
    setManualPrefill(values);
    setManualKey((k) => k + 1);
    setMode('manual');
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
    <div className="stack">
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
        {mode === 'model' && <FindByModel initial={vehicle?.selection} onPick={onPick} onManual={goManual} />}
        {mode === 'vin' && <VinDecoder onPick={onPick} onManual={goManual} />}
        {mode === 'manual' && <ManualEntry key={manualKey} prefill={manualPrefill} onPick={onPick} />}
      </div>
    </div>
  );
}
