/**
 * Expected MPG (or cost per 100 mi) at each efficiency level for this car.
 * One series: columns from a zero baseline, the chosen level emphasized and
 * labeled, a tooltip on hover/focus, and a table view for every value.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { LevelComparison } from '../../engine/coach';
import type { EfficiencyLevelId } from '../../shared/types';
import { formatUsd } from '../../shared/units';

export type ChartMetric = 'mpg' | 'cost';

interface Props {
  rows: LevelComparison[];
  metric: ChartMetric;
  selectedId: EfficiencyLevelId;
  onSelect?: (row: LevelComparison) => void;
}

const HEIGHT = 210;
const M = { top: 28, right: 8, bottom: 40, left: 44 };
const BAR_MAX = 24;

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => setWidth(Math.floor(entries[0].contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Clean axis maximum and ticks (1/2/2.5/5 x 10^n steps). */
function niceTicks(max: number): number[] {
  if (!(max > 0)) return [0, 1];
  const rough = max / 3;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= rough) ?? rough;
  const top = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(Math.round(v * 100) / 100);
  return ticks;
}

/** Column path: square at the baseline, 4px rounded data end. */
function columnPath(x: number, y: number, w: number, h: number): string {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

export function LevelChart({ rows, metric, selectedId, onSelect }: Props) {
  const [wrapRef, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | undefined>();
  const titleId = useId();
  useEffect(() => setHover(undefined), [metric]);

  const unit = rows[0]?.ratingUnit ?? 'MPG';
  const value = (r: LevelComparison) => (metric === 'mpg' ? r.expectedMpg.combined : r.costPer100Mi);
  const fmt = (v: number) => (metric === 'mpg' ? `${Math.round(v)} ${unit}` : formatUsd(v));
  const tickFmt = (v: number) => (metric === 'mpg' ? String(v) : `$${v % 1 ? v.toFixed(2) : v}`);
  const ticks = niceTicks(Math.max(...rows.map(value)));
  const yMax = ticks[ticks.length - 1];

  const innerW = Math.max(0, width - M.left - M.right);
  const innerH = HEIGHT - M.top - M.bottom;
  const band = rows.length ? innerW / rows.length : 0;
  const barW = Math.min(BAR_MAX, band * 0.55);
  const y = (v: number) => M.top + innerH - (v / yMax) * innerH;
  const title = metric === 'mpg' ? `Expected combined ${unit} by driving level` : 'Energy cost per 100 miles by driving level';
  const active = hover !== undefined ? rows[hover] : undefined;

  return (
    <figure className="lc">
      <figcaption id={titleId} className="lc-title">
        {title}
      </figcaption>
      <div className="lc-plot" ref={wrapRef} onPointerLeave={() => setHover(undefined)}>
        {width > 0 && (
          <svg width={width} height={HEIGHT} role="group" aria-labelledby={titleId}>
            {ticks.map((t) => (
              <g key={t}>
                <line className="lc-grid" x1={M.left} x2={width - M.right} y1={y(t)} y2={y(t)} />
                <text className="lc-tick" x={M.left - 8} y={y(t)} dy="0.32em" textAnchor="end">
                  {tickFmt(t)}
                </text>
              </g>
            ))}
            {rows.map((r, i) => {
              const v = value(r);
              const cx = M.left + band * i + band / 2;
              const top = y(v);
              const selected = r.levelId === selectedId;
              const label = `${r.name}: ${fmt(v)}${selected ? ' (your level)' : ''}`;
              return (
                <g
                  key={r.levelId}
                  className={`lc-bar ${selected ? 'selected' : ''} ${hover === i ? 'hover' : ''}`}
                  tabIndex={0}
                  role={onSelect ? 'button' : 'img'}
                  aria-label={onSelect ? `${label}. Select ${r.name}.` : label}
                  aria-pressed={onSelect ? selected : undefined}
                  onPointerEnter={() => setHover(i)}
                  onFocus={() => setHover(i)}
                  onBlur={() => setHover(undefined)}
                  onClick={() => onSelect?.(r)}
                  onKeyDown={(e) => {
                    if (onSelect && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      onSelect(r);
                    }
                  }}
                >
                  {/* Hit target: the whole column slot, bigger than the mark. */}
                  <rect className="lc-hit" x={M.left + band * i + 2} y={M.top - 4} width={band - 4} height={innerH + M.bottom} rx={6} />
                  <path className="lc-mark" d={columnPath(cx - barW / 2, top, barW, M.top + innerH - top)} />
                  {selected && (
                    <text className="lc-value" x={cx} y={top - 8} textAnchor="middle">
                      {fmt(v)}
                    </text>
                  )}
                  <text className={`lc-cat ${selected ? 'selected' : ''}`} x={cx} y={HEIGHT - M.bottom + 18} textAnchor="middle">
                    {band < 70 ? r.name.slice(0, 5) + (r.name.length > 5 ? '.' : '') : r.name}
                  </text>
                </g>
              );
            })}
            <line className="lc-axis" x1={M.left} x2={width - M.right} y1={M.top + innerH} y2={M.top + innerH} />
          </svg>
        )}
        {active && width > 0 && (
          <div
            className="lc-tooltip"
            role="presentation"
            style={{
              left: Math.min(Math.max(M.left + band * (hover ?? 0) + band / 2, 70), width - 70),
              top: Math.max(0, y(value(active)) - 64),
            }}
          >
            <strong>{fmt(value(active))}</strong>
            <span>{active.name}</span>
            <span className="lc-tooltip-sub">
              {metric === 'mpg' ? formatUsd(active.costPer100Mi) + '/100 mi' : `${active.expectedMpg.combined} ${unit}`} · 0-45 in{' '}
              {active.zeroTo45S.toFixed(1)} s
            </span>
          </div>
        )}
      </div>
      <details className="lc-table">
        <summary>Show as table</summary>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Level</th>
                <th scope="col">Combined {unit}</th>
                <th scope="col">City / hwy</th>
                <th scope="col">Cost / 100 mi</th>
                <th scope="col">0-45 mph</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.levelId} className={r.levelId === selectedId ? 'selected' : ''}>
                  <th scope="row">{r.name}</th>
                  <td>{r.expectedMpg.combined}</td>
                  <td>
                    {r.expectedMpg.city} / {r.expectedMpg.highway}
                  </td>
                  <td>{formatUsd(r.costPer100Mi)}</td>
                  <td>{r.zeroTo45S.toFixed(1)} s</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
