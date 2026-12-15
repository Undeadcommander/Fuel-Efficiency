/**
 * A small, dependency-free reader for OpenStreetMap PBF files (https://wiki.openstreetmap.org/wiki/PBF_Format), just
 * enough for the road-tile builder: dense nodes, ways and their tags. Relations are skipped. Blocks are read one at a
 * time, so memory stays flat however large the file is.
 */
import fs from 'node:fs';
import zlib from 'node:zlib';

export interface OsmNode {
  id: number;
  lat: number;
  lng: number;
  tags: Map<string, string> | undefined;
}

export interface OsmWay {
  id: number;
  tags: Map<string, string>;
  refs: number[];
}

export interface ReadOptions {
  /** Called for every node (tags undefined when it has none). */
  node?: (n: OsmNode) => void;
  /** Called for every way. */
  way?: (w: OsmWay) => void;
}

/** A cursor over protobuf bytes. Varints are returned as Numbers (exact up to 2^53, which OSM ids are well under). */
class Pbf {
  pos: number;
  constructor(
    readonly buf: Uint8Array,
    start = 0,
    readonly end = buf.length,
  ) {
    this.pos = start;
  }
  varint(): number {
    const b = this.buf;
    let byte = b[this.pos++]!;
    if (byte < 0x80) return byte;
    let x = byte & 0x7f;
    let mul = 128;
    do {
      byte = b[this.pos++]!;
      x += (byte & 0x7f) * mul;
      mul *= 128;
    } while (byte >= 0x80);
    return x;
  }
  svarint(): number {
    const n = this.varint();
    return n % 2 === 1 ? -(n + 1) / 2 : n / 2;
  }
  /** Start and end of a length-delimited field. */
  bytes(): [number, number] {
    const len = this.varint();
    const start = this.pos;
    this.pos += len;
    return [start, start + len];
  }
  skip(wireType: number): void {
    if (wireType === 0) this.varint();
    else if (wireType === 1) this.pos += 8;
    else if (wireType === 2) {
      // Not `this.pos += this.varint()`: that reads pos before varint() moves it past the length.
      const len = this.varint();
      this.pos += len;
    }
    else if (wireType === 5) this.pos += 4;
    else throw new Error(`Unsupported protobuf wire type ${wireType}`);
  }
  more(): boolean {
    return this.pos < this.end;
  }
  /** Field number and wire type of the next key. */
  key(): [number, number] {
    const k = this.varint();
    return [Math.floor(k / 8), k & 7];
  }
}

const utf8 = new TextDecoder();

function readExactly(fd: number, length: number, position: number): Buffer {
  const out = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, out, got, length - got, position + got);
    if (n === 0) throw new Error('Unexpected end of PBF file');
    got += n;
  }
  return out;
}

/** Decompressed data blocks of a PBF file, in order (header blocks skipped). */
export function* pbfBlocks(file: string): Generator<Uint8Array> {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let pos = 0;
    while (pos < size) {
      const headerLen = readExactly(fd, 4, pos).readUInt32BE(0);
      pos += 4;
      const header = new Pbf(readExactly(fd, headerLen, pos));
      pos += headerLen;
      let type = '';
      let dataSize = 0;
      while (header.more()) {
        const [field, wt] = header.key();
        if (field === 1 && wt === 2) {
          const [s, e] = header.bytes();
          type = utf8.decode(header.buf.subarray(s, e));
        } else if (field === 3 && wt === 0) dataSize = header.varint();
        else header.skip(wt);
      }
      const blob = new Pbf(readExactly(fd, dataSize, pos));
      pos += dataSize;
      if (type !== 'OSMData') continue;
      let data: Uint8Array | undefined;
      while (blob.more()) {
        const [field, wt] = blob.key();
        if (field === 1 && wt === 2) {
          const [s, e] = blob.bytes();
          data = blob.buf.subarray(s, e);
        } else if (field === 3 && wt === 2) {
          const [s, e] = blob.bytes();
          data = zlib.inflateSync(blob.buf.subarray(s, e));
        } else if (wt === 2 && (field === 4 || field === 6 || field === 7)) {
          throw new Error('Only raw and zlib PBF blobs are supported (this file uses lzma/lz4/zstd)');
        } else blob.skip(wt);
      }
      if (data) yield data;
    }
  } finally {
    fs.closeSync(fd);
  }
}

interface Block {
  strings: string[];
  granularity: number;
  latOffset: number;
  lonOffset: number;
  groups: Array<[number, number]>;
}

function readBlock(buf: Uint8Array): Block {
  const p = new Pbf(buf);
  const block: Block = { strings: [], granularity: 100, latOffset: 0, lonOffset: 0, groups: [] };
  while (p.more()) {
    const [field, wt] = p.key();
    if (field === 1 && wt === 2) {
      const [s, e] = p.bytes();
      const st = new Pbf(buf, s, e);
      while (st.more()) {
        const [f, w] = st.key();
        if (f === 1 && w === 2) {
          const [a, b] = st.bytes();
          block.strings.push(utf8.decode(buf.subarray(a, b)));
        } else st.skip(w);
      }
    } else if (field === 2 && wt === 2) block.groups.push(p.bytes());
    else if (field === 17 && wt === 0) block.granularity = p.varint();
    else if (field === 19 && wt === 0) block.latOffset = p.varint();
    else if (field === 20 && wt === 0) block.lonOffset = p.varint();
    else p.skip(wt);
  }
  return block;
}

