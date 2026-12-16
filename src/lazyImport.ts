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

/** The browser knows it has no connection: a speculative import now would fail and poison later retries. */
export function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}
