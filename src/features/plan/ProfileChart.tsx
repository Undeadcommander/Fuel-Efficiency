/**
 * WORKSTREAM C: the strip under the map. Planned speed over the shape of the land, with the posted limit as a step
 * line, a band showing what to do (accelerate/cruise/coast/brake/stopped) and cue ticks along the bottom. A readout
 * line follows the pointer, the arrow keys or the picked cue, and moves a dot along the route on the map; a table view
 * serves screen readers and anyone who prefers numbers.
 */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import type { DistanceCursor } from '../../shared/distanceCursor';
import type { CueKind, DrivingCue, SpeedMode, SpeedProfilePoint } from '../../shared/types';
import { formatMiles, metersToFeet, metersToMiles, msToMph } from '../../shared/units';
import type { DistanceSpan } from './tipSpots';
import { FOLD_MS } from '../../shell/Unfold';
import { useExit } from '../../shell/useExit';
import { useProfileMorph, type Lines, type MorphGeo } from './profileMorph';
import { CUE_META, MODE_META, MODE_ORDER, cueColor, modeColor } from './cueMeta';

export interface ProfileChartProps {
  profile: SpeedProfilePoint[];
  cues: DrivingCue[];
  activeCueId?: string;
  onCueClick?: (cueId: string) => void;
  /** Follows the pointer and keyboard, for a dot on the map. */
  cursor?: DistanceCursor;
  /** Stretches to mark (where the picked tip applies). */
  highlight?: readonly DistanceSpan[];
  /** Names the road shown: when it changes, the chart moves into its new shape. */
  roadKey?: string;
}

const M = { left: 36, right: 52, top: 10 };
const PLOT_H = 104;
const STRIP_GAP = 4;
const STRIP_H = 12;
const AXIS_H = 20;
const TICK_ROW = 14;
/** The land fills this much of the plot, so the speed line stays readable above it. */
const ELEV_SHARE = 0.7;

function niceStep(rangeMi: number, maxTicks: number): number {
  for (const s of [0.25, 0.5, 1, 2, 5, 10, 20, 25, 50, 100, 200]) if (rangeMi / s <= maxTicks) return s;
  return 500;
}

function nearestIndex(profile: SpeedProfilePoint[], d: number): number {
  let lo = 0;
  let hi = profile.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (profile[mid].distanceM <= d) lo = mid;
    else hi = mid;
  }
  return Math.abs(profile[hi].distanceM - d) < Math.abs(profile[lo].distanceM - d) ? hi : lo;
}

function useWidth<T extends HTMLElement>(fallback = 720) {
  // State, not a ref: the element can appear after the first render (a route without a profile gets one).
  const [el, ref] = useState<T | null>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    if (!el) return;
    const measure = () => setWidth(Math.max(200, Math.round(el.getBoundingClientRect().width) || fallback));
    measure();
    window.addEventListener('resize', measure);
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    ro?.observe(el);
    return () => {
      window.removeEventListener('resize', measure);
      ro?.disconnect();
    };
  }, [el, fallback]);
  return { ref, width };
}

