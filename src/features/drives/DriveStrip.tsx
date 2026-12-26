/**
 * The strip under the map on Go for a drive: the shape of the land along the picked drive, with bars for its best
 * stretches (twisty, sweeping, up or down). Pointing at it moves a dot along the drive on the map.
 */
import { memo, useEffect, useMemo, useRef, type PointerEvent, type ReactNode } from 'react';
import type { DistanceCursor } from '../../shared/distanceCursor';
import type { DriveHighlight, DriveHighlightKind, LatLng, SpiritedDrive } from '../../shared/types';
import { formatMiles, metersToFeet, metersToMiles } from '../../shared/units';
import { shapeAndStart } from './driveFormat';

const ROWS: ReadonlyArray<{ id: string; label: string; kinds: readonly DriveHighlightKind[] }> = [
  { id: 'twisty', label: 'Twisty', kinds: ['twisty'] },
  { id: 'sweepers', label: 'Sweepers', kinds: ['sweepers'] },
  { id: 'hills', label: 'Up or down', kinds: ['climb', 'descent'] },
  { id: 'open', label: 'Open road', kinds: ['open-road'] },
];
const W = 1000;
const H = 60;

/** The elevation outline as an SVG path in a W x H box, or undefined when the heights are unknown. */
function elevationPath(drive: SpiritedDrive): { d: string; minM: number; maxM: number } | undefined {
  const pts = drive.route.points.filter((p) => p.elevationM !== undefined);
  const total = drive.route.points[drive.route.points.length - 1]?.distanceM ?? 0;
  if (!drive.character.elevationKnown || pts.length < 2 || total <= 0) return undefined;
  let minM = Infinity;
  let maxM = -Infinity;
  for (const p of pts) {
    minM = Math.min(minM, p.elevationM!);
    maxM = Math.max(maxM, p.elevationM!);
  }
  // At least 60 m of height, so a flat drive doesn't look like the Alps.
  const range = Math.max(60, maxM - minM);
  const stride = Math.max(1, Math.floor(pts.length / 500));
  let d = `M0,${H}`;
  pts.forEach((p, i) => {
    if (i % stride && i !== pts.length - 1) return;
    d += `L${((p.distanceM / total) * W).toFixed(1)},${(H - 8 - ((p.elevationM! - minM) / range) * (H - 10)).toFixed(1)}`;
  });
  return { d: `${d}L${W},${H}Z`, minM, maxM };
}

const feet = (m: number) => `${Math.round(metersToFeet(m)).toLocaleString('en-US')} ft`;

export const DriveStrip = memo(function DriveStrip({ drive, origin, cursor, tab }: { drive: SpiritedDrive; origin?: LatLng; cursor: DistanceCursor; tab?: ReactNode }) {
  const land = useMemo(() => elevationPath(drive), [drive]);
  const total = drive.route.points[drive.route.points.length - 1]?.distanceM || drive.route.lengthM || 1;
  const rows = ROWS.map((r) => ({ ...r, bars: drive.highlights.filter((h) => r.kinds.includes(h.kind)) })).filter((r) => r.bars.length);
  // "CA-9 N & CA-35 S loop" already says it is a loop.
  const shape = shapeAndStart(drive, origin);
  const where = / loop$/i.test(drive.name) ? shape.replace(/^Loop(, s)?/, (_, starts) => (starts ? 'S' : '')) : shape;
  // One update per frame, with the latest position: a mouse can report hundreds of moves a second.
  const frame = useRef<number | undefined>(undefined);
  const latest = useRef<{ x: number; el: HTMLElement } | undefined>(undefined);
  const cancel = () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
  };
  useEffect(() => cancel, []);
  const point = (e: PointerEvent<HTMLElement>) => {
    latest.current = { x: e.clientX, el: e.currentTarget };
    frame.current ??= requestAnimationFrame(() => {
      frame.current = undefined;
      const { x, el } = latest.current!;
      const box = el.getBoundingClientRect();
      if (box.width > 0) cursor.set(Math.min(1, Math.max(0, (x - box.left) / box.width)) * total);
    });
  };
  const leave = () => {
    cancel();
    cursor.set(undefined);
  };
  const track = { onPointerMove: point, onPointerDown: point, onPointerLeave: leave };
  const barText = (h: DriveHighlight) => `${h.description}, mile ${metersToMiles(h.startDistanceM).toFixed(1)} to ${metersToMiles(h.endDistanceM).toFixed(1)}`;

  return (
    <section className="ws-strip ds" aria-labelledby="ds-title">
      {tab}
      <div className="ds-head ds-in" key={`${drive.id}-head`}>
        <h2 id="ds-title">{drive.name}</h2>
        {where && <p>{where}</p>}
      </div>
      <div className="ds-chart ds-in" key={drive.id}>
        {land && (
          <>
            <span className="ds-label ds-label--land">Elevation</span>
            <div className="ds-track" {...track}>
              <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Elevation from ${feet(land.minM)} to ${feet(land.maxM)}`}>
                <path d={land.d} />
              </svg>
            </div>
          </>
        )}
        {rows.map((r) => (
          <div key={r.id} className="ds-row">
            <span className="ds-label">{r.label}</span>
            <ul className="ds-track ds-bars" {...track}>
              {r.bars.map((h) => (
                <li
                  key={`${h.kind}-${h.startDistanceM}`}
                  className={`ds-bar ds-bar--${r.id}`}
                  style={{ left: `${(h.startDistanceM / total) * 100}%`, width: `${Math.max(0.6, ((h.endDistanceM - h.startDistanceM) / total) * 100)}%` }}
                  title={barText(h)}
                >
                  <span className="sr-only">{barText(h)}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
        <div className="ds-axis" aria-hidden>
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <span key={f}>{f === 0 ? '0 mi' : f === 1 ? formatMiles(total).replace(/ mi$/, '') : Math.round(metersToMiles(total * f))}</span>
          ))}
        </div>
      </div>
    </section>
  );
});
