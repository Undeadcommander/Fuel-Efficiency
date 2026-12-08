import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'leaflet/dist/leaflet.css';
import './styles/tokens.css';
import './styles/global.css';
import './App.css';
import { API_BASE } from './api/client';
import { App } from './App';
import { ErrorBoundary } from './ErrorBoundary';

if (API_BASE && typeof document !== 'undefined') {
  const alreadyLinked = Array.from(document.head.querySelectorAll('link[rel="preconnect"]')).some(
    (el) => el.getAttribute('href') === API_BASE,
  );
  if (!alreadyLinked) {
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = API_BASE;
    link.crossOrigin = 'anonymous';
    document.head.appendChild(link);
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
