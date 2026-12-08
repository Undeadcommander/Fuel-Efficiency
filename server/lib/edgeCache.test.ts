import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  edgeCacheGetJson,
  edgeCachePutJson,
  getEdgeCacheStore,
  setEdgeCacheStore,
  type EdgeCacheStore,
} from './edgeCache';
import { setKeepAlive } from './keepAlive';

describe('edgeCache', () => {
  afterEach(() => {
    setEdgeCacheStore(undefined);
    setKeepAlive(undefined);
  });

  it('returns undefined / null when no store is bound', async () => {
    expect(getEdgeCacheStore()).toBeUndefined();
    expect(await edgeCacheGetJson('missing')).toBeNull();
    expect(() => edgeCachePutJson('k', { ok: true }, 60)).not.toThrow();
  });

  it('round-trips JSON through a bound store and registers writes with keepAlive', async () => {
    const backing = new Map<string, { value: Uint8Array; ttl?: number }>();
    const store: EdgeCacheStore = {
      get: vi.fn(async (key) => backing.get(key)?.value ?? null),
      put: vi.fn(async (key, value, ttlSeconds) => {
        backing.set(key, { value, ttl: ttlSeconds });
      }),
    };
    const kept: Array<Promise<unknown>> = [];
    setKeepAlive((p) => kept.push(p));
    setEdgeCacheStore(store);

    expect(getEdgeCacheStore()).toBe(store);
    edgeCachePutJson('route:1', { lengthM: 1234, tags: ['eco'] }, 3600);
    expect(kept).toHaveLength(1);
    await Promise.all(kept);

    expect(store.put).toHaveBeenCalledTimes(1);
    expect(backing.get('route:1')?.ttl).toBe(3600);
    const loaded = await edgeCacheGetJson<{ lengthM: number; tags: string[] }>('route:1');
    expect(loaded).toEqual({ lengthM: 1234, tags: ['eco'] });
  });

  it('swallows get, put, and JSON errors gracefully', async () => {
    const store: EdgeCacheStore = {
      get: vi.fn(async () => {
        throw new Error('R2 read error');
      }),
      put: vi.fn(async () => {
        throw new Error('R2 write error');
      }),
    };
    const kept: Array<Promise<unknown>> = [];
    setKeepAlive((p) => kept.push(p));
    setEdgeCacheStore(store);

    expect(await edgeCacheGetJson('bad')).toBeNull();
    expect(() => edgeCachePutJson('bad', { ok: true })).not.toThrow();
    await expect(Promise.all(kept)).resolves.toEqual([undefined]);

    // Corrupt JSON bytes in cache -> null
    store.get = vi.fn(async () => new TextEncoder().encode('{not-json'));
    expect(await edgeCacheGetJson('corrupt')).toBeNull();

    // Synchronous throw in store.put and unserializable value -> swallowed
    store.put = vi.fn(() => {
      throw new Error('sync put fail');
    });
    expect(() => edgeCachePutJson('sync-err', { ok: true })).not.toThrow();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => edgeCachePutJson('cyclic', cyclic)).not.toThrow();
  });
});
