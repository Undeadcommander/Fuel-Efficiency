/**
 * The screen as it was when the page was left, for a reload: public/opening-map/last-screen.js puts it back before the
 * first paint, as a picture made of the page's own elements, and it makes way here once the app under it shows the same.
 * Kept in this tab only (session storage), with the trip (`keepTripOnLeave` in the store), and only for an hour.
 */
import { trimDiscoveryCache } from './features/drives/discoveryCache';
import { shownMap, type MapView } from './features/map/mapDrawn';
import { appScript, bringingBack, onLeave, useAppStore } from './state/store';

const KEY = 'throttle-coach.last-screen.v1';
const POLL_MS = 60;
/** The real screen is up, but some of its map tiles don't come: long enough. */
const TILES_MS = 2500;
const FADE_MS = 160;

const page = document.documentElement;
const root = () => document.getElementById('root')!;

interface LastScreen {
  at: number;
  /** The app's script: its styles belong to it. */
  app: string;
  look: string;
  css: string[];
  /** The fonts in use: after a hard refresh they have to come first, or the text shows in another one. */
  fonts: string[];
  html: string;
  /** What the map showed: by itself it may show the trip from a little farther or nearer. */
  view?: MapView;
  /** It shows a finished plan. */
  planned: boolean;
}

/** The app's elements as HTML that shows the same without the app, and shares nothing with it (ids, radio groups). */
export function picture(from: Element): string {
  // In a document of its own, which loads nothing: here every image of the copy would be asked for while the page closes.
  const apart = document.implementation.createHTMLDocument('');
  const copy = apart.importNode(from, true);
  const was = [...from.querySelectorAll('*')];
  [...copy.querySelectorAll('*')].forEach((el, i) => {
    const real = was[i]!;
    if (real.scrollTop || real.scrollLeft) el.setAttribute('data-scroll', `${real.scrollTop},${real.scrollLeft}`);
    if (real instanceof HTMLInputElement) {
      el.toggleAttribute('checked', real.checked);
      if (real.type !== 'password') el.setAttribute('value', real.value);
    } else if (real instanceof HTMLTextAreaElement) el.textContent = real.value;
    else if (real instanceof HTMLOptionElement) el.toggleAttribute('selected', real.selected);
    const style = el.getAttribute('style');
    if (style) el.setAttribute('data-style', style);
    for (const name of ['style', 'name', 'for', 'autofocus']) el.removeAttribute(name);
    // The hills' shading is drawn, so there is no file to fetch again: it goes along, small.
    const shading = real instanceof HTMLCanvasElement && real.closest('.rm-relief') && smallCopy(real);
    if (shading) {
      const img = apart.createElement('img');
      for (const { name, value } of [...el.attributes]) img.setAttribute(name, value);
      img.src = shading;
      el.replaceWith(img);
    }
    if (el.tagName === 'IMG') el.setAttribute('decoding', 'sync');
  });
  for (const el of copy.querySelectorAll('script, iframe, canvas, dialog, [aria-modal="true"], [popover]')) el.remove();
  const html = copy.innerHTML;
  // Gradients and the like are found by id: those stay, under another name.
  const used = new Set([...html.matchAll(/(?:url\((?:&quot;|["'])?|href=")#([^)"'&]+)/g)].map((m) => m[1]!));
  for (const el of copy.querySelectorAll('[id]')) {
    if (used.has(el.id)) el.id = `last-${el.id}`;
    else el.removeAttribute('id');
  }
  return copy.innerHTML.replace(/(url\((?:&quot;|["'])?|href=")#(?=[^)"'&])/g, '$1#last-');
}

/** At half the size, which soft hills don't show, and only if it is in view: this holds up leaving the page. */
function smallCopy(canvas: HTMLCanvasElement): string | undefined {
  const { left, top, right, bottom } = canvas.getBoundingClientRect();
  if (!canvas.width || right <= 0 || bottom <= 0 || left >= window.innerWidth || top >= window.innerHeight) return undefined;
  const small = document.createElement('canvas');
  small.width = canvas.width / 2;
  small.height = canvas.height / 2;
  small.getContext('2d')?.drawImage(canvas, 0, 0, small.width, small.height);
  return small.toDataURL('image/webp', 0.6);
}

export function keepScreen(): void {
  if (page.classList.contains('last-screen')) return; // reloaded again before the app was there: it still holds
  const { step, plan } = useAppStore.getState();
  const app = appScript();
  try {
    window.sessionStorage.removeItem(KEY);
    if (!app) return;
    const last: LastScreen = {
      at: Date.now(),
      app,
      look: [window.innerWidth, window.innerHeight, window.matchMedia('(prefers-color-scheme: dark)').matches].join(),
      css: [...document.querySelectorAll('link[rel=stylesheet]')].map((l) => l.getAttribute('href')!),
      fonts: [...(document.fonts ?? [])].filter((f) => f.status === 'loaded').map((f) => `${f.style} ${f.weight.split(' ')[0]} 16px ${f.family}`),
      html: picture(root()),
      view: shownMap.current?.view(),
      planned: step === 'plan' && plan !== undefined,
    };
    const kept = JSON.stringify(last);
    try {
      window.sessionStorage.setItem(KEY, kept);
    } catch {
      trimDiscoveryCache();
      window.sessionStorage.setItem(KEY, kept);
    }
  } catch {
    // Storage blocked or full: the ordinary start.
  }
}

/** Takes the picture away once the app shows the same: the plan, with its map in place and nothing moving any more. */
export function watchLastScreen(): void {
  const box = document.getElementById('last-screen');
  if (!box) return page.classList.remove('last-screen', 'last-screen-on');
  let view: MapView | undefined;
  let planned = false;
  try {
    ({ view, planned } = JSON.parse(window.sessionStorage.getItem(KEY)!) as LastScreen);
  } catch {
    // The map then shows the whole trip.
  }
  const hadMap = box.querySelector('.leaflet-container') !== null;
  const hadHills = box.querySelector('.rm-relief img') !== null;
  let before = '';
  let upSince = 0;
  const timer = window.setInterval(() => {
    if (!box.isConnected) return window.clearInterval(timer); // the user did something
    const { step, plan, routes } = useAppStore.getState();
    // (Left while it was still planning: that goes on in the app, to be seen there.)
    const waiting = bringingBack.size > 0 || (planned && step === 'plan' && routes.status !== 'error' && (!plan || routes.status === 'loading'));
    if (waiting || (hadMap && !shownMap.current)) return;
    upSince ||= performance.now();
    const late = performance.now() - upSince > TILES_MS;
    const tiles = [...root().querySelectorAll<HTMLElement>('.leaflet-tile-pane .leaflet-tile')];
    const there = tiles.length > 0 && (!hadHills || tiles.some((t) => t.tagName === 'CANVAS')) && tiles.every(tileUp);
    const pane = root().querySelector<HTMLElement>('.leaflet-map-pane');
    const now = `${pane?.style.transform}|${tiles.length}|${root().querySelectorAll('*').length}`;
    const still = now === before && (!hadMap || there) && ((step === 'plan' && !planned) || (!root().querySelector('[aria-busy="true"]') && !moving()));
    before = now;
    if (!still && !late) return;
    if (view && !late) {
      shownMap.current?.show(view);
      view = undefined;
      before = '';
      return;
    }
    window.clearInterval(timer);
    putScrollBack(box);
    page.classList.remove('last-screen', 'last-screen-on');
    const gone = () => box.remove();
    if (typeof box.animate !== 'function') return gone();
    box.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FADE_MS, fill: 'forwards' }).onfinish = gone;
    window.setTimeout(gone, FADE_MS + 100);
  }, POLL_MS);
}

/** Loaded, and faded in. */
const tileUp = (tile: HTMLElement) => tile.classList.contains('leaflet-tile-loaded') && Number(tile.style.opacity || 1) === 1;

/** Something in the app is still coming in (a spinner goes on forever and doesn't count). */
const moving = () =>
  (document.getAnimations?.() ?? []).some((a) => a.playState === 'running' && a.effect?.getComputedTiming().endTime !== Infinity);

function putScrollBack(box: Element): void {
  for (const el of box.querySelectorAll('[data-scroll]')) {
    const alike = (within: Element) => [...within.getElementsByClassName(el.className)];
    const real = el.className ? alike(root())[alike(box).indexOf(el)] : undefined;
    if (real) [real.scrollTop, real.scrollLeft] = [el.scrollTop, el.scrollLeft];
  }
}

export function startLastScreen(): void {
  watchLastScreen();
  // After the store's own, which keep the trip.
  onLeave(keepScreen, true);
}
