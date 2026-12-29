/**
 * Marker icons, glyphs, and labels shared by RouteMap, markers, and the map legend.
 */
import L from 'leaflet';
import type { ScenicKind } from '../../shared/roadTiles';
import type { CueKind, TrafficControlKind, TrafficSeverity, Waypoint } from '../../shared/types';

export const CUE_GLYPH: Record<CueKind, string> = {
  accelerate: '↑',
  cruise: '→',
  coast: '≈',
  brake: '↓',
  stop: '■',
  'hill-climb': '▲',
  'hill-descent': '▼',
  traffic: '!',
  fun: '★',
  info: 'i',
};

export const CUE_NAME: Record<CueKind, string> = {
  accelerate: 'Accelerate',
  cruise: 'Cruise',
  coast: 'Coast',
  brake: 'Brake',
  stop: 'Stop',
  'hill-climb': 'Climb',
  'hill-descent': 'Descent',
  traffic: 'Traffic',
  fun: 'Fun',
  info: 'Info',
};

export const SEVERITY_NAME: Record<TrafficSeverity, string> = {
  slow: 'Slow',
  queuing: 'Queuing',
  stationary: 'Stop-and-go',
  closed: 'Closed',
  roadwork: 'Roadwork',
  unknown: 'Traffic',
};

export const CONTROL_NAME: Record<TrafficControlKind, string> = {
  signal: 'Traffic light',
  'stop-sign': 'Stop sign',
  'all-way-stop': '4-way stop',
  yield: 'Yield sign',
  'pedestrian-signal': 'Pedestrian light',
};

const iconCache = new Map<string, L.DivIcon>();
export function divIcon(key: string, html: string, w: number, h = w): L.DivIcon {
  // Never harder to hit than 24 px: the drawing is centered in it.
  const width = Math.max(24, w);
  const height = Math.max(24, h);
  let icon = iconCache.get(key);
  if (!icon) {
    icon = L.divIcon({
      className: 'rm-icon',
      html,
      iconSize: [width, height],
      iconAnchor: [width / 2, height / 2],
      popupAnchor: [0, -height / 2],
      tooltipAnchor: [width / 2, 0],
    });
    iconCache.set(key, icon);
  }
  return icon;
}

function controlSvg(kind: TrafficControlKind, small = false): string {
  const s = small ? 14 : 20;
  switch (kind) {
    case 'signal':
      return `<svg viewBox="0 0 18 24" width="${small ? 12 : 16}" height="${small ? 16 : 22}" aria-hidden="true"><rect x="3" y="1" width="12" height="22" rx="4" class="rm-svg-housing"/><circle cx="9" cy="6" r="2.6" class="rm-svg-red"/><circle cx="9" cy="12" r="2.6" class="rm-svg-amber"/><circle cx="9" cy="18" r="2.6" class="rm-svg-green"/></svg>`;
    case 'stop-sign':
    case 'all-way-stop':
      return `<svg viewBox="0 0 24 24" width="${s}" height="${s}" aria-hidden="true"><polygon points="7.4,1.5 16.6,1.5 22.5,7.4 22.5,16.6 16.6,22.5 7.4,22.5 1.5,16.6 1.5,7.4" class="rm-svg-stop"/><text x="12" y="14.2" text-anchor="middle" class="rm-svg-stop-text">STOP</text></svg>`;
    case 'yield':
      return `<svg viewBox="0 0 24 24" width="${s}" height="${s}" aria-hidden="true"><polygon points="2,3 22,3 12,21" class="rm-svg-yield"/><polygon points="6.2,5.5 17.8,5.5 12,16.5" class="rm-svg-yield-inner"/></svg>`;
    case 'pedestrian-signal':
      return `<svg viewBox="0 0 22 22" width="${s}" height="${s}" aria-hidden="true"><rect x="2" y="2" width="18" height="18" rx="4" class="rm-svg-ped-bg"/><circle cx="11" cy="7" r="1.8" class="rm-svg-ped-fg"/><path d="M11 9.5v4.2m0 0-2.5 3.3M11 13.7l2.5 3.3M8 11.4h6" class="rm-svg-ped-stroke"/></svg>`;
  }
}

export function controlIcon(kind: TrafficControlKind, custom: boolean): L.DivIcon {
  const customCls = custom ? ' is-custom' : '';
  const tag = kind === 'all-way-stop' ? '<span class="rm-ctrl-4way">4-way</span>' : '';
  const w = kind === 'all-way-stop' ? 30 : 22;
  const h = kind === 'all-way-stop' ? 30 : kind === 'signal' ? 24 : 22;
  return divIcon(
    `ctrl-${kind}-${custom}`,
    `<span class="rm-ctrl rm-ctrl--${kind}${customCls}" aria-hidden="true">${controlSvg(kind)}${tag}</span>`,
    w,
    h,
  );
}

export const cueIcon = (kind: CueKind, active: boolean) =>
  divIcon(
    `cue-${kind}-${active}`,
    `<span class="rm-cue rm-cue--${kind}${active ? ' is-active' : ''}" aria-hidden="true">${CUE_GLYPH[kind]}</span>`,
    active ? 34 : 26,
  );

function scenicSvg(kind: ScenicKind): string {
  switch (kind) {
    case 'viewpoint':
      return '<svg viewBox="0 0 18 18" width="14" height="14" aria-hidden="true"><path d="M2 13 7 6l3.5 4.5L13 7.5 16 13Z" class="rm-svg-scenic-fill"/></svg>';
    case 'waterfall':
      return '<svg viewBox="0 0 18 18" width="14" height="14" aria-hidden="true"><path d="M9 2.5C6.5 6.5 5 8.8 5 11a4 4 0 0 0 8 0c0-2.2-1.5-4.5-4-8.5Z" class="rm-svg-scenic-fill"/></svg>';
    case 'park':
      return '<svg viewBox="0 0 18 18" width="14" height="14" aria-hidden="true"><path d="M9 2 4.5 9h2.2L4 13.5h4V16h2v-2.5h4L11.3 9h2.2Z" class="rm-svg-scenic-fill"/></svg>';
    case 'picnic':
      return '<svg viewBox="0 0 18 18" width="14" height="14" aria-hidden="true"><path d="M3 6h12v1.8h-2.5L14 13h-2l-1-3.5H7L6 13H4l1.5-5.2H3Z" class="rm-svg-scenic-fill"/></svg>';
  }
}

export const scenicIcon = (kind: ScenicKind) =>
  divIcon(
    `scenic-${kind}`,
    `<span class="rm-scenic rm-scenic--${kind}" aria-hidden="true">${scenicSvg(kind)}</span>`,
    24,
  );

export function pinIcon(kind: Waypoint['kind'], text: string, outside: boolean): L.DivIcon {
  const safe = text.replace(/[^0-9A-Za-z▶⚑]/g, '');
  return divIcon(
    `pin-${kind}-${safe}-${outside}`,
    `<span class="rm-pin rm-pin--${kind}${outside ? ' is-outside' : ''}" aria-hidden="true"><span>${safe}</span></span>`,
    30,
  );
}
