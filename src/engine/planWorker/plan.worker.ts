/** Module Web Worker: scores routes and builds the drive plan off the main thread. See worker-core.ts. */
import { createWorkerState, handleMessage, type WorkerRequest, type WorkerResponse } from './worker-core';

const state = createWorkerState();
const scope = self as unknown as {
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (msg: WorkerResponse, transfer?: Transferable[]) => void;
};

scope.onmessage = (e) => {
  const res = handleMessage(state, e.data);
  scope.postMessage(res, res.type === 'result' && res.plan ? [res.plan.profile.buffer] : []);
};
scope.postMessage({ type: 'ready' });