export function ProfileChart({ profile, cues, activeCueId, onCueClick, cursor, highlight, roadKey }: ProfileChartProps) {
  const { ref, width } = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | undefined>();
  const [stepping, setStepping] = useState(false);
  const [tableOpen, setTableOpen] = useState(false);
  const { shown: tableThere } = useExit(tableOpen || undefined, FOLD_MS);
  const titleId = useId();
  const compact = width < 520;
  const speedH = compact ? 88 : PLOT_H;

  const geo = useMemo((): Geo | undefined => {
    if (profile.length < 2) return undefined;
    const total = profile[profile.length - 1].distanceM || 1;
    const plotW = Math.max(100, width - M.left - M.right);
    const x = (d: number) => M.left + (d / total) * plotW;

    let maxMph = 0;
    let minE = Infinity;
    let maxE = -Infinity;
    for (const p of profile) {
      maxMph = Math.max(maxMph, msToMph(p.speedMs), msToMph(p.limitMs ?? 0));
      if (p.elevationM !== undefined) {
        minE = Math.min(minE, p.elevationM);
        maxE = Math.max(maxE, p.elevationM);
      }
    }
    const yMax = Math.max(30, Math.ceil((maxMph + 3) / 10) * 10);
    const speedTop = M.top;
    const ys = (mph: number) => speedTop + speedH - (mph / yMax) * speedH;
    const stripY = speedTop + speedH + STRIP_GAP;
    const base = speedTop + speedH;
    const hasElev = Number.isFinite(minE);
    const eMinFt = hasElev ? metersToFeet(minE) : 0;
    let eMaxFt = hasElev ? metersToFeet(maxE) : 1;
    if (eMaxFt - eMinFt < 50) eMaxFt = eMinFt + 50;
    const ye = (m: number) => base - 6 - ((metersToFeet(m) - eMinFt) / (eMaxFt - eMinFt)) * speedH * ELEV_SHARE;
    const axisY = stripY + STRIP_H;
    const height = axisY + AXIS_H + TICK_ROW;

    // Decimate to ~2 points per pixel, always keeping mode changes.
    const stride = Math.max(1, Math.floor(profile.length / (plotW * 2)));
    let speedPath = '';
    let elevLine = '';
    for (let i = 0; i < profile.length; i++) {
      const p = profile[i];
      const keep = i % stride === 0 || i === profile.length - 1 || (i > 0 && profile[i - 1].mode !== p.mode);
      if (!keep) continue;
      const px = x(p.distanceM).toFixed(1);
      speedPath += `${speedPath ? 'L' : 'M'}${px},${ys(msToMph(p.speedMs)).toFixed(1)}`;
      if (hasElev && p.elevationM !== undefined) elevLine += `${elevLine ? 'L' : 'M'}${px},${ye(p.elevationM).toFixed(1)}`;
    }
    const elevArea = hasElev && elevLine ? `${elevLine}L${x(total).toFixed(1)},${base}L${x(0).toFixed(1)},${base}Z` : '';

    // Posted-limit step line.
    let limitPath = '';
    let prev: number | undefined;
    for (const p of profile) {
      if (p.limitMs === undefined) continue;
      const mph = Math.round(msToMph(p.limitMs));
      const px = x(p.distanceM).toFixed(1);
      if (prev === undefined) limitPath += `M${px},${ys(mph).toFixed(1)}`;
      else if (mph !== prev) limitPath += `H${px}V${ys(mph).toFixed(1)}`;
      prev = mph;
    }
    if (prev !== undefined) limitPath += `H${x(total).toFixed(1)}`;

    // Mode bands (merge runs narrower than 2 px into their neighbour).
    const bands: Array<{ mode: SpeedMode; x0: number; x1: number; d0: number; d1: number }> = [];
    for (let i = 0; i < profile.length - 1; i++) {
      const mode = profile[i].mode;
      const last = bands[bands.length - 1];
      if (last && last.mode === mode) {
        last.x1 = x(profile[i + 1].distanceM);
        last.d1 = profile[i + 1].distanceM;
      } else bands.push({ mode, x0: x(profile[i].distanceM), x1: x(profile[i + 1].distanceM), d0: profile[i].distanceM, d1: profile[i + 1].distanceM });
    }
    const merged: typeof bands = [];
    for (const b of bands) {
      const last = merged[merged.length - 1];
      if (last && (b.x1 - b.x0 < 2 || last.mode === b.mode)) {
        last.x1 = b.x1;
        last.d1 = b.d1;
      } else merged.push({ ...b });
    }

    const totalMi = metersToMiles(total);
    const step = niceStep(totalMi, compact ? 4 : 8);
    const xTicks: number[] = [];
    for (let mi = 0; mi <= totalMi + 1e-9; mi += step) xTicks.push(mi);
    const yStep = yMax > 40 ? 20 : 10;
    const yTicks: number[] = [];
    for (let v = 0; v <= yMax; v += yStep) yTicks.push(v);

    return { total, plotW, x, ys, ye, yMax, yTicks, xTicks, speedPath, limitPath, elevLine, elevArea, bands: merged, stripY, base, axisY, height, hasElev, eMinFt, eMaxFt };
  }, [profile, width, speedH, compact]);

  const svgRef = useRef<SVGSVGElement>(null);
  const morphGeo = useMemo(() => geo && toMorphGeo(geo, profile), [geo, profile]);
  useProfileMorph(svgRef, morphGeo, roadKey);

  const ticks = useMemo(() => cues.filter((c) => c.kind !== 'info'), [cues]);
  const activeCue = useMemo(() => cues.find((c) => c.id === activeCueId), [cues, activeCueId]);
  // Where the readout is: the pointer or keyboard, else the picked cue, else the start.
  const at = hover ?? (activeCue && profile.length > 1 ? nearestIndex(profile, activeCue.atDistanceM) : undefined);
  const hp = at !== undefined ? profile[at] : undefined;
  const here = hp ?? profile[0];
  useEffect(() => cursor?.set(hover !== undefined ? profile[hover]?.distanceM : undefined), [cursor, hover, profile]);
  useEffect(() => () => cursor?.set(undefined), [cursor]);
  const totals = useMemo(() => {
    const m = new Map<SpeedMode, number>();
    for (let i = 0; i < profile.length - 1; i++) m.set(profile[i].mode, (m.get(profile[i].mode) ?? 0) + profile[i + 1].distanceM - profile[i].distanceM);
    return MODE_ORDER.filter((k) => k !== 'stopped' && (m.get(k) ?? 0) >= 80).map((k) => ({ mode: k, text: formatMiles(m.get(k)!) }));
  }, [profile]);

  const pick = (clientX: number, target: SVGSVGElement) => {
    if (!geo) return;
    const rect = target.getBoundingClientRect();
    const scale = rect.width > 0 ? width / rect.width : 1;
    const px = (clientX - rect.left) * scale;
    const d = ((px - M.left) / geo.plotW) * geo.total;
    if (d < -geo.total * 0.02 || d > geo.total * 1.02) return setHover(undefined);
    setHover(nearestIndex(profile, Math.min(geo.total, Math.max(0, d))));
  };
  // Coalesce pointermove to one hover update per frame (the latest position wins).
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const frame = useRef<number | undefined>(undefined);
  const latest = useRef<{ x: number; target: SVGSVGElement } | undefined>(undefined);
  const cancelFrame = useCallback(() => {
    if (frame.current !== undefined && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(frame.current);
    frame.current = undefined;
    latest.current = undefined;
  }, []);
  useEffect(() => cancelFrame, [cancelFrame]);
  const onPointerMove = (e: PointerEvent<SVGSVGElement>) => {
    setStepping(false);
    if (typeof requestAnimationFrame === 'undefined') return pick(e.clientX, e.currentTarget);
    latest.current = { x: e.clientX, target: e.currentTarget };
    if (frame.current !== undefined) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      const l = latest.current;
      latest.current = undefined;
      if (l) pickRef.current(l.x, l.target);
    });
  };

  if (!geo) return <div className="plan-empty-chart subtle">No speed profile for this route.</div>;

  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    const stepPts = Math.max(1, Math.round(profile.length / 100));
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const cur = hover ?? (e.key === 'ArrowRight' ? -stepPts : profile.length - 1 + stepPts);
      setStepping(true);
      setHover(Math.min(profile.length - 1, Math.max(0, cur + (e.key === 'ArrowRight' ? stepPts : -stepPts))));
    } else if (e.key === 'Escape') setHover(undefined);
    else if (e.key === 'Enter' && hp && onCueClick) {
      const near = ticks.reduce<DrivingCue | undefined>(
        (best, c) => (!best || Math.abs(c.atDistanceM - hp.distanceM) < Math.abs(best.atDistanceM - hp.distanceM) ? c : best),
        undefined,
      );
      if (near) onCueClick(near.id);
    }
  };

  return (
    <div className="profile-chart" ref={ref}>
      <div className="profile-head">
        {/* Announced only while stepping with the keys: following a pointer would flood a screen reader. */}
        <div className="profile-readout" role={stepping && hover !== undefined ? 'status' : undefined}>
          <strong>
            Mile {metersToMiles(here.distanceM).toFixed(1)}: {MODE_META[here.mode].label}
          </strong>
          <span>
            <span className="line-key speed" aria-hidden /> {Math.round(msToMph(here.speedMs))} mph
          </span>
          {here.limitMs !== undefined && (
            <span>
              <span className="line-key limit" aria-hidden /> Limit {Math.round(msToMph(here.limitMs))}
            </span>
          )}
          {here.elevationM !== undefined && (
            <span>
              <span className="area-key" aria-hidden /> {Math.round(metersToFeet(here.elevationM)).toLocaleString('en-US')} ft
            </span>
          )}
        </div>
        <ul className="profile-totals" aria-label="Miles by what you do">
          {totals.map((t) => (
            <li key={t.mode}>
              <span className="mode-key" style={{ background: modeColor(t.mode) }} aria-hidden />
              {MODE_META[t.mode].label} <span className="muted">{t.text}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className="profile-svg-wrap">
        <svg
          ref={svgRef}
          width={width}
          height={geo.height}
          viewBox={`0 0 ${width} ${geo.height}`}
          role="img"
          aria-labelledby={titleId}
          tabIndex={0}
          onPointerDown={onPointerMove}
          onPointerMove={onPointerMove}
          onPointerLeave={() => {
            cancelFrame();
            setHover(undefined);
          }}
          onKeyDown={onKey}
          onBlur={() => {
            cancelFrame();
            setHover(undefined);
          }}
          className="profile-svg"
        >
          <title id={titleId}>
            Planned speed and elevation over {metersToMiles(geo.total).toFixed(1)} miles. Use the arrow keys to read values; the table
            below has the same data.
          </title>
          <ChartStatic geo={geo} ticks={ticks} activeCueId={activeCueId} onCueClick={onCueClick} highlight={highlight} />

          {hp && <Crosshair geo={geo} hp={hp} />}
        </svg>

      </div>

      <details className="profile-table" onToggle={(e) => setTableOpen(e.currentTarget.open)}>
        <summary>Show the profile as a table</summary>
        {/* Built only while open: a long route's table is hundreds of rows re-rendered on every re-plan. */}
        {tableThere && <ProfileTable profile={profile} />}
      </details>
      <span className="sr-only">
        {ticks.length} cues: {Object.entries(countKinds(ticks)).map(([k, n]) => `${n} ${CUE_META[k as keyof typeof CUE_META].label.toLowerCase()}`).join(', ')}.
      </span>
    </div>
  );
}

interface Geo {
  total: number;
  plotW: number;
  x: (d: number) => number;
  ys: (mph: number) => number;
  ye: (m: number) => number;
  yMax: number;
  yTicks: number[];
  xTicks: number[];
  speedPath: string;
  limitPath: string;
  elevLine: string;
  elevArea: string;
  bands: Array<{ mode: SpeedMode; x0: number; x1: number; d0: number; d1: number }>;
  stripY: number;
  base: number;
  axisY: number;
  height: number;
  hasElev: boolean;
  eMinFt: number;
  eMaxFt: number;
}

/** The chart's lines at evenly spaced columns, for moving from one road's shape to the next. */
function toMorphGeo(geo: Geo, profile: readonly SpeedProfilePoint[]): MorphGeo {
  return {
    speedPath: geo.speedPath,
    limitPath: geo.limitPath,
    elevArea: geo.elevArea,
    left: M.left,
    plotW: geo.plotW,
    base: geo.base,
    stripY: geo.stripY,
    stripH: STRIP_H,
    bands: geo.bands.map((b) => ({ x0: b.x0, x1: b.x1, color: modeColor(b.mode) })),
    sample: (n) => {
      const out: Required<Lines> = { speed: [], limit: [], hills: [] };
      const first = profile.find((p) => p.limitMs !== undefined)?.limitMs;
      let limit = first ?? 0;
      for (let c = 0, i = 0; c < n; c++) {
        const d = (c / (n - 1)) * geo.total;
        while (i < profile.length - 2 && profile[i + 1].distanceM <= d) i++;
        const a = profile[i];
        const b = profile[i + 1];
        const f = Math.min(1, Math.max(0, (d - a.distanceM) / (b.distanceM - a.distanceM || 1)));
        limit = a.limitMs ?? limit;
        out.speed.push(geo.ys(msToMph(a.speedMs + (b.speedMs - a.speedMs) * f)));
        out.limit.push(geo.ys(Math.round(msToMph(limit))));
        out.hills.push(a.elevationM === undefined ? geo.base : geo.ye(a.elevationM + ((b.elevationM ?? a.elevationM) - a.elevationM) * f));
      }
      return { speed: out.speed, limit: first === undefined ? undefined : out.limit, hills: geo.hasElev ? out.hills : undefined };
    },
  };
}

/**
 * Everything in the SVG that does not change on hover (grid, paths, bands, elevation, axis, cue ticks).
 * Memoized so pointer moves only re-render the crosshair and readout.
 */
const ChartStatic = memo(function ChartStatic({
  geo,
  ticks,
  activeCueId,
  onCueClick,
  highlight,
}: {
  geo: Geo;
  ticks: DrivingCue[];
  highlight?: readonly DistanceSpan[];
  activeCueId?: string;
  onCueClick?: (cueId: string) => void;
}) {
  return (
    <>
      {highlight?.map((h) => {
        const x0 = geo.x(h.startM);
        return <rect key={h.startM} x={x0} y={M.top} width={Math.max(3, geo.x(Math.min(geo.total, h.endM)) - x0)} height={geo.axisY - M.top} className="tip-band" />;
      })}
      {geo.hasElev && <path d={geo.elevArea} className="elev-area" />}

      {/* Speed grid & axis */}
      <g className="chart-axes">
      {geo.yTicks.map((t) => (
        <g key={t}>
          <line x1={M.left} x2={M.left + geo.plotW} y1={geo.ys(t)} y2={geo.ys(t)} className="grid" />
          <text x={M.left - 6} y={geo.ys(t) + 4} className="tick" textAnchor="end">
            {t}
          </text>
        </g>
      ))}
      <text x={M.left - 6} y={geo.axisY + 14} className="axis-label" textAnchor="end">
        mph
      </text>
      </g>
      <path d={geo.limitPath} className="limit-line" />
      <path d={geo.speedPath} className="speed-line" />

      {/* Mode bands with 2 px surface gaps, over the last road's while those are swept away (see profileMorph.ts) */}
      <g className="mode-bands-old" />
      <g className="mode-bands">
      {geo.bands.map((b, i) => {
        const w = b.x1 - b.x0;
        const gap = w > 5 ? 1 : 0;
        return (
          <rect
            key={i}
            x={b.x0 + gap}
            y={geo.stripY}
            width={Math.max(1, w - 2 * gap)}
            height={STRIP_H}
            rx={3}
            style={{ fill: modeColor(b.mode) }}
          />
        );
      })}
      </g>

      {/* Height labels, on the side away from the speeds */}
      {geo.hasElev && (
        <>
          <text x={M.left + geo.plotW + 8} y={geo.base - (geo.base - M.top) * ELEV_SHARE} className="tick">
            {(Math.round(geo.eMaxFt / 10) * 10).toLocaleString('en-US')} ft
          </text>
          <text x={M.left + geo.plotW + 8} y={geo.base - 2} className="tick">
            {(Math.round(geo.eMinFt / 10) * 10).toLocaleString('en-US')} ft
          </text>
        </>
      )}

      {/* Distance axis */}
      {geo.xTicks.map((mi) => {
        const px = geo.x(mi * 1609.344);
        return (
          <text key={mi} x={px} y={geo.axisY + 14} className="tick" textAnchor={mi === 0 ? 'start' : 'middle'}>
            {mi === 0 ? '0 mi' : Number.isInteger(mi) ? mi : mi.toFixed(2).replace(/0$/, '')}
          </text>
        );
      })}

      {/* Cue ticks */}
      <CueTicks ticks={ticks} total={geo.total} plotW={geo.plotW} y={geo.axisY + AXIS_H} activeCueId={activeCueId} onCueClick={onCueClick} />
    </>
  );
});

const Crosshair = memo(function Crosshair({ geo, hp }: { geo: Geo; hp: SpeedProfilePoint }) {
  const left = geo.x(hp.distanceM);
  return (
    <g pointerEvents="none">
      <line x1={left} x2={left} y1={M.top} y2={geo.axisY} className="crosshair" />
      <circle cx={left} cy={geo.ys(msToMph(hp.speedMs))} r={5} className="crosshair-dot" />
      <circle cx={left} cy={geo.stripY + STRIP_H / 2} r={9} className="crosshair-handle" style={{ stroke: modeColor(hp.mode) }} />
    </g>
  );
});

const tickPath = (px: number, y: number, big: boolean) =>
  `M${px.toFixed(1)},${y}L${(px + (big ? 6 : 4)).toFixed(1)},${y + (big ? 12 : 8)}L${(px - (big ? 6 : 4)).toFixed(1)},${y + (big ? 12 : 8)}Z`;

/**
 * Cue ticks under the axis: one path per cue kind (not one element per cue: a long route has
 * 1,000+ cues) and one hit area that picks the nearest tick. Memoized on the tick positions,
 * so a re-plan that keeps the cues in place does not touch it.
 */
const CueTicks = memo(
  function CueTicks({
    ticks,
    total,
    plotW,
    y,
    activeCueId,
    onCueClick,
  }: {
    ticks: DrivingCue[];
    total: number;
    plotW: number;
    y: number;
    activeCueId?: string;
    onCueClick?: (cueId: string) => void;
  }) {
    const x = (d: number) => M.left + (d / total) * plotW;
    const byKind = new Map<CueKind, string>();
    let active: DrivingCue | undefined;
    for (const c of ticks) {
      if (c.id === activeCueId) {
        active = c;
        continue;
      }
      byKind.set(c.kind, (byKind.get(c.kind) ?? '') + tickPath(x(c.atDistanceM), y, false));
    }
    const onClick = (e: MouseEvent<SVGRectElement>) => {
      if (!onCueClick || ticks.length === 0) return;
      // The hit area spans the plot plus 6 px each side; map the click back to plot distance.
      const rect = e.currentTarget.getBoundingClientRect();
      const hitW = plotW + 12;
      const scale = rect.width > 0 ? hitW / rect.width : 1;
      const d = (((e.clientX - rect.left) * scale - 6) / plotW) * total;
      let best = ticks[0];
      for (const c of ticks) if (Math.abs(c.atDistanceM - d) < Math.abs(best.atDistanceM - d)) best = c;
      // Only a click near a tick (within ~8 px) counts.
      if ((Math.abs(best.atDistanceM - d) / total) * plotW <= 8) onCueClick(best.id);
    };
    return (
      <g className="cue-ticks">
        {[...byKind].map(([kind, d]) => (
          <path key={kind} d={d} fill="currentColor" style={{ color: cueColor(kind) }} className="cue-tick-marks" />
        ))}
        {active && <path d={tickPath(x(active.atDistanceM), y, true)} fill="currentColor" style={{ color: cueColor(active.kind) }} className="cue-tick-active" />}
        <rect x={M.left - 6} y={y - 2} width={plotW + 12} height={TICK_ROW} fill="transparent" className="cue-tick-hit" onClick={onClick} />
      </g>
    );
  },
  (a, b) =>
    a.total === b.total &&
    a.plotW === b.plotW &&
    a.y === b.y &&
    a.activeCueId === b.activeCueId &&
    a.onCueClick === b.onCueClick &&
    a.ticks.length === b.ticks.length &&
    a.ticks.every((t, i) => t.id === b.ticks[i].id && t.kind === b.ticks[i].kind && t.atDistanceM === b.ticks[i].atDistanceM),
);

function countKinds(cues: DrivingCue[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of cues) out[c.kind] = (out[c.kind] ?? 0) + 1;
  return out;
}

function ProfileTable({ profile }: { profile: SpeedProfilePoint[] }) {
  const rows = useMemo(() => {
    const total = profile[profile.length - 1]?.distanceM ?? 0;
    const stepM = Math.max(402.336, Math.ceil(metersToMiles(total) / 40) * 1609.344 * 0.5);
    const out: SpeedProfilePoint[] = [];
    let next = 0;
    for (const p of profile) {
      if (p.distanceM >= next) {
        out.push(p);
        next += stepM;
      }
    }
    if (out[out.length - 1] !== profile[profile.length - 1]) out.push(profile[profile.length - 1]);
    return out;
  }, [profile]);
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Mile</th>
            <th scope="col">Planned</th>
            <th scope="col">Limit</th>
            <th scope="col">Mode</th>
            <th scope="col">Elevation</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.distanceM}>
              <td>{metersToMiles(p.distanceM).toFixed(1)}</td>
              <td>{Math.round(msToMph(p.speedMs))} mph</td>
              <td>{p.limitMs !== undefined ? `${Math.round(msToMph(p.limitMs))} mph` : '—'}</td>
              <td>{MODE_META[p.mode].label}</td>
              <td>{p.elevationM !== undefined ? `${Math.round(metersToFeet(p.elevationM)).toLocaleString('en-US')} ft` : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
