/** Turns to another page in the left panel (the preferences, a drive on a phone), and back from it (morph.ts). */
import { canMorph, morph } from '../../shell/morph';
import { FOLD_MS } from '../../shell/Unfold';
import { useAppStore } from '../../state/store';
import { useDrivesUi } from './drivesUiStore';

export function turn(update: () => void, kind: 'page' | 'back'): void {
  // Folded away it slides in with the new page already on it.
  if (document.querySelector('.sd.is-map-only')) update();
  else morph(update, kind);
}

/** The dropdown lies over the panel: it has as good as folded away by then. */
const FROM_BAR_MS = 200;

/** From a dropdown of the top bar. */
export function openPrefsFromBar(): void {
  const open = () => turn(useDrivesUi.getState().openPrefs, 'page');
  if (!canMorph()) return open();
  window.setTimeout(() => useAppStore.getState().step === 'drives' && open(), FROM_BAR_MS);
}

/** The panel goes from its last height to the one its new content needs. */
export function growFrom(panel: HTMLElement | null, height: number): void {
  const to = panel?.offsetHeight;
  if (!panel || !height || height === to || !canMorph()) return;
  panel.animate([{ height: `${height}px` }, { height: `${to}px` }], { duration: 360, easing: 'cubic-bezier(0.2, 0.85, 0.25, 1)' });
}

/** A picked row stays under the pointer while it unfolds and the open one above it folds away. */
export function holdRow(panel: HTMLElement | null, id: string): void {
  const row = panel?.querySelector<HTMLElement>(`[data-drive-id="${CSS.escape(id)}"]`);
  if (!panel || !row || !canMorph()) return;
  const at = row.getBoundingClientRect().top;
  const until = performance.now() + FOLD_MS + 60;
  let stop = false;
  const release = () => (stop = true);
  panel.addEventListener('wheel', release, { once: true, passive: true });
  const hold = () => {
    if (stop || !row.isConnected) return;
    panel.scrollTop += row.getBoundingClientRect().top - at;
    if (performance.now() < until) requestAnimationFrame(hold);
    else panel.removeEventListener('wheel', release);
  };
  requestAnimationFrame(hold);
}
