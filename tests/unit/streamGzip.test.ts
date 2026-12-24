import zlib from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { gzipStreamedRoutes } from '../../worker/streamGzip';

const enc = new TextEncoder();
const ask = (accept?: string, client?: string | null) => {
  const r = new Request('https://api.test/api/routes?stream=1', { headers: accept ? { 'Accept-Encoding': accept } : {} });
  return client === undefined ? r : Object.assign(r, { cf: { clientAcceptEncoding: client } });
};
function streamed(type = 'application/x-ndjson; charset=utf-8') {
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (out = c), cancel: () => void (cancelled = true) });
  return { res: new Response(body, { headers: { 'Content-Type': type, Vary: 'Origin' } }), line: (s: string) => out.enqueue(enc.encode(s)), end: () => out.close(), cancelled: () => cancelled };
}

it('compresses each line and sends it without waiting for the next', async () => {
  const s = streamed();
  const res = gzipStreamedRoutes(ask('gzip, br'), s.res);
  expect(res.headers.get('content-encoding')).toBe('gzip');
  expect(res.headers.get('vary')).toBe('Origin, Accept-Encoding');
  const reader = res.body!.getReader();
  const gunzip = zlib.createGunzip();
  let text = '';
  gunzip.on('data', (d: Buffer) => (text += d.toString()));
  let bytes = 0;
  const until = async (length: number) => {
    while (text.length < length) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      await new Promise<void>((ok) => gunzip.write(value, () => ok()));
    }
  };
  const first = `${JSON.stringify({ type: 'candidate', points: 'abc'.repeat(20_000) })}\n`;
  s.line(first);
  await until(first.length); // the source has not ended, nor sent its second line
  expect(text).toBe(first);
  s.line('{"type":"done"}\n');
  s.end();
  await until(first.length + 16);
  expect(text).toBe(`${first}{"type":"done"}\n`);
  expect(bytes).toBeLessThan(first.length / 10);
});

it('stops the planning side when the client goes away, and frees the compressor', async () => {
  const made = vi.spyOn(zlib, 'createGzip');
  const s = streamed();
  const reader = gzipStreamedRoutes(ask('gzip'), s.res).body!.getReader();
  s.line('{"type":"candidate"}\n');
  await reader.cancel(); // with a line still being compressed
  await vi.waitFor(() => expect(s.cancelled()).toBe(true));
  const gz = made.mock.results[0].value as zlib.Gzip;
  await vi.waitFor(() => expect(gz.destroyed).toBe(true));
  made.mockRestore();
});

it('fails instead of hanging when the compressor does', async () => {
  const made = vi.spyOn(zlib, 'createGzip');
  const s = streamed();
  const reader = gzipStreamedRoutes(ask('gzip'), s.res).body!.getReader();
  const read = reader.read();
  (made.mock.results[0].value as zlib.Gzip).destroy(new Error('broken'));
  await expect(read).rejects.toThrow('broken');
  made.mockRestore();
});

it('leaves other answers alone, and clients that do not take gzip', () => {
  const json = streamed('application/json').res;
  expect(gzipStreamedRoutes(ask('gzip'), json)).toBe(json);
  for (const r of [ask(), ask('br'), ask('gzip;q=0'), ask('gzip, br', 'identity'), ask('gzip, br', ''), ask('gzip, br', null)]) {
    const { res } = streamed();
    expect(gzipStreamedRoutes(r, res)).toBe(res);
  }
  expect(gzipStreamedRoutes(ask('br;q=1, gzip;q=0.5'), streamed().res).headers.get('content-encoding')).toBe('gzip');
});
