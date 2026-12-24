/**
 * Helpers for lazily imported chunks. PARENT-OWNED.
 *
 * Chromium remembers a failed dynamic import, and every chunk that failed with it, for the life of the page: calling
 * import() again rejects at once without touching the network, even after the connection is back (a cache-busted
 * URL fails too, on the shared chunks it needs). Only a reload recovers. So speculative imports wait for a
 * connection, and user-driven retries reload the page while keeping the trip (see reloadKeepingTrip in the store).
 */

const CHUNK_ERROR =
  /dynamically imported module|importing a module script failed|error loading dynamically imported module|unable to preload css/i;

/** Whether an error came from loading a code chunk (network, offline, or a deploy that removed old chunks). */
export function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return CHUNK_ERROR.test(msg);
}

let backOnline: Promise<void> | undefined;

/**
 * Resolves at once while the browser has a connection, otherwise as soon as it gets one back (one shared listener).
 * Chunk imports nobody has clicked for yet wait on it instead of being dropped: an import that fails for lack of a
 * connection would stay failed for the life of the page (see above).
 */
export function whenOnline(): Promise<void> {
  if (typeof window === 'undefined' || typeof navigator === 'undefined' || navigator.onLine !== false) return Promise.resolve();
  return (backOnline ??= new Promise<void>((resolve) =>
    window.addEventListener(
      'online',
      () => {
        backOnline = undefined;
        resolve();
      },
      { once: true },
    ),
  ));
}

/**
 * Like whenOnline, but gives up after `timeoutMs` for things a user is waiting on. Resolves true once there is a
 * connection, false if there still is none when the time is up.
 */
export function whenOnlineWithin(timeoutMs: number): Promise<boolean> {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    void whenOnline().then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * Runs `cb` once the page's own load has finished (at once if it already has), so speculative downloads never compete
 * with what the first screen needs (its scripts, the preloaded vehicle catalog, images). A load held up by one stuck
 * resource waits at most `maxWaitMs`. Returns a cancel function.
 */
export function afterPageLoad(cb: () => void, maxWaitMs = 10_000): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined' || document.readyState === 'complete') {
    cb();
    return () => undefined;
  }
  let settled = false;
  const stop = () => {
    settled = true;
    window.removeEventListener('load', run);
    window.clearTimeout(timer);
  };
  function run() {
    if (settled) return;
    stop();
    cb();
  }
  window.addEventListener('load', run, { once: true });
  const timer = window.setTimeout(run, maxWaitMs);
  return stop;
}

export interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
  downlink?: number;
  rtt?: number;
}

/** What the browser says about the connection (Chromium only; undefined elsewhere). */
export const connection = (): NetworkInformationLike | undefined =>
  typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { connection?: NetworkInformationLike }).connection;

/**
 * Speculative loads (prefetching code or data the user has not asked for yet) are off: the user asked the browser to
 * save data, or the link is about 2G. The measured numbers count too: `effectiveType` still says "3g" at 50 kbps while
 * the round trip stays under 1.4 s.
 */
export function prefetchDisallowed(): boolean {
  if (typeof navigator === 'undefined') return true;
  const conn = connection();
  if (!conn) return false;
  if (conn.saveData || conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g') return true;
  if (typeof conn.downlink === 'number' && conn.downlink > 0 && conn.downlink < 0.4) return true;
  return typeof conn.rtt === 'number' && conn.rtt > 600;
}
