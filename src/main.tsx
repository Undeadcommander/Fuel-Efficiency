import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { watchBootMap } from './bootMap';
import { ErrorBoundary } from './ErrorBoundary';
import { startAccountSync } from './features/account/accountSync';

// The shell's styles (tokens, global, App.css) and the header shown before this script runs are in index.html.
// The API preconnect/dns-prefetch links are injected into index.html at build time (see vite.config.ts).

// Settings sync with a signed-in account (does nothing until someone signs in).
startAccountSync();
// The picture of the map in index.html makes way for the real one.
watchBootMap();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
