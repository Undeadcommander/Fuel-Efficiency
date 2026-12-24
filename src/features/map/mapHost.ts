/**
 * One map for the whole app. Every screen shows a map that fills the window, so it is made once and handed from screen to
 * screen (`MapHost` in App.tsx, `ScreenMap` in LazyRouteMap.tsx): its tiles stay on screen, and it moves only when a
 * screen has something else to show. Small on purpose: it is part of the startup download, the map is not.
 */
import { createContext, createElement, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { RouteMapProps } from './RouteMap';

type MapComponent = ComponentType<RouteMapProps>;

export interface MapHostHandle {
  /** Holds the map; the screen that shows it puts it in its own layout. */
  el: HTMLElement;
  show: (map: MapComponent, props: RouteMapProps) => void;
}

/** Undefined without a `MapHost` around it (a screen on its own, as in tests): the screen then has its own map. */
export const MapHostContext = createContext<MapHostHandle | undefined>(undefined);

const same = (a: RouteMapProps, b: RouteMapProps) => {
  const keys = Object.keys(a) as Array<keyof RouteMapProps>;
  return keys.length === Object.keys(b).length && keys.every((k) => Object.is(a[k], b[k]));
};

function createHost() {
  const el = document.createElement('div');
  el.style.display = 'contents';
  let shown: { map: MapComponent; props: RouteMapProps } | undefined;
  const listeners = new Set<() => void>();
  return {
    el,
    show(map: MapComponent, props: RouteMapProps) {
      if (shown && shown.map === map && same(shown.props, props)) return;
      shown = { map, props };
      for (const l of listeners) l();
    },
    get: () => shown,
    subscribe(l: () => void) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
}

function HostedMap({ host }: { host: ReturnType<typeof createHost> }) {
  const shown = useSyncExternalStore(host.subscribe, host.get);
  return shown ? createPortal(createElement(shown.map, shown.props), host.el) : null;
}

/** Puts the app's map in the element of the returned ref for as long as that is on the page. */
export function useBorrowedMap() {
  const host = useContext(MapHostContext);
  const place = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const at = place.current;
    if (!host || !at) return;
    at.append(host.el);
    return () => {
      if (host.el.parentNode === at) host.el.remove();
    };
  }, [host]);
  return { host, place };
}

/** While the next screen's code downloads: the map stays as it is, only to look at. */
export function HeldMap() {
  const { place } = useBorrowedMap();
  return createElement('div', { ref: place, className: 'held-map', inert: true });
}

export function MapHost({ children }: { children: ReactNode }) {
  const [host] = useState(createHost);
  return createElement(MapHostContext.Provider, { value: host }, children, createElement(HostedMap, { host }));
}
