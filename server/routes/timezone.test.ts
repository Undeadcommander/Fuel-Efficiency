import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app';

let base = '';
let close: () => void = () => {};

beforeAll(async () => {
  const server = createApp().listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close());

describe('GET /api/geocode/timezone', () => {
  it.each([
    [37.4419, -122.143, 'America/Los_Angeles'],
    [40.7128, -74.006, 'America/New_York'],
    [33.4484, -112.074, 'America/Phoenix'],
    [21.3069, -157.8583, 'Pacific/Honolulu'],
    [61.2181, -149.9003, 'America/Anchorage'],
  ])('(%f, %f) -> %s', async (lat, lng, zone) => {
    const res = await fetch(`${base}/api/geocode/timezone?lat=${lat}&lng=${lng}`);
    expect(res.status).toBe(200);
    expect((await res.json()).timeZone).toBe(zone);
  });

  it('rejects bad coordinates', async () => {
    const res = await fetch(`${base}/api/geocode/timezone?lat=abc&lng=1`);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('BAD_REQUEST');
  });
});
