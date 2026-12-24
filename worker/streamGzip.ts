/**
 * Compresses streamed routes (NDJSON). Cloudflare does not compress that type by itself, and asked to by header it holds
 * every line back until the last; here each line leaves as soon as it is written.
 */
import zlib from 'node:zlib';

/** The client's own Accept-Encoding: Cloudflare replaces the header with what it supports itself. */
function acceptsGzip(request: Request): boolean {
  const own = (request as Request & { cf?: { clientAcceptEncoding?: string } }).cf?.clientAcceptEncoding;
  const accepted = own ?? request.headers.get('accept-encoding') ?? '';
  return accepted.split(',').some((e) => /^\s*gzip\s*(;(?!\s*q=0(\.0*)?\s*$)|$)/i.test(e));
}

function gzipByChunk(): TransformStream<Uint8Array, Uint8Array> {
  const gz = zlib.createGzip();
  return new TransformStream({
    start(out) {
      gz.on('data', (d: Uint8Array) => {
        try {
          out.enqueue(new Uint8Array(d));
        } catch {
          // The client went away while this was being compressed.
        }
      });
      gz.on('error', (err) => out.error(err));
    },
    transform: (chunk) =>
      new Promise<void>((resolve) => {
        gz.write(chunk);
        gz.flush(zlib.constants.Z_SYNC_FLUSH, () => resolve());
      }),
    flush: () =>
      new Promise<void>((resolve) => {
        gz.once('end', () => resolve());
        gz.end();
      }),
  });
}

export function gzipStreamedRoutes(request: Request, response: Response): Response {
  const { headers, body } = response;
  if (!body || !/ndjson/i.test(headers.get('content-type') ?? '') || headers.has('content-encoding') || !acceptsGzip(request)) return response;
  const out = new Headers(headers);
  out.set('Content-Encoding', 'gzip');
  out.append('Vary', 'Accept-Encoding');
  out.delete('Content-Length');
  // "manual": the body is compressed already.
  const init: ResponseInit & { encodeBody: 'manual' } = { status: response.status, headers: out, encodeBody: 'manual' };
  return new Response(body.pipeThrough(gzipByChunk()), init);
}
