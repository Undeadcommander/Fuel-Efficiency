/**
 * Compresses streamed routes (NDJSON). Cloudflare does not compress that type by itself, and asked to by header it holds
 * every line back until the last; here each line leaves as soon as it is written.
 */
import zlib from 'node:zlib';

/** The client's own Accept-Encoding: Cloudflare replaces the header with what it supports itself. */
function acceptsGzip(request: Request): boolean {
  const own = (request as Request & { cf?: { clientAcceptEncoding?: string | null } }).cf?.clientAcceptEncoding;
  // null: the client sent none, whatever the header says now.
  const accepted = (own === undefined ? request.headers.get('accept-encoding') : own) ?? '';
  return accepted.split(',').some((e) => /^\s*gzip\s*(;(?!\s*q=0(\.0*)?\s*$)|$)/i.test(e));
}

function gzipByChunk(): TransformStream<Uint8Array, Uint8Array> {
  const gz = zlib.createGzip();
  /** Ends the step that is waiting for `gz`, which never answers once it is closed. */
  let release = () => {};
  const step = (run: (done: () => void) => void) =>
    new Promise<void>((resolve) => {
      release = resolve;
      if (gz.destroyed) resolve();
      else run(resolve);
    });
  // `cancel` (the client went away) is newer than the types.
  const transformer: Transformer<Uint8Array, Uint8Array> & { cancel: () => void } = {
    start(out) {
      gz.on('data', (d: Uint8Array) => {
        try {
          out.enqueue(new Uint8Array(d));
        } catch {
          gz.destroy(); // the client went away while this was being compressed
        }
      });
      gz.on('error', (err) => {
        out.error(err);
        release();
      });
      gz.on('close', () => release());
    },
    transform: (chunk) =>
      step((done) => {
        gz.write(chunk);
        gz.flush(zlib.constants.Z_SYNC_FLUSH, done);
      }),
    flush: () =>
      step((done) => {
        gz.once('end', done);
        gz.end();
      }),
    cancel: () => void gz.destroy(),
  };
  return new TransformStream(transformer);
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
