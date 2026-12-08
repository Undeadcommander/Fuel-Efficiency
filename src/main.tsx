import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'leaflet/dist/leaflet.css';
import './styles/tokens.css';
import './styles/global.css';
import './App.css';
import { App } from './App';
import { ErrorBoundary } from './ErrorBoundary';

// The API preconnect/dns-prefetch links are injected into index.html at build time (see vite.config.ts).

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
