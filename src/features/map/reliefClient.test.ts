/** Relief tiles still arrive when the worker breaks or there is none, and stopped ones settle at once. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReliefMessage } from './relief.worker';

const PICTURE = { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
const fetchRelief = vi.fn(async () => PICTURE);
vi.mock('./relief', () => ({ fetchRelief }));

class FakeWorker {
  static last: FakeWorker;
  sent: ReliefMessage[] = [];
  terminated = false;
  onmessage?: (e: { data: unknown }) => void;
  onerror?: () => void;
  constructor() {
    FakeWorker.last = this;
  }
  postMessage(m: ReliefMessage) {
    this.sent.push(m);
  }
  terminate() {
    this.terminated = true;
  }
}
const ASK = { url: 'https://example.test/1/2/3', z: 1, y: 3, dark: false };
let loadRelief: typeof import('./reliefClient').loadRelief;
beforeEach(async () => {
  vi.resetModules();
  fetchRelief.mockClear();
  vi.stubGlobal('Worker', FakeWorker);
  ({ loadRelief } = await import('./reliefClient'));
});
afterEach(() => vi.unstubAllGlobals());

it('gets tiles from the worker', async () => {
  const signal = new AbortController().signal;
  const good = loadRelief(ASK, signal);
  const bad = loadRelief(ASK, signal);
  const [a, b] = FakeWorker.last.sent;
  FakeWorker.last.onmessage!({ data: { id: b!.id } });
  FakeWorker.last.onmessage!({ data: { id: a!.id, picture: PICTURE } });
  expect(await good).toBe(PICTURE);
  await expect(bad).rejects.toThrow();
  expect(fetchRelief).not.toHaveBeenCalled();
});

it('stops a tile that is no longer wanted', async () => {
  const stop = new AbortController();
  const tile = loadRelief(ASK, stop.signal);
  stop.abort();
  await expect(tile).rejects.toMatchObject({ name: 'AbortError' });
  const [start, end] = FakeWorker.last.sent;
  expect(end).toEqual({ id: start!.id });
});

it('makes the tiles itself when the worker breaks, or there is none', async () => {
  const signal = new AbortController().signal;
  const tile = loadRelief(ASK, signal);
  FakeWorker.last.onerror!();
  expect(await tile).toBe(PICTURE);
  expect(FakeWorker.last.terminated).toBe(true);
  expect(await loadRelief(ASK, signal)).toBe(PICTURE);
  expect(fetchRelief).toHaveBeenCalledTimes(2);
});
