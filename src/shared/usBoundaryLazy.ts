/**
 * The US border check for screens that must open fast: the border itself is 46 kB of download, so it loads once there
 * is a point to check. The server and the store check every trip as well, so "not loaded yet" never lets one through.
 */
import { useEffect, useState } from 'react';
import type { LatLng } from './types';

let check: ((p: LatLng) => boolean) | undefined;
let pending: Promise<(p: LatLng) => boolean> | undefined;

/** Whether the border is here or on its way. */
export const usBoundaryStarted = () => Boolean(pending);

export function loadUsBoundary(): Promise<(p: LatLng) => boolean> {
  return (pending ??= import('./usBoundary').then(
    (m) => (check = m.isInUnitedStates),
    (err: unknown) => {
      pending = undefined;
      throw err;
    },
  ));
}

/** True once the border is loaded and `p` lies outside it. */
export const knownOutsideUs = (p: LatLng): boolean => (check ? !check(p) : false);

/** Loads the border when `needed`, and re-renders the component once it is there (or can't be had). */
export function useUsBoundary(needed: boolean): 'loading' | 'ready' | 'failed' {
  const [failed, setFailed] = useState(false);
  const [, setLoaded] = useState(Boolean(check));
  useEffect(() => {
    if (!needed || check) return;
    let alive = true;
    setFailed(false);
    loadUsBoundary().then(
      () => alive && setLoaded(true),
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
    };
  }, [needed]);
  return check ? 'ready' : failed ? 'failed' : 'loading';
}
