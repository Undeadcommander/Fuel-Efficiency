import type { Prices } from '../types';

/** Baseline fuel/electricity prices used across route, drive, and worker tests (independent of app defaults). */
export const FIXTURE_PRICES: Prices = {
  gasUsdPerGal: 3.15,
  dieselUsdPerGal: 3.7,
  electricityUsdPerKwh: 0.17,
};

/** Higher fuel/electricity price set used by cue/control calibration tests (independent of app defaults). */
export const CUE_FIXTURE_PRICES: Prices = {
  gasUsdPerGal: 3.5,
  dieselUsdPerGal: 4.0,
  electricityUsdPerKwh: 0.18,
};
