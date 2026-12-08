import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { EpaVehicleRecord } from '../../src/shared/types';
import { buildCatalog, optionLabel, parseCsv, unzipSingleFile, validateRows } from './vehicleCatalog';

describe('parseCsv', () => {
  it('maps the header row to keys and handles CRLF and a missing final newline', () => {
    expect(parseCsv('a,b\r\n1,2\r\n3,4')).toEqual([
      { a: '1', b: '2' },
      { a: '3', b: '4' },
    ]);
  });

  it('handles quoted commas, escaped quotes, embedded newlines and empty fields', () => {
    const csv = 'id,model,note\n1,"Foo, Bar","He said ""hi"""\n2,"multi\nline",\n3,,x\n';
    expect(parseCsv(csv)).toEqual([
      { id: '1', model: 'Foo, Bar', note: 'He said "hi"' },
      { id: '2', model: 'multi\nline', note: '' },
      { id: '3', model: '', note: 'x' },
    ]);
  });

  it('skips blank lines and fills short rows with empty strings', () => {
    expect(parseCsv('a,b\n\n1\n')).toEqual([{ a: '1', b: '' }]);
    expect(parseCsv('')).toEqual([]);
  });
});

/** Build a one-file zip by hand (local header + data + central directory + EOCD). */
function makeZip(name: string, content: Uint8Array, method: 0 | 8): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const data = method === 8 ? new Uint8Array(deflateRawSync(content)) : content;
  const crc = crc32(content);

  const local = new Uint8Array(30 + nameBytes.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, 20, true);
  lv.setUint16(8, method, true);
  lv.setUint32(14, crc, true);
  lv.setUint32(18, data.length, true);
  lv.setUint32(22, content.length, true);
  lv.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);

  const central = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(central.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 20, true);
  cv.setUint16(6, 20, true);
  cv.setUint16(10, method, true);
  cv.setUint32(16, crc, true);
  cv.setUint32(20, data.length, true);
  cv.setUint32(24, content.length, true);
  cv.setUint16(28, nameBytes.length, true);
  cv.setUint32(42, 0, true);
  central.set(nameBytes, 46);

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, local.length + data.length, true);

  const out = new Uint8Array(local.length + data.length + central.length + eocd.length);
  out.set(local, 0);
  out.set(data, local.length);
  out.set(central, local.length + data.length);
  out.set(eocd, local.length + data.length + central.length);
  return out;
}

describe('unzipSingleFile', () => {
  const text = 'id,year\n1,2020\n'.repeat(200);
  const content = new TextEncoder().encode(text);

  it('round-trips a deflated entry', () => {
    const out = unzipSingleFile(makeZip('vehicles.csv', content, 8));
    expect(new TextDecoder().decode(out)).toBe(text);
  });

  it('round-trips a stored entry', () => {
    const out = unzipSingleFile(makeZip('vehicles.csv', content, 0));
    expect(new TextDecoder().decode(out)).toBe(text);
  });

  it('rejects non-zip data, unsupported methods and truncated archives with clear errors', () => {
    expect(() => unzipSingleFile(new TextEncoder().encode('<html>Service unavailable, try again later</html>'))).toThrow(
      /not a zip/i,
    );
    const zip = makeZip('vehicles.csv', content, 8);
    const bad = Uint8Array.from(zip);
    const centralStart = bad.length - 22 - (46 + 'vehicles.csv'.length);
    new DataView(bad.buffer).setUint16(centralStart + 10, 12, true); // bzip2
    expect(() => unzipSingleFile(bad)).toThrow(/compression method 12/);
    expect(() => unzipSingleFile(zip.subarray(0, 40))).toThrow(/not a zip/i);
  });
});

// ---------------------------------------------------------------------------
// optionLabel
// ---------------------------------------------------------------------------

