/**
 * WORKSTREAM A: pick the user's car three ways (EPA listing, VIN, manual) and
 * store the modeled VehicleProfile via useAppStore().setVehicle.
 */
import { useId, useRef, useState } from 'react';
import type { ManualVehicleInput } from '../../engine/vehicleProfile';
import type { VehicleProfile } from '../../shared/types';
import { useAppStore } from '../../state/store';
import { FindByModel } from './FindByModel';
import { ManualEntry } from './ManualEntry';
import { SelectedVehicle } from './SelectedVehicle';
import { VinDecoder } from './VinDecoder';
import './VehiclePicker.css';

type Mode = 'model' | 'vin' | 'manual';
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
  const tabsId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedRef = useRef<HTMLDivElement>(null);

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
            onClear={() => {
              setVehicle(undefined);
              setJustPicked(false);
            }}
          />
        ) : null}
        {vehicle && justPicked && <p className="sr-only">Selected {vehicle.label}.</p>}
      </div>

      <section className="card" aria-labelledby={`${tabsId}-title`}>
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
          {mode === 'model' && <FindByModel initial={vehicle?.selection} onPick={pick} />}
          {mode === 'vin' && <VinDecoder onPick={pick} onManual={goManual} />}
          {mode === 'manual' && <ManualEntry key={manualKey} prefill={manualPrefill} onPick={pick} />}
        </div>
      </section>
    </div>
  );
}
