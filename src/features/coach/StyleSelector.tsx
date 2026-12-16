/**
 * WORKSTREAM A: the efficiency <-> exhilaration control. Five presets, a fine
 * 0-100 slider, a live readout of what the choice means for this car, and
 * route preferences. Reads/writes state only through useAppStore.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { compareLevels, estimateStyle } from '../../engine/coach';
import { approxSeconds, bandText, costBand, vehicleConfidence } from '../../engine/vehicleData/confidence';
import { costPer100Mi } from '../../engine/vehicleData/fuels';
import { rangeFill } from '../../shared/rangeFill';
import { EFFICIENCY_LEVELS, levelForExhilaration } from '../../shared/style';
import { formatUsd } from '../../shared/units';
import { useAppStore } from '../../state/store';
import './StyleSelector.css';

const COMMIT_DELAY_MS = 150;

export function StyleSelector() {
  const vehicle = useAppStore((s) => s.vehicle);
  const style = useAppStore((s) => s.style);
  const prices = useAppStore((s) => s.prices);
  const setExhilaration = useAppStore((s) => s.setExhilaration);
  const setStylePreferences = useAppStore((s) => s.setStylePreferences);

  // The slider moves locally at once and commits to the store shortly after (re-planning can be heavy).
  const [draft, setDraft] = useState(style.exhilaration);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => setDraft(style.exhilaration), [style.exhilaration]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const commit = (x: number, immediate = false) => {
    setDraft(x);
    window.clearTimeout(timer.current);
    if (immediate) setExhilaration(x);
    else timer.current = window.setTimeout(() => setExhilaration(x), COMMIT_DELAY_MS);
  };

  const level = levelForExhilaration(draft);
  const rows = useMemo(() => (vehicle ? compareLevels(vehicle, prices) : undefined), [vehicle, prices]);
  const now = useMemo(() => (vehicle ? estimateStyle(vehicle, draft, prices) : undefined), [vehicle, draft, prices]);
  const hyper = rows?.[0];
  const conf = vehicle ? vehicleConfidence(vehicle) : undefined;

  const sliderId = useId();
  const groupLabelId = useId();
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeIndex = EFFICIENCY_LEVELS.findIndex((l) => l.id === level.id);

  const onRadioKey = (e: React.KeyboardEvent, index: number) => {
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!delta) return;
    e.preventDefault();
    const next = Math.min(EFFICIENCY_LEVELS.length - 1, Math.max(0, index + delta));
    commit(EFFICIENCY_LEVELS[next].exhilaration, true);
    radioRefs.current[next]?.focus();
  };

  const extraTimeId = useId();

  return (
    <section className="card ss" aria-labelledby="ss-title">
      <div className="stack gap-xs">
        <h2 id="ss-title">Efficiency ↔ exhilaration</h2>
        <p className="muted">
          Peak efficiency isn't always the goal. Pick how you want to drive{vehicle ? ` your ${vehicle.selection.make} ${vehicle.selection.model}` : ''};
          the coaching, routes and drive plan all follow this choice, and every option stays within the law.
        </p>
      </div>

      <div className="ss-levels" role="radiogroup" aria-labelledby={groupLabelId}>
        <span id={groupLabelId} className="sr-only">
          Driving style preset
        </span>
        {EFFICIENCY_LEVELS.map((l, i) => {
          const row = rows?.[i];
          const checked = l.id === level.id;
          return (
            <button
              key={l.id}
              ref={(el) => {
                radioRefs.current[i] = el;
              }}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={i === activeIndex ? 0 : -1}
              className={`ss-level ss-level-${l.id} ${checked ? 'checked' : ''}`}
              onClick={() => commit(l.exhilaration, true)}
              onKeyDown={(e) => onRadioKey(e, i)}
            >
              <span className="ss-level-dot" aria-hidden />
              <span className="ss-level-name">{l.name}</span>
              <span className="ss-level-tagline">{l.tagline}</span>
              {row && (
                <span className="ss-level-stats">
                  <span>
                    {row.expectedMpg.combined} {row.ratingUnit}
                  </span>
                  <span aria-hidden>·</span>
                  <span>{formatUsd(row.costPer100Mi)}/100 mi</span>
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="ss-slider">
        <div className="row between">
          <label htmlFor={sliderId} className="ss-slider-label">
            Fine-tune
          </label>
          <span className="ss-slider-value" aria-hidden>
            {draft}/100 · {level.name}
          </span>
        </div>
        <input
          id={sliderId}
          type="range"
          className="ss-range"
          min={0}
          max={100}
          step={1}
          value={draft}
          aria-valuetext={`${draft} out of 100, ${level.name}`}
          onChange={(e) => commit(Number(e.target.value))}
          onPointerUp={() => commit(draft, true)}
          onKeyUp={() => commit(draft, true)}
        />
        <div className="ss-scale" aria-hidden>
          <span>Most efficient</span>
          <span>Most fun</span>
        </div>
      </div>

      {vehicle && now && hyper ? (
        <div className="ss-readout" aria-live="polite">
          <Readout
            label={`Expected ${now.ratingUnit}`}
            value={conf ? bandText(now.expectedMpg.combined, conf) : String(now.expectedMpg.combined)}
            sub={conf ? `${bandText(now.expectedMpg.city, conf)} city · ${bandText(now.expectedMpg.highway, conf)} hwy` : `${now.expectedMpg.city} city · ${now.expectedMpg.highway} hwy`}
            delta={
              draft === 0
                ? 'Best possible'
                : `${signed(now.expectedMpg.combined - hyper.expectedMpg.combined)} ${now.ratingUnit} vs Hypermiler (${signed(Math.round((now.expectedMpg.combined / hyper.expectedMpg.combined - 1) * 100))}%)`
            }
            tone={draft === 0 ? 'eco' : 'neutral'}
          />
          <Readout
            label="Cost per 100 mi"
            value={conf ? costBand(now.costPer100Mi, conf) : formatUsd(now.costPer100Mi)}
            sub={`At the EPA rating: ${formatUsd(costPer100Mi(vehicle.ratedCombinedMpg, vehicle.fuel.kind, prices))}`}
            delta={draft === 0 ? 'Lowest cost' : `+${formatUsd(Math.max(0, now.costPer100Mi - hyper.costPer100Mi))} vs Hypermiler`}
            tone={draft === 0 ? 'eco' : 'neutral'}
          />
          <Readout
            label="0-45 mph"
            value={conf && conf.numbers !== 'exact' ? `${approxSeconds(now.zeroTo45S, conf)} s` : `${now.zeroTo45S.toFixed(1)} s`}
            sub={`Flat out: ${conf && conf.numbers !== 'exact' ? approxSeconds(now.maxZeroTo45S, conf) : now.maxZeroTo45S.toFixed(1)} s`}
            delta={
              Math.abs(hyper.zeroTo45S - now.zeroTo45S) < 0.3
                ? 'Fuel-optimal launch'
                : `${(hyper.zeroTo45S - now.zeroTo45S).toFixed(1)} s quicker than Hypermiler`
            }
            tone={draft >= 60 ? 'fun' : 'neutral'}
          />
        </div>
      ) : (
        <p className="subtle">Pick your car to see what each level means for its mileage, cost and acceleration.</p>
      )}

      <fieldset className="ss-prefs">
        <legend>Route preferences</legend>
        <label className="row gap-sm toggle">
          <input
            type="checkbox"
            checked={style.preferences.preferTwistyRoads}
            onChange={(e) => setStylePreferences({ preferTwistyRoads: e.target.checked })}
          />
          <span>
            Prefer twisty roads
            <span className="subtle block">More engaging routes, especially at higher fun levels.</span>
          </span>
        </label>
        <label className="row gap-sm toggle">
          <input
            type="checkbox"
            checked={style.preferences.avoidHighways}
            onChange={(e) => setStylePreferences({ avoidHighways: e.target.checked })}
          />
          <span>Avoid highways</span>
        </label>
        <label className="row gap-sm toggle">
          <input
            type="checkbox"
            checked={style.preferences.avoidTolls}
            onChange={(e) => setStylePreferences({ avoidTolls: e.target.checked })}
          />
          <span>Avoid tolls</span>
        </label>
        <div className="field ss-extra-time">
          <label htmlFor={extraTimeId}>
            Extra time I'll accept: <strong>{style.preferences.maxExtraTimePct}%</strong> of the fastest route
          </label>
          <input
            id={extraTimeId}
            type="range"
            className="range"
            min={0}
            max={60}
            step={5}
            value={style.preferences.maxExtraTimePct}
            style={rangeFill(style.preferences.maxExtraTimePct, 0, 60)}
            aria-valuetext={`${style.preferences.maxExtraTimePct} percent`}
            onChange={(e) => setStylePreferences({ maxExtraTimePct: Number(e.target.value) })}
          />
        </div>
      </fieldset>
    </section>
  );
}

/** "+3", "−3" (true minus sign), "0". */
const signed = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0');

function Readout({ label, value, sub, delta, tone }: { label: string; value: string; sub: string; delta: string; tone: 'eco' | 'fun' | 'neutral' }) {
  return (
    <div className="kpi ss-kpi">
      <span className="kpi-label">{label}</span>
      <span className="kpi-value">{value}</span>
      <span className="kpi-sub">{sub}</span>
      <span className={`badge ${tone === 'neutral' ? '' : tone} ss-delta`}>{delta}</span>
    </div>
  );
}