function rec(over: Partial<EpaVehicleRecord> = {}): EpaVehicleRecord {
  return {
    id: 1,
    year: 2020,
    make: 'Mazda',
    model: '3 5-Door 2WD',
    vehicleClass: 'Compact Cars',
    fuelType: 'Regular',
    cityMpg: 25,
    highwayMpg: 35,
    combinedMpg: 29,
    cylinders: 4,
    displacementL: 2.5,
    transmission: 'Automatic (S6)',
    drive: 'Front-Wheel Drive',
    turbo: false,
    supercharged: false,
    startStop: false,
    ...over,
  };
}

describe('optionLabel', () => {
  it('uses EPA menu style', () => {
    expect(optionLabel(rec())).toBe('Auto (S6), 4 cyl, 2.5 L');
  });
  it('adds Turbo / Supercharged', () => {
    expect(optionLabel(rec({ turbo: true }))).toBe('Auto (S6), 4 cyl, 2.5 L, Turbo');
    expect(optionLabel(rec({ supercharged: true }))).toBe('Auto (S6), 4 cyl, 2.5 L, Supercharged');
    expect(optionLabel(rec({ turbo: true, supercharged: true }))).toBe('Auto (S6), 4 cyl, 2.5 L, Turbo, Supercharged');
  });
  it('abbreviates manuals', () => {
    expect(optionLabel(rec({ transmission: 'Manual 6-spd', cylinders: 6, displacementL: 3.0 }))).toBe(
      'Man 6-spd, 6 cyl, 3.0 L',
    );
  });
  it('shows only the transmission for EVs', () => {
    expect(
      optionLabel(rec({ transmission: 'Automatic (A1)', cylinders: undefined, displacementL: undefined, atvType: 'EV' })),
    ).toBe('Auto (A1)');
  });
  it('falls back to "Version" when nothing is known', () => {
    expect(optionLabel(rec({ transmission: '', cylinders: undefined, displacementL: undefined }))).toBe('Version');
  });
});

// ---------------------------------------------------------------------------
// buildCatalog / validateRows
// ---------------------------------------------------------------------------

function row(over: Record<string, string>): Record<string, string> {
  return {
    id: '1',
    year: '2020',
    make: 'Mazda',
    model: '3 5-Door 2WD',
    baseModel: 'Mazda3',
    VClass: 'Compact Cars',
    drive: 'Front-Wheel Drive',
    trany: 'Automatic (S6)',
    cylinders: '4',
    displ: '2.5',
    tCharger: '',
    sCharger: '',
    fuelType: 'Regular',
    fuelType1: 'Regular Gasoline',
    atvType: '',
    city08: '25',
    highway08: '35',
    comb08: '29',
    ...over,
  };
}

const fixture = [
  row({ id: '10', year: '2019', model: 'CX-5 2WD', VClass: 'Small Sport Utility Vehicle 2WD' }),
  row({ id: '11', year: '2020', model: 'CX-5 2WD', VClass: 'Small Sport Utility Vehicle 2WD', trany: 'Manual 6-spd' }),
  row({ id: '12', year: '2020' }),
  row({ id: '13', year: '2020', trany: 'Automatic (S6)', cylinders: '4', displ: '2.5', city08: '24', comb08: '28' }), // duplicate label
  row({ id: '14', year: '2020', trany: 'Automatic (S6)', tCharger: 'T', city08: '22', comb08: '26' }),
  row({ id: '20', year: '2021', make: 'Tesla', model: 'Model 3', VClass: 'Midsize Cars', trany: 'Automatic (A1)', cylinders: '', displ: '', atvType: 'EV', fuelType: 'Electricity', fuelType1: 'Electricity' }),
  row({ id: '21', year: '2021', make: 'Tesla', model: 'Model 3', VClass: 'Midsize Cars', trany: 'Automatic (A1)', cylinders: '', displ: '', atvType: 'EV', fuelType: 'Electricity', fuelType1: 'Electricity', comb08: '132' }),
  row({ id: '', year: '2021', make: 'Broken' }), // unmappable
];

