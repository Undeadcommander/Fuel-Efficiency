/** WORKSTREAM C: small monochrome SVG glyphs for control cues (inherit currentColor inside .cue-dot). */
import type { TrafficControlKind } from '../../shared/types';

export function ControlGlyph({ kind }: { kind: TrafficControlKind }) {
  switch (kind) {
    case 'signal':
      return (
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden>
          <rect x="4.5" y="1.5" width="7" height="13" rx="2" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="8" cy="4.7" r="1.2" fill="currentColor" />
          <circle cx="8" cy="8" r="1.2" fill="currentColor" opacity="0.55" />
          <circle cx="8" cy="11.3" r="1.2" fill="currentColor" opacity="0.55" />
        </svg>
      );
    case 'stop-sign':
    case 'all-way-stop':
      return (
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden>
          <polygon
            points="5.3,1.5 10.7,1.5 14.5,5.3 14.5,10.7 10.7,14.5 5.3,14.5 1.5,10.7 1.5,5.3"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          {kind === 'all-way-stop' ? (
            <text x="8" y="10.4" textAnchor="middle" fontSize="6.5" fontWeight="800" fill="currentColor">
              4
            </text>
          ) : (
            <rect x="4.5" y="7.1" width="7" height="1.8" rx="0.6" fill="currentColor" />
          )}
        </svg>
      );
    case 'yield':
      return (
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden>
          <polygon points="2,3 14,3 8,13.5" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
        </svg>
      );
    case 'pedestrian-signal':
      return (
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden>
          <rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="8" cy="5.5" r="1.2" fill="currentColor" />
          <path d="M8 7.2v3m0 0-1.8 2.3M8 10.2l1.8 2.3M6 8.5h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );
  }
}
