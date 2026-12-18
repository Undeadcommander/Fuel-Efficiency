/**
 * Google Identity Services ("Sign in with Google"), loaded only when the sign-in panel opens, never at start-up.
 * https://developers.google.com/identity/gsi/web/guides/display-button
 */

export const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';

interface GoogleId {
  initialize(config: { client_id: string; callback: (r: { credential?: string }) => void; auto_select?: boolean; itp_support?: boolean }): void;
  renderButton(
    parent: HTMLElement,
    options: { type?: 'standard' | 'icon'; theme?: 'outline' | 'filled_blue' | 'filled_black'; size?: 'large' | 'medium' | 'small'; text?: 'signin_with' | 'continue_with'; shape?: 'pill' | 'rectangular'; width?: number; logo_alignment?: 'left' | 'center' },
  ): void;
  disableAutoSelect(): void;
}

declare global {
  interface Window {
    google?: { accounts?: { id?: GoogleId } };
  }
}

let loading: Promise<GoogleId> | undefined;

export function loadGoogleIdentity(): Promise<GoogleId> {
  if (window.google?.accounts?.id) return Promise.resolve(window.google.accounts.id);
  return (loading ??= new Promise<GoogleId>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GIS_SCRIPT_URL;
    script.async = true;
    script.onload = () => {
      const id = window.google?.accounts?.id;
      if (id) resolve(id);
      else reject(new Error('Google sign-in didn’t load'));
    };
    script.onerror = () => {
      loading = undefined;
      script.remove();
      reject(new Error('Google sign-in didn’t load'));
    };
    document.head.appendChild(script);
  }));
}

let preconnected = false;

/**
 * Opens the connection to Google early when the user points at or focuses "Sign in", so the script download that
 * follows the click skips DNS, TCP and TLS. A preconnect sends no HTTP request, so nothing reaches Google until the
 * sign-in panel actually opens. No `crossorigin`: the script and the button iframe load without CORS.
 */
export function preconnectGoogleIdentity(): void {
  if (preconnected || typeof document === 'undefined' || window.google?.accounts?.id) return;
  preconnected = true;
  const link = document.createElement('link');
  link.rel = 'preconnect';
  link.href = new URL(GIS_SCRIPT_URL).origin;
  document.head.appendChild(link);
}

let initializedFor: string | undefined;
let onCredential: ((credential: string) => void) | undefined;

/** GIS accepts button widths of 200-400 px. */
const buttonWidth = (parent: HTMLElement) => Math.round(Math.min(400, Math.max(200, parent.clientWidth || 300)));

/**
 * Resolves once Google's button iframe has loaded and GIS has sized it. Until then GIS shows an unstyled fallback (a
 * huge "G" logo and doubled label), so the caller keeps the host hidden behind a placeholder. Gives up after
 * `timeoutMs` and resolves anyway, so a slow network never hides the button for good. Aborting `signal` stops every
 * watcher (observer, load listener, frame loop, timer) at once.
 */
function whenButtonReady(parent: HTMLElement, signal?: AbortSignal, timeoutMs = 4_000): Promise<void> {
  return new Promise((resolve) => {
    let observer: MutationObserver | undefined;
    let raf: number | undefined;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      observer?.disconnect();
      clearTimeout(timer);
      if (raf !== undefined) cancelAnimationFrame(raf);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    signal?.addEventListener('abort', finish, { once: true });
    // GIS sizes the iframe by postMessage shortly after it loads (it starts at 0x0): wait for a real size.
    const whenSized = (frame: HTMLIFrameElement) => {
      if (done) return;
      if (frame.offsetWidth > 0 && frame.offsetHeight > 0) raf = requestAnimationFrame(finish);
      else raf = requestAnimationFrame(() => whenSized(frame));
    };
    const watch = (frame: HTMLIFrameElement) => frame.addEventListener('load', () => whenSized(frame), { once: true, signal });
    const frame = parent.querySelector('iframe');
    if (frame) return watch(frame);
    observer = new MutationObserver(() => {
      const f = parent.querySelector('iframe');
      if (f) {
        observer?.disconnect();
        watch(f);
      }
    });
    observer.observe(parent, { childList: true, subtree: true });
  });
}

/**
 * Renders Google's button into `parent`; `callback` gets the ID token after the user picks an account. Resolves when
 * the button is ready to show (see whenButtonReady). Once `signal` is aborted (the dialog closed) it renders nothing
 * and keeps no watchers running.
 */
export async function renderGoogleButton(
  parent: HTMLElement,
  clientId: string,
  callback: (credential: string) => void,
  dark: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const id = await loadGoogleIdentity();
  if (signal?.aborted || !parent.isConnected) return;
  onCredential = callback;
  if (initializedFor !== clientId) {
    id.initialize({ client_id: clientId, callback: (r) => r.credential && onCredential?.(r.credential), itp_support: true });
    initializedFor = clientId;
  }
  parent.replaceChildren();
  const ready = whenButtonReady(parent, signal);
  id.renderButton(parent, {
    type: 'standard',
    theme: dark ? 'filled_black' : 'outline',
    size: 'large',
    text: 'signin_with',
    shape: 'pill',
    logo_alignment: 'left',
    width: buttonWidth(parent),
  });
  await ready;
}

/** After sign-out: don't sign the same account straight back in. */
export function disableGoogleAutoSelect(): void {
  window.google?.accounts?.id?.disableAutoSelect();
}
