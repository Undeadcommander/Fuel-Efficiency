/** What the chosen car's energy costs: gas or diesel, electricity, or both for a plug-in hybrid. */
import { useEffect, useRef, useState } from 'react';
import { isPlugInGasElectric } from '../../shared/powertrain';
import type { VehicleProfile } from '../../shared/types';
import { BoltIcon, FuelIcon } from '../../shell/menuIcons';
import { useAppStore } from '../../state/store';

const PRICE_COMMIT_DELAY_MS = 250;

/**
 * Number input that keeps the typed text locally. Every committed price triggers a full re-score, so the store is
 * updated 250 ms after the last keystroke, and at once on blur, on Enter or when the popover closes.
 */
function PriceInput({ value, onCommit }: { value: number; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  const timer = useRef<number | undefined>(undefined);
  /** Typed but not committed yet. */
  const pending = useRef<string | undefined>(undefined);
  const lastCommitted = useRef(value);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;

  // Follow outside changes (e.g. account sync). The newer price wins over half-typed text.
  useEffect(() => {
    if (value !== lastCommitted.current) {
      window.clearTimeout(timer.current);
      pending.current = undefined;
      lastCommitted.current = value;
      setText(String(value));
    }
  }, [value]);
  const commit = (raw: string) => {
    window.clearTimeout(timer.current);
    pending.current = undefined;
    const v = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(v) || v < 0 || v === lastCommitted.current) return;
    lastCommitted.current = v;
    commitRef.current(v);
  };
  // Pressing outside closes the popover before the input can blur. (`commit` only uses refs, so the first one will do.)
  const commitOnClose = useRef(commit);
  useEffect(
    () => () => {
      if (pending.current !== undefined) commitOnClose.current(pending.current);
    },
    [],
  );

  return (
    <input
      className="fuel-price-input"
      type="number"
      inputMode="decimal"
      step="0.01"
      min="0"
      value={text}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        pending.current = raw;
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => commit(raw), PRICE_COMMIT_DELAY_MS);
      }}
      onBlur={(e) => {
        commit(e.target.value);
        // Empty or negative text was not used: show the price that is.
        if (Number(e.target.value) !== lastCommitted.current || e.target.value.trim() === '') setText(String(lastCommitted.current));
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit(e.currentTarget.value);
      }}
    />
  );
}

export function FuelPrices({ vehicle }: { vehicle: VehicleProfile }) {
  const prices = useAppStore((s) => s.prices);
  const setPrices = useAppStore((s) => s.setPrices);
  const electric = vehicle.powertrain === 'electric';
  const diesel = vehicle.fuel.kind === 'diesel';
  return (
    <div>
      {!electric && (
        <label className="tb-row">
          <FuelIcon />
          <span className="tb-row-text">{diesel ? 'Diesel' : 'Gasoline'}</span>
          <span className="fuel-price">
            $
            <PriceInput
              key={diesel ? 'diesel' : 'gas'}
              value={diesel ? prices.dieselUsdPerGal : prices.gasUsdPerGal}
              onCommit={(v) => setPrices(diesel ? { dieselUsdPerGal: v } : { gasUsdPerGal: v })}
            />
            /gal
          </span>
        </label>
      )}
      {(electric || isPlugInGasElectric(vehicle.powertrain)) && (
        <label className="tb-row">
          <BoltIcon />
          <span className="tb-row-text">Electricity</span>
          <span className="fuel-price">
            $
            <PriceInput value={prices.electricityUsdPerKwh} onCommit={(v) => setPrices({ electricityUsdPerKwh: v })} />
            /kWh
          </span>
        </label>
      )}
    </div>
  );
}
