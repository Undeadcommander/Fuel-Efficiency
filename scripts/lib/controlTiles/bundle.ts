/** All control packs in one gzipped file for the release: a JSON line of [name, length] pairs, then the packs in order. */
import zlib from 'node:zlib';

export function bundlePacks(packs: ReadonlyArray<readonly [name: string, bytes: Uint8Array]>): Buffer {
  const header = Buffer.from(`${JSON.stringify(packs.map(([name, b]) => [name, b.byteLength]))}\n`, 'utf8');
  return zlib.gzipSync(Buffer.concat([header, ...packs.map(([, b]) => b)]), { level: 1 });
}

export function unbundlePacks(bundle: Uint8Array, maxBytes: number): Array<[name: string, bytes: Uint8Array]> {
  const all = zlib.gunzipSync(bundle, { maxOutputLength: maxBytes });
  const eol = all.indexOf(10);
  if (eol < 0) throw new Error('not a control-tiles bundle');
  const index = JSON.parse(all.subarray(0, eol).toString('utf8')) as Array<[string, number]>;
  const out: Array<[string, Uint8Array]> = [];
  let at = eol + 1;
  for (const [name, length] of index) {
    if (!/^-?\d+_-?\d+$/.test(name) || !Number.isInteger(length) || length < 0 || at + length > all.byteLength) throw new Error('the control-tiles bundle is damaged');
    out.push([name, all.subarray(at, at + length)]);
    at += length;
  }
  return out;
}
