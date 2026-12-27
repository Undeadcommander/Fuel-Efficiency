/**
 * The picture of the opening map (index.html, App.css): on screen from the first paint, behind the app, until the real
 * map covers it. It only fits the start screen's country view, so it goes at once when that is not what the map shows.
 * public/opening-map/skip.js leaves it out from the start when the last visit (`OPENED_KEY`) says it would not help.
 */
import { mapLeftOpening, mapPainted } from './features/map/mapDrawn';
import { NARROW_QUERY } from './features/drives/useIsNarrow';
import { useAppStore } from './state/store';

/** Leaflet fades its tiles in over 200 ms: until then the picture shows through them. */
const TILES_FADED_IN_MS = 300;
/** A phone's bars change the height by less than this; a computer's window has none. */
const BARS_PX = window.matchMedia?.(NARROW_QUERY).matches ? 120 : 0;
const TILE_CACHE_MS = 86_400_000;

/** How the map opened last time. Never where: only that it went to the user's location. */
const OPENED_KEY = 'throttle-coach.opening-map.v1';
interface Opened {
  /** The map opens at the user's location. */
  located?: boolean;
  /** When the country view's tiles were downloaded, and for which theme and window width. */
  at?: number;
  look?: string;
}

function read(): Opened {
  try {
    return (JSON.parse(window.localStorage.getItem(OPENED_KEY) ?? 'null') as Opened | null) ?? {};
  } catch {
    return {};
  }
}
function write(opened: Opened): void {
  try {
    window.localStorage.setItem(OPENED_KEY, JSON.stringify(opened));
  } catch {
    // Storage blocked: the picture shows every time.
  }
}

/** Notes how the map opens, for skip.js on the next visit. */
function rememberOpening(): void {
  let left = false;
  void mapLeftOpening.then(() => (left = true));
  void mapPainted.then(() => {
    if (left) return;
    const { at, look } = read();
    const now = `${window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'}${window.innerWidth}`;
    // Shown from the cache, the tiles are as old as they were.
    const fresh = look === now && at !== undefined && Date.now() - at >= 0 && Date.now() - at < TILE_CACHE_MS;
    write({ at: fresh ? at : Date.now(), look: now });
  });
  const stop = useAppStore.subscribe(({ location }) => {
    if (location.status !== 'in-us' || !location.position) return;
    write({ ...read(), located: true });
    stop();
  });
}

export function watchBootMap(): void {
  rememberOpening();
  const el = document.getElementById('boot-map');
  if (!el) return;
  if (document.documentElement.classList.contains('no-boot-map')) return el.remove();
  const { innerWidth: width, innerHeight: height } = window;
  const drop = () => {
    el.remove();
    unsubscribe();
    window.removeEventListener('resize', onResize);
  };
  // The map keeps its place when the window gets another size, the picture would not.
  const onResize = () => {
    if (window.innerWidth !== width || Math.abs(window.innerHeight - height) > BARS_PX) drop();
  };
  const unsubscribe = useAppStore.subscribe((s) => {
    if (s.step !== 'route') drop();
  });
  window.addEventListener('resize', onResize);
  void mapPainted.then(() => window.setTimeout(drop, TILES_FADED_IN_MS));
  void mapLeftOpening.then(drop);
  if (useAppStore.getState().step !== 'route') drop();
}
