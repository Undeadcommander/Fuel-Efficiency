/**
 * Server-side HTTP helpers with timeouts, credential redaction, and circuit-breaker
 * hooks. Nothing here logs URLs, because TomTom URLs carry the API key.
 */
import { noteStatus } from './breaker';

/** Generic client name for third-party services (no personal details). */
export const USER_AGENT = 'ThrottleCoach/1.0 (open-source driving coach; server-side requests)';

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    readonly status?: number,
    /** Provider error code when one was returned (e.g. TomTom "MAP_MATCHING_FAILURE"). */
    readonly providerCode?: string,
    /** Provider error message (never contains our key). */
    readonly providerMessage?: string,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

/** Removes credentials from a URL before it is ever logged or put in an error. */
export function redactUrl(url: string): string {
  return url.replace(/([?&](?:key|apiKey|api_key)=)[^&]*/gi, '$1***');
}

interface FetchOptions {
  provider: string;
  timeoutMs: number;
  init?: RequestInit;
  signal?: AbortSignal;
}

async function doFetch(url: string, { provider, timeoutMs, init, signal }: FetchOptions): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
  try {
    return await fetch(url, {
      ...init,
      signal: combined,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(init?.headers as Record<string, string>) },
    });
  } catch (err) {
    if (timeout.aborted) throw new UpstreamError(`${provider} did not answer within ${Math.round(timeoutMs / 1000)} s`, provider);
    if (signal?.aborted) throw new UpstreamError(`${provider} request was cancelled`, provider);
    const reason = err instanceof Error ? err.message : String(err);
    throw new UpstreamError(`${provider} is unreachable (${reason.replace(/https?:\/\/\S+/g, '[url]')})`, provider);
  }
}

/** Fetches JSON. Non-2xx responses become UpstreamError with the provider's error code/message when present. */
export async function fetchJson<T>(url: string, opts: FetchOptions): Promise<T> {
  const res = await doFetch(url, opts);
  const text = await res.text();
  if (!res.ok) {
    noteStatus(opts.provider, res.status);
    let code: string | undefined;
    let message: string | undefined;
    try {
      const body = JSON.parse(text) as Record<string, unknown>;
      const detailed = body.detailedError as { code?: string; message?: string } | undefined;
      const error = body.error as { description?: string } | string | undefined;
      code = detailed?.code ?? (typeof body.code === 'string' ? body.code : undefined);
      message =
        detailed?.message ??
        (typeof body.message === 'string' ? body.message : undefined) ??
        (typeof error === 'string' ? error : error?.description);
    } catch {
      message = text.slice(0, 200);
    }
    throw new UpstreamError(`${opts.provider} returned HTTP ${res.status}`, opts.provider, res.status, code, message);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new UpstreamError(`${opts.provider} returned invalid JSON`, opts.provider, res.status);
  }
}

/** Fetches a binary body (map tiles). */
export async function fetchBinary(url: string, opts: FetchOptions): Promise<{ body: Buffer; contentType: string }> {
  const res = await doFetch(url, { ...opts, init: { ...opts.init, headers: { Accept: 'image/*' } } });
  if (!res.ok) {
    noteStatus(opts.provider, res.status);
    throw new UpstreamError(`${opts.provider} returned HTTP ${res.status}`, opts.provider, res.status);
  }
  return { body: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? 'image/png' };
}
