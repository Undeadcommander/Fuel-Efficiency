/** Module Web Worker: scores routes and builds the drive plan off the main thread. See worker-core.ts. */
import { createWorkerState, handleMessage, type WorkerRequest, type WorkerResponse } from './worker-core';

const state = createWorkerState();
const scope = self as unknown as {
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (msg: WorkerResponse) => void;
};

scope.onmessage = (e) => {
  scope.postMessage(handleMessage(state, e.data));
};
