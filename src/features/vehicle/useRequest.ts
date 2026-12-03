/** Small fetch-state hook for the vehicle picker (loading / ready / error + retry, abort on change). */
import { useCallback, useEffect, useState } from 'react';

export type RequestState<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error'; error: string };

/**
 * Runs `load` whenever `key` changes (pass `undefined` to stay idle).
 * Earlier requests are aborted, so a stale answer never replaces a newer one.
 */
export function useRequest<T>(key: string | undefined, load: (signal: AbortSignal) => Promise<T>): RequestState<T> & { retry: () => void } {
  const [state, setState] = useState<RequestState<T>>({ status: 'idle' });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (key === undefined) {
      setState({ status: 'idle' });
      return;
    }
    const controller = new AbortController();
    setState({ status: 'loading' });
    load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ status: 'ready', data });
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        setState({ status: 'error', error: err instanceof Error ? err.message : 'Something went wrong.' });
      },
    );
    return () => controller.abort();
    // `load` is recreated every render; `key` captures everything it depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);

  const retry = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, retry };
}
