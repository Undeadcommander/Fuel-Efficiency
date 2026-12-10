/**
 * Powertrain groupings shared by the engines and the UI. Use these instead of comparing `Powertrain` strings, so a
 * new powertrain type lands in every group it belongs to.
 */
import type { Powertrain } from './types';

/** Only electric motors drive the wheels: battery EVs, fuel-cell cars and extended-range EVs. No gears, no engine rpm. */
export const isMotorDriven = (p: Powertrain): boolean => p === 'electric' || p === 'hydrogen' || p === 'extended-range-ev';

/** An engine that can drive the wheels, helped by a traction battery: hybrids and plug-in hybrids. */
export const isHybridDrive = (p: Powertrain): boolean => p === 'hybrid' || p === 'plugin-hybrid';

/** Has a gas engine and a plug, rated by EPA with an electric range plus gas MPG: plug-in hybrids and extended-range EVs. */
export const isPlugInGasElectric = (p: Powertrain): boolean => p === 'plugin-hybrid' || p === 'extended-range-ev';

/** Charges from a plug. */
export const isPluggable = (p: Powertrain): boolean => p === 'electric' || isPlugInGasElectric(p);
