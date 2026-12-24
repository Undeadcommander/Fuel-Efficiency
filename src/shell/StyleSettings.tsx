/** The Style popover: how to drive, energy prices and traffic re-checks. */
import { useEffect, useRef, useState } from 'react';
import type { HealthResponse } from '../shared/api';
import { isPlugInGasElectric } from '../shared/powertrain';
import { TRAFFIC_REFRESH_MS, useAppStore } from '../state/store';
import { StyleControl } from './StyleControl';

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
      className="input"
      type="number"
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

export function StyleSettings({ health, onMore }: { health?: HealthResponse; onMore: () => void }) {
  const vehicle = useAppStore((s) => s.vehicle);
  const prices = useAppStore((s) => s.prices);
  const setPrices = useAppStore((s) => s.setPrices);
  const autoRefresh = useAppStore((s) => s.trafficAutoRefresh);
  const setAutoRefresh = useAppStore((s) => s.setTrafficAutoRefresh);
  const departAt = useAppStore((s) => s.departAt);
  const electric = vehicle?.powertrain === 'electric';
  const diesel = vehicle?.fuel.kind === 'diesel';

  return (
    <div className="stack style-settings">
      <h2 className="style-settings-title">How you want to drive</h2>
      <StyleControl />
      <button type="button" className="btn" onClick={onMore}>
        {vehicle ? 'Compare all five styles' : 'Choose your car'}
      </button>
      <hr className="divider" />
      <div className="style-settings-prices">
        {!electric && (
          <label className="field">
            <span className="label">{diesel ? 'Diesel' : 'Gasoline'} ($/gal)</span>
            <PriceInput
              key={diesel ? 'diesel' : 'gas'}
              value={diesel ? prices.dieselUsdPerGal : prices.gasUsdPerGal}
              onCommit={(v) => setPrices(diesel ? { dieselUsdPerGal: v } : { gasUsdPerGal: v })}
            />
          </label>
        )}
        {(electric || (vehicle && isPlugInGasElectric(vehicle.powertrain))) && (
          <label className="field">
            <span className="label">Electricity ($/kWh)</span>
            <PriceInput value={prices.electricityUsdPerKwh} onCommit={(v) => setPrices({ electricityUsdPerKwh: v })} />
          </label>
        )}
      </div>
      <hr className="divider" />
      <label className="row gap-sm toggle">
        <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
        <span>
          {departAt ? 'Traffic re-checks are paused' : `Re-check traffic every ${Math.round(TRAFFIC_REFRESH_MS / 60_000)} min`}
          <span className="subtle style-settings-note">
            {departAt
              ? 'You chose a later departure, so the plan uses predicted traffic.'
              : 'Your route and plan update while this tab is open.'}
          </span>
        </span>
      </label>
      {health && !health.tomtomConfigured && (
        <p className="alert warn" title="Add TOMTOM_API_KEY to .env for live traffic">
          Traffic is simulated on this server.
        </p>
      )}
    </div>
  );
}
