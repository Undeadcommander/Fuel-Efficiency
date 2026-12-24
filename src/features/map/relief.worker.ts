/** Module Web Worker: downloads and shades relief tiles, so moving the map never waits for them. */
import { fetchRelief, type ReliefPicture, type ReliefRequest } from './relief';

/** `ask` starts a tile, or stops it when left out. */
export interface ReliefMessage {
  id: number;
  ask?: ReliefRequest;
}
/** `picture` is left out when the tile could not be had. */
export interface ReliefAnswer {
  id: number;
  picture?: ReliefPicture;
}

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<ReliefMessage>) => void) | null;
  postMessage: (msg: ReliefAnswer, transfer?: Transferable[]) => void;
};
const loading = new Map<number, AbortController>();

scope.onmessage = ({ data: { id, ask } }) => {
  if (!ask) {
    loading.get(id)?.abort();
    loading.delete(id);
    return;
  }
  const stop = new AbortController();
  loading.set(id, stop);
  fetchRelief(ask, stop.signal)
    .then(
      (picture) => scope.postMessage({ id, picture }, [picture.pixels.buffer]),
      () => {
        if (!stop.signal.aborted) scope.postMessage({ id });
      },
    )
    .finally(() => loading.delete(id));
};
