import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'leaflet/dist/leaflet.css';
import './styles/tokens.css';
import './styles/global.css';
import './App.css';
import { App } from './App';
import { ErrorBoundary } from './ErrorBoundary';
import { startAccountSync } from './features/account/accountSync';

// The API preconnect/dns-prefetch links are injected into index.html at build time (see vite.config.ts).

// Settings sync with a signed-in account (does nothing until someone signs in).
startAccountSync();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