describe('buildCatalog', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  const { index, years, stats } = buildCatalog(fixture, { now, sourceModified: 'Tue, 01 Dec 2026 00:00:00 GMT' });

  it('builds the index, newest year first, with settledThrough two years behind now', () => {
    expect(index.v).toBe(1);
    expect(index.years).toEqual([2021, 2020, 2019]);
    // Data stops at 2021, which is older than now-2 (2024): capped at the newest data year.
    expect(index.settledThrough).toBe(2021);
    const recent = buildCatalog([row({ id: '1', year: '2027' }), row({ id: '2', year: '2023' })], { now });
    expect(recent.index.settledThrough).toBe(2024);
    expect(index.builtAt).toBe('2026-12-08T12:00:00.000Z');
    expect(index.sourceModified).toBe('Tue, 01 Dec 2026 00:00:00 GMT');
    expect(stats).toEqual({ rows: 8, mapped: 7, skipped: 1 });
  });

  it('handles old and empty datasets', () => {
    const old = buildCatalog([row({ id: '1', year: '2010' })], { now });
    expect(old.index.settledThrough).toBe(2010);
    const empty = buildCatalog([], { now });
    expect(empty.index).toMatchObject({ settledThrough: 0, years: [] });
  });

  it('groups make -> model per year with the size class and records by id', () => {
    expect(years.map((y) => y.year)).toEqual([2021, 2020, 2019]);
    const y2020 = years.find((y) => y.year === 2020)!;
    expect(Object.keys(y2020.makes)).toEqual(['Mazda']);
    expect(Object.keys(y2020.makes.Mazda).sort()).toEqual(['3 5-Door 2WD', 'CX-5 2WD']);
    expect(y2020.makes.Mazda['CX-5 2WD'].c).toBe('Small Sport Utility Vehicle 2WD');
    expect(y2020.makes.Mazda['CX-5 2WD'].o).toEqual([[11, 'Man 6-spd, 4 cyl, 2.5 L']]);
    expect(Object.keys(y2020.records).sort()).toEqual(['11', '12', '13', '14']);
    expect(y2020.records['12'].combinedMpg).toBe(29);
  });

  it('sorts options by label and disambiguates identical ones', () => {
    const options = years.find((y) => y.year === 2020)!.makes.Mazda['3 5-Door 2WD'].o;
    expect(options.map(([id]) => id).sort()).toEqual([12, 13, 14]);
    const labels = options.map(([, label]) => label);
    expect(new Set(labels.map((l) => l.toLowerCase())).size).toBe(3);
    // Sorted by the base label: plain "Auto (S6), 4 cyl, 2.5 L" entries first, then ", Turbo".
    expect(labels[labels.length - 1]).toMatch(/Turbo/);
    expect(labels[0]).toMatch(/^Auto \(S6\), 4 cyl, 2\.5 L/);
  });

  it('labels identical EVs distinctly too', () => {
    const labels = years.find((y) => y.year === 2021)!.makes.Tesla['Model 3'].o.map(([, l]) => l);
    expect(labels).toHaveLength(2);
    expect(labels[0]).not.toBe(labels[1]);
    expect(labels[0]).toMatch(/^Auto \(A1\)/);
  });

  it('is JSON-serializable', () => {
    expect(() => JSON.stringify(years)).not.toThrow();
  });
});

describe('validateRows', () => {
  it('flags missing required columns', () => {
    const rows = Array.from({ length: 31_000 }, () => ({ id: '1', year: '2020' }));
    const problems = validateRows(rows);
    expect(problems.join(' ')).toMatch(/missing required column\(s\): make, model/);
  });

  it('flags too few rows', () => {
    expect(validateRows([row({})]).join(' ')).toMatch(/only 1 rows/);
    expect(validateRows([]).length).toBeGreaterThan(0);
  });

  it('flags a high share of unmappable rows and accepts a healthy dataset', () => {
    const good = Array.from({ length: 31_000 }, (_, i) => row({ id: String(i + 1) }));
    expect(validateRows(good)).toEqual([]);
    const bad = good.map((r, i) => (i % 10 === 0 ? { ...r, id: '' } : r));
    expect(validateRows(bad).join(' ')).toMatch(/could not be mapped/);
  });
});
