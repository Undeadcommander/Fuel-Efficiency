/** WORKSTREAM C: labels, glyphs and color tokens for cue kinds and speed modes. */
import type { CueKind, SpeedMode } from '../../shared/types';

export const CUE_META: Record<CueKind, { label: string; glyph: string }> = {
  accelerate: { label: 'Accelerate', glyph: '▲' },
  cruise: { label: 'Cruise', glyph: '▬' },
  coast: { label: 'Coast', glyph: '↘' },
  brake: { label: 'Brake', glyph: '▼' },
  stop: { label: 'Stop', glyph: '■' },
  'hill-climb': { label: 'Climb', glyph: '◢' },
  'hill-descent': { label: 'Descent', glyph: '◣' },
  traffic: { label: 'Traffic', glyph: '≋' },
  fun: { label: 'Fun', glyph: '★' },
  info: { label: 'Info', glyph: 'i' },
};

/** Legend/filter order. 'info' (neutral gray) separates traffic from fun so no two warm hues sit adjacent. */
export const CUE_ORDER: CueKind[] = ['accelerate', 'cruise', 'coast', 'brake', 'stop', 'hill-climb', 'hill-descent', 'traffic', 'info', 'fun'];

/** Speed modes reuse the cue palette so bands, markers and list agree. */
export const MODE_META: Record<SpeedMode, { label: string; glyph: string; token: string }> = {
  accelerate: { label: 'Accelerate', glyph: '▲', token: '--cue-accelerate' },
  cruise: { label: 'Cruise', glyph: '▬', token: '--cue-cruise' },
  coast: { label: 'Coast', glyph: '↘', token: '--cue-coast' },
  brake: { label: 'Brake', glyph: '▼', token: '--cue-brake' },
  stopped: { label: 'Stopped', glyph: '■', token: '--cue-stop' },
};

export const MODE_ORDER: SpeedMode[] = ['accelerate', 'cruise', 'coast', 'brake', 'stopped'];

export const cueColor = (kind: CueKind) => `var(--cue-${kind})`;
export const modeColor = (mode: SpeedMode) => `var(${MODE_META[mode].token})`;
