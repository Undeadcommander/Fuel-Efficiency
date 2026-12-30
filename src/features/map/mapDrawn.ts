/** Settles once the map has drawn its first tiles (or stopped waiting for them): code for later screens starts after that. */
let done!: () => void;
export const mapDrawn = new Promise<void>((resolve) => {
  done = resolve;
});
export const markMapDrawn = (): void => done();

let painted!: () => void;
/** Settles once the basemap itself is on screen: unlike `mapDrawn`, never for a map that only stopped waiting, or whose tiles all failed. */
export const mapPainted = new Promise<void>((resolve) => {
  painted = resolve;
});
export const markMapPainted = (): void => painted();

let left!: () => void;
/** Settles once the map shows something else than the country it opens with: it starts to move, or began elsewhere. */
export const mapLeftOpening = new Promise<void>((resolve) => {
  left = resolve;
});
export const markMapLeftOpening = (): void => left();

/**
 * The user asked for something else than the map shows: another point, area, plan or list of drives. Until then a map that
 * is back where they had moved it before a reload stays there (`FitView`), whatever comes back or is found by itself.
 */
export const mapAsked = { current: false };
export const askMap = (): void => void (mapAsked.current = true);
/** Runs what the app does by itself, though a person can ask for the same. */
export function unasked<T>(run: () => T): T {
  const was = mapAsked.current;
  try {
    return run();
  } finally {
    mapAsked.current = was;
  }
}

export interface MapView {
  lat: number;
  lng: number;
  zoom: number;
  /** By the user, so the map leaves it alone. */
  moved: boolean;
  /** What the map was about (`fitKey`). */
  about?: string;
}
/** The map, for a reload (lastScreen.ts): what it shows, and back there. */
export const shownMap: { current?: { view: () => MapView; show: (view: MapView) => void } } = {};
