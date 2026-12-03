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
 */
export function useRequest<T>(key: string | undefined, load: (signal: AbortSignal) => Promise<T>): RequestState<T> & { retry: () => void } {
  const [state, setState] = useState<Stored<T>>({ status: 'idle' });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (key === undefined) {
      setState({ status: 'idle' });
      return;
    }
    const controller = new AbortController();
    setState({ status: 'loading', key });
    load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ status: 'ready', data, key });
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        setState({ status: 'error', error: err instanceof Error ? err.message : 'Something went wrong.', key });
      },
    );
    return () => controller.abort();
    // `load` is recreated every render; `key` captures everything it depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);

  const retry = useCallback(() => setNonce((n) => n + 1), []);
  if (key === undefined) return { status: 'idle', retry };
  if (state.key !== key || state.status === 'idle' || state.status === 'loading') return { status: 'loading', retry };
  return state.status === 'ready' ? { status: 'ready', data: state.data, retry } : { status: 'error', error: state.error, retry };
}