function readDense(buf: Uint8Array, start: number, end: number, block: Block, onNode: NonNullable<ReadOptions['node']>): void {
  const p = new Pbf(buf, start, end);
  let ids: [number, number] | undefined;
  let lats: [number, number] | undefined;
  let lons: [number, number] | undefined;
  let kv: [number, number] | undefined;
  while (p.more()) {
    const [field, wt] = p.key();
    if (wt !== 2) {
      p.skip(wt);
      continue;
    }
    const range = p.bytes();
    if (field === 1) ids = range;
    else if (field === 8) lats = range;
    else if (field === 9) lons = range;
    else if (field === 10) kv = range;
  }
  if (!ids || !lats || !lons) return;
  const pi = new Pbf(buf, ids[0], ids[1]);
  const pa = new Pbf(buf, lats[0], lats[1]);
  const po = new Pbf(buf, lons[0], lons[1]);
  const pk = kv ? new Pbf(buf, kv[0], kv[1]) : undefined;
  const g = block.granularity * 1e-9;
  const latOff = block.latOffset * 1e-9;
  const lonOff = block.lonOffset * 1e-9;
  let id = 0;
  let lat = 0;
  let lon = 0;
  const node: OsmNode = { id: 0, lat: 0, lng: 0, tags: undefined };
  while (pi.more()) {
    id += pi.svarint();
    lat += pa.svarint();
    lon += po.svarint();
    let tags: Map<string, string> | undefined;
    if (pk?.more()) {
      for (;;) {
        const k = pk.varint();
        if (k === 0) break;
        const v = pk.varint();
        (tags ??= new Map()).set(block.strings[k] ?? '', block.strings[v] ?? '');
      }
    }
    node.id = id;
    node.lat = latOff + g * lat;
    node.lng = lonOff + g * lon;
    node.tags = tags;
    onNode(node);
  }
}

function readPlainNode(buf: Uint8Array, start: number, end: number, block: Block, onNode: NonNullable<ReadOptions['node']>): void {
  const p = new Pbf(buf, start, end);
  let id = 0;
  let lat = 0;
  let lon = 0;
  const keys: number[] = [];
  const vals: number[] = [];
  while (p.more()) {
    const [field, wt] = p.key();
    if (field === 1 && wt === 0) id = p.svarint();
    else if (field === 8 && wt === 0) lat = p.svarint();
    else if (field === 9 && wt === 0) lon = p.svarint();
    else if ((field === 2 || field === 3) && wt === 2) {
      const [s, e] = p.bytes();
      const q = new Pbf(buf, s, e);
      while (q.more()) (field === 2 ? keys : vals).push(q.varint());
    } else p.skip(wt);
  }
  let tags: Map<string, string> | undefined;
  for (let i = 0; i < keys.length; i++) (tags ??= new Map()).set(block.strings[keys[i]!] ?? '', block.strings[vals[i]!] ?? '');
  onNode({ id, lat: (block.latOffset + block.granularity * lat) * 1e-9, lng: (block.lonOffset + block.granularity * lon) * 1e-9, tags });
}

function readWay(buf: Uint8Array, start: number, end: number, block: Block, onWay: NonNullable<ReadOptions['way']>): void {
  const p = new Pbf(buf, start, end);
  let id = 0;
  const keys: number[] = [];
  const vals: number[] = [];
  const refs: number[] = [];
  while (p.more()) {
    const [field, wt] = p.key();
    if (field === 1 && wt === 0) id = p.varint();
    else if ((field === 2 || field === 3 || field === 8) && wt === 2) {
      const [s, e] = p.bytes();
      const q = new Pbf(buf, s, e);
      if (field === 8) {
        let ref = 0;
        while (q.more()) refs.push((ref += q.svarint()));
      } else while (q.more()) (field === 2 ? keys : vals).push(q.varint());
    } else p.skip(wt);
  }
  const tags = new Map<string, string>();
  for (let i = 0; i < keys.length; i++) tags.set(block.strings[keys[i]!] ?? '', block.strings[vals[i]!] ?? '');
  onWay({ id, tags, refs });
}

/** Reads one decompressed data block, calling back for the kinds asked for (the rest is skipped unparsed). */
export function readPbfBlock(buf: Uint8Array, opts: ReadOptions): void {
  const block = readBlock(buf);
  for (const [gs, ge] of block.groups) {
    const g = new Pbf(buf, gs, ge);
    while (g.more()) {
      const [field, wt] = g.key();
      if (wt !== 2) {
        g.skip(wt);
        continue;
      }
      const [s, e] = g.bytes();
      if (field === 2 && opts.node) readDense(buf, s, e, block, opts.node);
      else if (field === 1 && opts.node) readPlainNode(buf, s, e, block, opts.node);
      else if (field === 3 && opts.way) readWay(buf, s, e, block, opts.way);
    }
  }
}

/** Reads a whole PBF file. */
export function readPbf(file: string, opts: ReadOptions): void {
  for (const block of pbfBlocks(file)) readPbfBlock(block, opts);
}
