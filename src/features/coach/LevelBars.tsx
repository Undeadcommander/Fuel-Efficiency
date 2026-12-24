/** The five driving styles in this car: a radio list comparing the fuel each one uses, and a table with their averages. */
import { useRef } from 'react';
import type { LevelComparison } from '../../engine/coach';
import { bandText, costBand, type VehicleConfidence } from '../../engine/vehicleData/confidence';

/**
 * Fuel (or energy) per mile relative to the style that uses least: 0 for that one, 0.12 for 12% more. Taken from the cost,
 * which is the same ratio (one price) but not rounded to whole MPG, so close styles still differ.
 */
function extraFuel(rows: readonly LevelComparison[]): number[] {
  const least = Math.min(...rows.map((r) => r.costPer100Mi));
  return rows.map((r) => (least > 0 ? r.costPer100Mi / least - 1 : 0));
}

export function LevelBars({
  rows,
  fuel,
  selectedId,
  onSelect,
}: {
  rows: readonly LevelComparison[];
  fuel: 'fuel' | 'energy';
  selectedId: string;
  onSelect: (exhilaration: number) => void;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const extra = extraFuel(rows);
  const most = 1 + Math.max(...extra, 0);
  const onKey = (e: React.KeyboardEvent, index: number) => {
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!delta) return;
    e.preventDefault();
    const next = Math.min(rows.length - 1, Math.max(0, index + delta));
    onSelect(rows[next].exhilaration);
    refs.current[next]?.focus();
  };
  return (
    <div className="level-bars" role="radiogroup" aria-label="Driving style">
      {rows.map((r, i) => {
        const on = r.levelId === selectedId;
        const pct = Math.round(extra[i] * 100);
        const text = pct > 0 ? `${pct}% more` : `Least ${fuel}`;
        return (
          <button
            key={r.levelId}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={`${r.name}, ${pct > 0 ? `about ${pct}% more ${fuel}` : `least ${fuel}`}`}
            tabIndex={on ? 0 : -1}
            className="level-bar"
            onClick={() => onSelect(r.exhilaration)}
            onKeyDown={(e) => onKey(e, i)}
          >
            <span className="level-bar-name">{r.name}</span>
            <span className="level-bar-track" aria-hidden>
              <span style={{ width: `${((1 + extra[i]) / most) * 100}%` }} />
            </span>
            <span className="level-bar-value">{text}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Average MPG and cost per 100 miles for each style (ranges while they are estimates). */
export function LevelTable({
  rows,
  conf,
  unit,
  selectedId,
}: {
  rows: readonly LevelComparison[];
  conf: Pick<VehicleConfidence, 'fuelSpread'>;
  unit: string;
  selectedId: string;
}) {
  return (
    <table className="level-table">
      <thead>
        <tr>
          <th scope="col">Style</th>
          <th scope="col">Average {unit}</th>
          <th scope="col">Cost per 100 miles</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.levelId} className={r.levelId === selectedId ? 'is-on' : undefined}>
            <th scope="row">{r.name}</th>
            <td>{bandText(r.expectedMpg.combined, conf)}</td>
            <td>{costBand(r.costPer100Mi, conf)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
