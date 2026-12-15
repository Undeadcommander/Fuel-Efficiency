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

let initializedFor: string | undefined;
let onCredential: ((credential: string) => void) | undefined;

/** Renders Google's button into `parent`; `callback` gets the ID token after the user picks an account. */
export async function renderGoogleButton(parent: HTMLElement, clientId: string, callback: (credential: string) => void, dark: boolean): Promise<void> {
  const id = await loadGoogleIdentity();
  onCredential = callback;
  if (initializedFor !== clientId) {
    id.initialize({ client_id: clientId, callback: (r) => r.credential && onCredential?.(r.credential), itp_support: true });
    initializedFor = clientId;
  }
  parent.replaceChildren();
  id.renderButton(parent, { type: 'standard', theme: dark ? 'filled_black' : 'outline', size: 'large', text: 'signin_with', shape: 'pill', width: 260 });
}

/** After sign-out: don't sign the same account straight back in. */
export function disableGoogleAutoSelect(): void {
  window.google?.accounts?.id?.disableAutoSelect();
}
