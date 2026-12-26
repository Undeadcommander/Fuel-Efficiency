/**
 * The driving style as a gauge, one section per level. For the pointer only: the slider under it is what the keyboard
 * and screen readers use, so this never takes focus (and never gets a focus outline around it).
 */
import type { PointerEventHandler } from 'react';
import { EFFICIENCY_LEVELS } from '../shared/style';
import './StyleGauge.css';

const N = EFFICIENCY_LEVELS.length;
const STEP = 180 / N;
const VIEW = { x: 14, y: 4, w: 212, h: 118 };
const HUB = { x: 120, y: 112 };
const RADIUS = 92;
const GAP = 1.6;

const at = (deg: number) => {
  const a = (deg * Math.PI) / 180;
  return `${(HUB.x + RADIUS * Math.cos(a)).toFixed(1)} ${(HUB.y - RADIUS * Math.sin(a)).toFixed(1)}`;
};
const ARCS = EFFICIENCY_LEVELS.map((_, i) => `M${at(180 - i * STEP - GAP)}A${RADIUS} ${RADIUS} 0 0 1 ${at(180 - (i + 1) * STEP + GAP)}`);

/** The section under a point of the gauge's box. */
export function gaugeStop(rect: DOMRect, clientX: number, clientY: number): number {
  const scale = VIEW.w / rect.width;
  const x = (clientX - rect.left) * scale + VIEW.x - HUB.x;
  const y = Math.max(0, HUB.y - ((clientY - rect.top) * scale + VIEW.y));
  return Math.min(N - 1, Math.max(0, Math.floor((180 - (Math.atan2(y, x) * 180) / Math.PI) / STEP)));
}

export interface StyleGaugeProps {
  stop: number;
  /** Makes it draggable, given which stop a point of it is. */
  drag: (stopAt: typeof gaugeStop) => Partial<Record<'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel', PointerEventHandler<Element>>>;
}

export function StyleGauge({ stop, drag }: StyleGaugeProps) {
  return (
    <svg className="style-gauge" viewBox={`${VIEW.x} ${VIEW.y} ${VIEW.w} ${VIEW.h}`} aria-hidden focusable="false" {...drag(gaugeStop)}>
      {ARCS.map((d, i) => (
        <path key={d} d={d} className={i === stop ? 'is-on' : undefined} style={{ stroke: `var(--style-${i + 1})` }} />
      ))}
      <g className="style-gauge-needle" style={{ transform: `rotate(${(stop - (N - 1) / 2) * STEP}deg)` }}>
        <polygon points="116.5,112 120,38 123.5,112" />
      </g>
      <circle cx={HUB.x} cy={HUB.y} r={8} />
    </svg>
  );
}
