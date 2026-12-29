/**
 * Collapsible map legend (moved out of RouteMap.tsx).
 * Open/closed state stays in RouteMap so hiding the legend with `showLegend={false}` does not reset it.
 */
import type { CueKind, TrafficControlKind, TrafficSeverity } from '../../shared/types';
import { CONTROL_NAME, CUE_GLYPH, CUE_NAME, SEVERITY_NAME } from './mapIcons';
import type { RouteHazard } from './mapShared';

interface MapLegendProps {
  open: boolean;
  onToggle: (open: boolean) => void;
  hasSelected: boolean;
  hasAlternatives: boolean;
  canSelectRoute: boolean;
  hasGuidePath: boolean;
  hazards: readonly RouteHazard[];
  severities: readonly TrafficSeverity[];
  simulatedTraffic: boolean;
  controlKinds: readonly TrafficControlKind[];
  cueKinds: readonly CueKind[];
  hasScenicStops: boolean;
}

export function MapLegend({
  open,
  onToggle,
  hasSelected,
  hasAlternatives,
  canSelectRoute,
  hasGuidePath,
  hazards,
  severities,
  simulatedTraffic,
  controlKinds,
  cueKinds,
  hasScenicStops,
}: MapLegendProps) {
  return (
    <details className="rm-legend" open={open} onToggle={(e) => onToggle(e.currentTarget.open)}>
      <summary>Legend</summary>
      <ul>
        {hasSelected && (
          <li>
            <span className="rm-sw rm-sw--selected" aria-hidden /> Selected route
          </li>
        )}
        {hasAlternatives && (
          <li>
            <span className="rm-sw rm-sw--alt" aria-hidden /> Alternative{canSelectRoute ? ' (click to pick)' : ''}
          </li>
        )}
        {hasGuidePath && (
          <li>
            <span className="rm-sw rm-sw--guide" aria-hidden /> Your imported path
          </li>
        )}
        {hazards.some((h) => h.severity === 'danger') && (
          <li>
            <span className="rm-sw rm-sw--hazard rm-hazard--danger" aria-hidden /> Risky stretch
          </li>
        )}
        {hazards.some((h) => h.severity === 'caution') && (
          <li>
            <span className="rm-sw rm-sw--hazard rm-hazard--caution" aria-hidden /> Take care here
          </li>
        )}
        {severities.map((s) => (
          <li key={s}>
            <span className={`rm-sw rm-sw--traffic rm-traffic--${s}`} aria-hidden /> {SEVERITY_NAME[s]}
            {simulatedTraffic ? ' (simulated)' : ''}
          </li>
        ))}
        {controlKinds.map((k) => (
          <li key={k}>
            <span className={`rm-ctrl rm-ctrl--${k} rm-ctrl--legend`} aria-hidden>
              <ControlLegendSvg kind={k} />
            </span>{' '}
            {CONTROL_NAME[k]}
          </li>
        ))}
        {cueKinds.map((k) => (
          <li key={k}>
            <span className={`rm-cue rm-cue--${k} rm-cue--legend`} aria-hidden>
              {CUE_GLYPH[k]}
            </span>{' '}
            {CUE_NAME[k]}
          </li>
        ))}
        {hasScenicStops && (
          <li>
            <span className="rm-scenic rm-scenic--viewpoint rm-scenic--legend" aria-hidden>
              <svg viewBox="0 0 18 18" width="12" height="12" aria-hidden>
                <path d="M2 13 7 6l3.5 4.5L13 7.5 16 13Z" className="rm-svg-scenic-fill" />
              </svg>
            </span>{' '}
            Scenic stop
          </li>
        )}
      </ul>
    </details>
  );
}

function ControlLegendSvg({ kind }: { kind: TrafficControlKind }) {
  switch (kind) {
    case 'signal':
      return (
        <svg viewBox="0 0 18 24" width="11" height="15" aria-hidden>
          <rect x="3" y="1" width="12" height="22" rx="4" className="rm-svg-housing" />
          <circle cx="9" cy="6" r="2.6" className="rm-svg-red" />
          <circle cx="9" cy="12" r="2.6" className="rm-svg-amber" />
          <circle cx="9" cy="18" r="2.6" className="rm-svg-green" />
        </svg>
      );
    case 'stop-sign':
    case 'all-way-stop':
      return (
        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden>
          <polygon points="7.4,1.5 16.6,1.5 22.5,7.4 22.5,16.6 16.6,22.5 7.4,22.5 1.5,16.6 1.5,7.4" className="rm-svg-stop" />
          {kind === 'all-way-stop' && (
            <text x="12" y="15.2" textAnchor="middle" className="rm-svg-stop-text" style={{ fontSize: '10px' }}>
              4
            </text>
          )}
        </svg>
      );
    case 'yield':
      return (
        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden>
          <polygon points="2,3 22,3 12,21" className="rm-svg-yield" />
        </svg>
      );
    case 'pedestrian-signal':
      return (
        <svg viewBox="0 0 22 22" width="14" height="14" aria-hidden>
          <rect x="2" y="2" width="18" height="18" rx="4" className="rm-svg-ped-bg" />
          <circle cx="11" cy="7" r="2" className="rm-svg-ped-fg" />
        </svg>
      );
  }
}
