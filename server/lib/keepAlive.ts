/**
 * Background work that outlives the response (cache warm-up, trailing provider calls).
 *
 * On Node it simply keeps running. On Cloudflare Workers, anything the response doesn't await is
 * cancelled once the response is sent unless it is registered with `waitUntil`; the Worker entry
 * installs that hook with `setKeepAlive` (server code must not import `cloudflare:*` modules).
 */
type KeepAliveHook = (promise: Promise<unknown>) => void;

let hook: KeepAliveHook | undefined;

/** Installs the runtime's keep-alive (Workers: `waitUntil` from `cloudflare:workers`). */
export function setKeepAlive(fn: KeepAliveHook | undefined): void {
  hook = fn;
}

/** Lets `promise` finish after the response is sent. Never throws; rejections are swallowed. */
export function keepAlive(promise: Promise<unknown>): void {
  const settled = promise.catch(() => undefined);
  try {
    hook?.(settled);
  } catch {
    // Outside a request context (or no hook): the work still runs where the runtime allows it.
  }
}
