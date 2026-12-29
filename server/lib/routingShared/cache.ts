/**
 * Bounded TTL LRU cache, bounded-concurrency mapper, and shared in-flight
 * deduplication (Worker-safe).
 */
import { UpstreamError } from './http';

/** Map-backed LRU with per-entry expiry and an optional byte budget. */
export class TtlLru<V> {
  private readonly map = new Map<string, { value: V; expires: number; size: number }>();
  private bytes = 0;
  private lastSweep = Date.now();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
    private readonly maxBytes = Infinity,
    private readonly sizeOf: (v: V) => number = () => 0,
    /** Called whenever an entry leaves the cache (replaced, expired, evicted, deleted or cleared). */
    private readonly onEvict?: (key: string, value: V) => void,
  ) {}

  has(key: string): boolean {
    const hit = this.map.get(key);
    if (!hit) return false;
    if (hit.expires < Date.now()) {
      this.delete(key);
      return false;
    }
    return true;
  }

  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.expires < Date.now()) {
      this.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key: string, value: V, ttlMs = this.ttlMs): void {
    this.delete(key);
    this.sweepExpired();
    const size = this.sizeOf(value);
    if (size > this.maxBytes) {
      // Never fits: keeping it would throw out everything else, and then itself.
      this.onEvict?.(key, value);
      return;
    }
    this.map.set(key, { value, expires: Date.now() + ttlMs, size });
    this.bytes += size;
    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
  }

  delete(key: string): void {
    const hit = this.map.get(key);
    if (!hit) return;
    this.bytes -= hit.size;
    this.map.delete(key);
    this.onEvict?.(key, hit.value);
  }

  /** Drops expired entries (at most every 5 s) so idle-but-expired values don't pin memory. */
  sweepExpired(now = Date.now(), force = false): void {
    if (!force && now - this.lastSweep < 5_000) return;
    this.lastSweep = now;
    for (const [k, v] of this.map) if (v.expires < now) this.delete(k);
  }

  get byteSize(): number {
    return this.bytes;
  }

  clear(): void {
    const entries = this.onEvict ? [...this.map] : [];
    this.map.clear();
    this.bytes = 0;
    for (const [k, v] of entries) this.onEvict!(k, v.value);
  }

  get size(): number {
    return this.map.size;
  }
}

/** Runs `fn` over `items` with at most `limit` in flight; preserves order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * De-duplicates identical concurrent work (e.g. two tabs planning the same
 * route). The shared task is aborted only when every waiting client has
 * aborted, so one client leaving doesn't cancel the others.
 *
 * On Workers a task ends with the request that started it, when that client goes away (a page reloaded while it plans):
 * its promise then never settles, not even its own `finally`, and waiting for it from another request throws. Whoever
 * joined it starts the task afresh.
 */
export class SharedInflight<T> {
  private readonly map = new Map<string, { promise: Promise<T>; controller: AbortController; refs: number; settled?: boolean }>();

  /**
   * Joins (or starts) the shared task for `key`. Rejects as soon as `clientSignal` aborts, even while other
   * callers keep the shared task alive, so every caller stays bounded by its own deadline.
   */
  run(key: string, clientSignal: AbortSignal, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (clientSignal.aborted) return Promise.reject(new UpstreamError('request was cancelled', 'shared'));
    let entry = this.map.get(key);
    let joined = true;
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const created: { promise: Promise<T>; controller: AbortController; refs: number; settled?: boolean } = {
        controller,
        refs: 0,
        promise: Promise.resolve() as unknown as Promise<T>,
      };
      let started: Promise<T>;
      try {
        started = task(controller.signal);
      } catch (err) {
        started = Promise.reject(err);
      }
      created.promise = started.finally(() => {
        created.settled = true;
        if (this.map.get(key) === created) this.map.delete(key);
      });
      this.map.set(key, created);
      entry = created;
      joined = false;
    }
    const shared = entry;
    shared.refs++;
    return new Promise<T>((resolve, reject) => {
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        shared.refs--;
        if (shared.refs <= 0) shared.controller.abort();
      };
      const onAbort = () => {
        release();
        reject(new UpstreamError('request was cancelled', 'shared'));
      };
      clientSignal.addEventListener('abort', onAbort, { once: true });
      shared.promise.then(
        (v) => {
          clientSignal.removeEventListener('abort', onAbort);
          released = true;
          resolve(v);
        },
        (e: unknown) => {
          clientSignal.removeEventListener('abort', onAbort);
          released = true;
          if (joined && !shared.settled && !clientSignal.aborted) {
            // Not the task's own failure: the request it ran in is gone.
            if (this.map.get(key) === shared) this.map.delete(key);
            this.run(key, clientSignal, task).then(resolve, reject);
            return;
          }
          reject(e);
        },
      );
    });
  }

  get size(): number {
    return this.map.size;
  }
}
