/** Shared download-with-retry loop for deploy-time asset scripts. */

export function describeError(err: unknown): string {
  if (err instanceof Error) {
    const cause = err.cause instanceof Error ? ` (${err.cause.message})` : '';
    return `${err.message}${cause}`;
  }
  return String(err);
}

export interface DownloadRetryOptions {
  /** Human-readable label used in attempt failure logs (e.g. "Road tiles"). */
  label: string;
  userAgent: string;
  timeoutMs: number;
  tries?: number;
}

export async function downloadWithRetry(
  url: string,
  { label, userAgent, timeoutMs, tries = 3 }: DownloadRetryOptions,
): Promise<{ bytes: Uint8Array; lastModified?: string }> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      return { bytes, lastModified: res.headers.get('last-modified') ?? undefined };
    } catch (err) {
      lastError = err;
      console.error(`${label} download attempt ${attempt}/${tries} failed: ${describeError(err)}`);
      if (attempt < tries) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw new Error(`download failed after ${tries} tries: ${describeError(lastError)}`);
}
