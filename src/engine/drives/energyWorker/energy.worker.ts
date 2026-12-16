/** Module Web Worker: fuel and time for discovered spirited drives, off the main thread. See core.ts and client.ts. */
import { handleEnergyRequest, type EnergyRequest, type EnergyResponse } from './core';

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<EnergyRequest>) => void) | null;
  postMessage: (msg: EnergyResponse) => void;
};

scope.onmessage = (e) => {
  scope.postMessage(handleEnergyRequest(e.data));
};
