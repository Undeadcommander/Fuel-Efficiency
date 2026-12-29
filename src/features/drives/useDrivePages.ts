/**
 * Phone paging, panel/strip fold state, focus restoration, and sheet transitions for SpiritedDrives.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { DriveDiscoveryResponse } from '../../shared/types';
import { enter } from '../../shell/enter';
import { canMorph } from '../../shell/morph';
import { useSheet, type SheetPlace } from '../../shell/Sheet';
import { bringingBack } from '../../state/store';
import { prefersReducedMotion } from '../map/mapEnv';
import { useDrivesUi } from './drivesUiStore';
import { growFrom, turn } from './panelTurn';

interface UseDrivePagesOptions {
  narrow: boolean;
  hasVehicle: boolean;
  status: string;
  baseResponse?: DriveDiscoveryResponse;
  loading: boolean;
  tab: 'nearby' | 'mine';
  prefsOpen: boolean;
  areaOpen: boolean;
  shows: number;
  selectedDriveId?: string;
  mineId?: string;
  rootRef: RefObject<HTMLElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  prefsButtonRef: RefObject<HTMLButtonElement | null>;
}

export function useDrivePages({
  narrow,
  hasVehicle,
  status,
  baseResponse,
  loading,
  tab,
  prefsOpen,
  areaOpen,
  shows,
  selectedDriveId,
  mineId,
  rootRef,
  panelRef,
  prefsButtonRef,
}: UseDrivePagesOptions) {
  const sheet = useSheet(panelRef, narrow && hasVehicle);
  const { go: moveSheet, toTop: panelToTop, place: placeOfPanel, backTo: panelBackTo } = sheet;
  /** On a phone: the picked drive is open in place of the list. */
  const [page, setPage] = useState(() => narrow && useDrivesUi.getState().pageOpen);
  useEffect(() => useDrivesUi.setState({ pageOpen: page }), [page]);
  /** Folded away for more map (on a desktop). */
  const [panelOpen, setPanelOpen] = useState(true);
  const [stripOpen, setStripOpen] = useState(true);
  /** Where the list was when a drive was opened from it. */
  const listPlace = useRef<SheetPlace | undefined>(undefined);
  /** For something else than the list as it was: that place is not gone back to. */
  const leavePage = useCallback(() => {
    listPlace.current = undefined;
    setPage(false);
  }, []);
  // Never hide why a search did not work.
  useEffect(() => {
    if (status !== 'error') return;
    setPanelOpen(true);
    leavePage();
    moveSheet('half');
  }, [status, moveSheet, leavePage]);
  /** Picked on the map: its row is brought into view in the panel. */
  const pendingScrollId = useRef<string | undefined>(undefined);
  // Nothing in the panel stays open across a visit to another step.
  useEffect(() => () => useDrivesUi.getState().reset(), []);
  // The panel's parts replace each other: start each at its top, and give focus back to what opened the preferences.
  const shownPart = `${tab}-${prefsOpen}-${areaOpen}-${shows}`;
  const lastPart = useRef({ part: shownPart, prefsOpen });
  useEffect(() => {
    const last = lastPart.current;
    if (last.part === shownPart) return;
    lastPart.current = { part: shownPart, prefsOpen };
    setPanelOpen(true); // opened from the top bar
    leavePage();
    if (last.prefsOpen && !prefsOpen) {
      // The bar's Mix, or Area where there is no room for it.
      const from = prefsButtonRef.current ? [prefsButtonRef.current] : document.querySelectorAll<HTMLElement>('.tb-item:is([data-part=area], [data-part=mix])');
      from.forEach((el) => el.focus({ preventScroll: true }));
    }
    panelToTop();
    // Forms need the room; a list is read beside the map.
    moveSheet(prefsOpen || areaOpen ? 'full' : 'half');
  }, [shownPart, prefsOpen, areaOpen, panelToTop, moveSheet, leavePage, prefsButtonRef]);
  const openPage = useCallback(() => {
    if (!narrow) return;
    const place = placeOfPanel();
    listPlace.current ??= place;
    // Another drive picked on the map while one is open.
    panelToTop();
    if (place.at === 'peek') moveSheet('half');
    turn(() => setPage(true), 'page');
  }, [narrow, placeOfPanel, panelToTop, moveSheet]);
  const pageOpened = useRef(page);
  useLayoutEffect(() => {
    if (page === pageOpened.current) return;
    pageOpened.current = page;
    const panel = panelRef.current;
    if (page) {
      panelToTop();
      moveSheet('half');
      panel?.querySelector('h1')?.focus({ preventScroll: true });
    } else {
      const place = listPlace.current;
      listPlace.current = undefined;
      panel?.querySelector<HTMLElement>('.dr[aria-current] .dr-row')?.focus({ preventScroll: true });
      if (place) panelBackTo(place);
    }
  }, [page, panelToTop, panelBackTo, moveSheet, panelRef]);

  // A new result set folds the area form away; on a phone it also uncovers the map, to show where they are. Not the ones a
  // reload brings back: everything stays as it was.
  const shownResponse = useRef(baseResponse);
  useEffect(() => {
    if (shownResponse.current === baseResponse) return;
    shownResponse.current = baseResponse;
    if (bringingBack.has('drives')) return;
    useDrivesUi.getState().closeArea();
    leavePage();
    if (!baseResponse) return;
    panelToTop();
    moveSheet('half');
  }, [baseResponse, panelToTop, moveSheet, leavePage]);

  // A search that began on the map (an area was drawn), or below the form: show on a phone that it is running.
  useEffect(() => {
    if (!loading || !narrow || bringingBack.has('drives')) return;
    if (placeOfPanel().at === 'peek') moveSheet('half', true);
    panelRef.current?.querySelector('.sd-status')?.scrollIntoView?.({ block: 'center' });
  }, [loading, narrow, placeOfPanel, moveSheet, panelRef]);

  // Beside the map (on a phone the drive has opened instead).
  useEffect(() => {
    const id = pendingScrollId.current;
    if (!id) return;
    pendingScrollId.current = undefined;
    if (narrow) return;
    const reveal = () =>
      panelRef.current
        ?.querySelector<HTMLElement>(`[data-drive-id="${CSS.escape(id)}"]`)
        ?.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
    if (!canMorph()) return reveal();
    // Once it has unfolded, and the one before it has folded away.
    const t = window.setTimeout(reveal, 400);
    return () => window.clearTimeout(t);
  }, [selectedDriveId, mineId, narrow, panelRef]);

  const showingMine = tab === 'mine';
  // The other tab's list comes from its side; new drives come up.
  const shownList = useRef({ tab, baseResponse });
  const tabHeight = useRef(0);
  useLayoutEffect(() => {
    const last = shownList.current;
    shownList.current = { tab, baseResponse };
    const root = rootRef.current;
    if (last.tab !== tab) {
      if (!narrow) growFrom(panelRef.current, tabHeight.current);
      tabHeight.current = 0;
      enter(root?.querySelectorAll('.sd-head > :is(p:not(.sr-only), .seg ~ *), .sd-head ~ *'), showingMine ? 18 : -18, 0);
    } else if (baseResponse && last.baseResponse !== baseResponse) enter(root?.querySelectorAll('.sd-head > :is(h1, p:not(.sr-only)), .sd-head ~ * > .dr, .ws-strip'));
  }, [tab, showingMine, baseResponse, narrow, rootRef, panelRef]);

  return {
    sheet,
    page,
    setPage,
    openPage,
    panelOpen,
    setPanelOpen,
    stripOpen,
    setStripOpen,
    pendingScrollId,
    tabHeight,
  };
}
