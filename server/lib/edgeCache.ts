/**
 * Runtime-agnostic persistent byte/JSON cache (R2 / KV on Cloudflare Workers).
 *
 * Mirrors `server/lib/keepAlive.ts`: server code must NEVER import `cloudflare:*`
 * directly. The Worker entry binds a backing store with `setEdgeCacheStore` at startup;
 * on Node or when unbound, reads return `null` and writes are no-ops.
 */
import { keepAlive } from './keepAlive';

export interface EdgeCacheStore {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, value: Uint8Array, ttlSeconds?: number): Promise<void>;
}

let store: EdgeCacheStore | undefined;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Installs the runtime's backing cache store (or `undefined` to unbind). */
export function setEdgeCacheStore(next: EdgeCacheStore | undefined): void {
  store = next;
}

/** Returns the currently bound backing cache store, if any. */
export function getEdgeCacheStore(): EdgeCacheStore | undefined {
  return store;
}

/** Reads and JSON-parses `key` from the edge cache, returning `null` on miss, unbound store, or error. */
export async function edgeCacheGetJson<T>(key: string): Promise<T | null> {
  const active = store;
  if (!active) return null;
  try {
    const bytes = await active.get(key);
    if (!bytes) return null;
    return JSON.parse(decoder.decode(bytes)) as T;
  } catch {
    return null;
  }
}

/**
 * Serializes `value` as UTF-8 JSON and writes it to the edge cache in the background via `keepAlive`.
 * Never throws; store and serialization errors are swallowed.
 */
export function edgeCachePutJson(key: string, value: unknown, ttlSeconds?: number): void {
  const active = store;
  if (!active) return;
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return;
    const bytes = encoder.encode(json);
    keepAlive(active.put(key, bytes, ttlSeconds));
  } catch {
    // Swallow serialization or synchronous store errors gracefully.
  }
}
