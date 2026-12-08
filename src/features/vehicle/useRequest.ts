/** Small fetch-state hook for the vehicle picker (loading / ready / error + retry, abort on change). */
import { useCallback, useEffect, useState } from 'react';

export type RequestState<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error'; error: string };

type Stored<T> = RequestState<T> & { key?: string };

/**
 * Runs `load` whenever `key` changes (pass `undefined` to stay idle).
 * Earlier requests are aborted, and a result is only ever exposed for the key
 * it was fetched for, so callers never see the previous key's data (even in
 * the render right after the key changes).
 *
 * Stale-while-revalidate: when `peek` returns a cached value for the key, the hook is `ready` with it immediately
 * (no loading state). `load` may call its second argument with refreshed data once a background refresh lands.
 */
export function useRequest<T>(
  key: string | undefined,
  load: (signal: AbortSignal, onRefresh: (fresh: T) => void) => Promise<T>,
  peek?: () => T | undefined,
): RequestState<T> & { retry: () => void } {
  const [state, setState] = useState<Stored<T>>({ status: 'idle' });
  const [nonce, setNonce] = useState(0);
  const cached = key !== undefined ? peek?.() : undefined;

  useEffect(() => {
    if (key === undefined) {
      setState({ status: 'idle' });
      return;
    }
    const controller = new AbortController();
    const show = (data: T) => {
      if (controller.signal.aborted) return;
      setState((prev) => (prev.status === 'ready' && prev.key === key && sameData(prev.data, data) ? prev : { status: 'ready', data, key }));
    };
    const initial = peek?.();
    if (initial !== undefined) show(initial);
    else setState({ status: 'loading', key });
    load(controller.signal, show).then(show, (err: unknown) => {
      if (controller.signal.aborted) return;
      setState({ status: 'error', error: err instanceof Error ? err.message : 'Something went wrong.', key });
    });
    return () => controller.abort();
    // `load` and `peek` are recreated every render; `key` captures everything they depend on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);

  const retry = useCallback(() => setNonce((n) => n + 1), []);
  if (key === undefined) return { status: 'idle', retry };
  if (state.key !== key || state.status === 'idle' || state.status === 'loading') {
    return cached !== undefined ? { status: 'ready', data: cached, retry } : { status: 'loading', retry };
  }
  return state.status === 'ready' ? { status: 'ready', data: state.data, retry } : { status: 'error', error: state.error, retry };
}

function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}
