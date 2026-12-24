/** Relief tiles from the Web Worker, or made here when there is none (or it broke). */
import type { ReliefPicture, ReliefRequest } from './relief';
import type { ReliefAnswer, ReliefMessage } from './relief.worker';

interface Waiting {
  ask: ReliefRequest;
  signal: AbortSignal;
  resolve: (p: ReliefPicture) => void;
  reject: (err: unknown) => void;
}

let worker: Worker | undefined;
let broken = false;
let lastId = 0;
const waiting = new Map<number, Waiting>();

const here = async (ask: ReliefRequest, signal: AbortSignal) => (await import('./relief')).fetchRelief(ask, signal);

function start(): Worker | undefined {
  if (worker || broken || typeof Worker === 'undefined') return worker;
  try {
    worker = new Worker(new URL('./relief.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    broken = true;
    return undefined;
  }
  worker.onmessage = ({ data: { id, picture } }: MessageEvent<ReliefAnswer>) => {
    const w = waiting.get(id);
    waiting.delete(id);
    if (picture) w?.resolve(picture);
    else w?.reject(new Error('No relief for this tile'));
  };
  worker.onerror = () => {
    worker?.terminate();
    worker = undefined;
    broken = true;
    const left = [...waiting.values()];
    waiting.clear();
    for (const w of left) here(w.ask, w.signal).then(w.resolve, w.reject);
  };
  return worker;
}

export function loadRelief(ask: ReliefRequest, signal: AbortSignal): Promise<ReliefPicture> {
  const w = start();
  if (!w) return here(ask, signal);
  return new Promise((resolve, reject) => {
    const id = ++lastId;
    const send = (msg: ReliefMessage) => w.postMessage(msg);
    waiting.set(id, { ask, signal, resolve, reject });
    signal.addEventListener(
      'abort',
      () => {
        if (!waiting.delete(id)) return;
        send({ id });
        reject(signal.reason);
      },
      { once: true },
    );
    send({ id, ask });
  });
}
