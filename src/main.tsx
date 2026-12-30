import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { watchBootMap } from './bootMap';
import { ErrorBoundary } from './ErrorBoundary';
import { startAccountSync } from './features/account/accountSync';
import { afterPageLoad } from './lazyImport';
import { startScreenHistory } from './shell/screenHistory';

// The shell's styles (tokens, global, App.css) and the header shown before this script runs are in index.html.
// The API preconnect/dns-prefetch links are injected into index.html at build time (see vite.config.ts).

// Settings sync with a signed-in account (does nothing until someone signs in).
startAccountSync();
startScreenHistory();
// The picture of the map in index.html makes way for the real one.
watchBootMap();
// After a reload the last screen is up until the app shows the same; otherwise this only has to be there when the page is left.
if (!import.meta.env.DEV) {
  const start = () => void import('./lastScreen').then((m) => m.startLastScreen(), () => undefined);
  if (document.documentElement.classList.contains('last-screen')) start();
  else afterPageLoad(start);
}

const render = () =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
const { lastScreenPainted } = window as { lastScreenPainted?: Promise<void> };
if (lastScreenPainted) void lastScreenPainted.then(render);
else render();
