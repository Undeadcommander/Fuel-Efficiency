/** Top-level safety net: a render error shows a recovery card instead of a blank page. PARENT-OWNED. */
import { Component, type ErrorInfo, type ReactNode } from 'react';

const STORAGE_KEY = 'throttle-coach';

interface State {
  error?: Error;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = {};

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[app] render error:', error.message, info.componentStack?.split('\n').slice(0, 4).join('\n'));
  }

  private resetSavedData = () => {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* storage blocked: reload still clears in-memory state */
    }
    window.location.reload();
  };

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="app">
        <section className="card" role="alert" style={{ maxWidth: 560, margin: '48px auto' }}>
          <h2>Something went wrong</h2>
          <p className="muted">
            Throttle Coach hit an unexpected error. Trying again usually works. If it keeps happening, reset your saved
            car and settings.
          </p>
          <div className="row wrap gap-sm">
            <button type="button" className="btn primary" onClick={() => this.setState({ error: undefined })}>
              Try again
            </button>
            <button type="button" className="btn" onClick={this.resetSavedData}>
              Reset saved data
            </button>
          </div>
        </section>
      </div>
    );
  }
}
