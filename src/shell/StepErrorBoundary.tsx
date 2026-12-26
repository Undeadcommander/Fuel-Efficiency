import { Component, Fragment, type ReactNode } from 'react';
import { isChunkLoadError } from '../lazyImport';
import { resetFailedLazyScreens } from '../lazyScreens';
import { reloadKeepingTrip } from '../state/store';

/** Isolates a lazy step chunk failure so a flaky network or post-deploy hash mismatch never takes down the whole app.
 * `optional`: show nothing in its place; `part`: it is a dropdown, not the screen. */
export class StepErrorBoundary extends Component<
  { resetKey: string; optional?: boolean; part?: boolean; children: ReactNode },
  { failed: boolean; chunkError: boolean; attempt: number; busy: boolean; unreachable: boolean }
> {
  state = { failed: false, chunkError: false, attempt: 0, busy: false, unreachable: false };

  constructor(props: { resetKey: string; optional?: boolean; part?: boolean; children: ReactNode }) {
    super(props);
    // A boundary mounting fresh (e.g. the optional RatePlannedDrive one on re-entering the plan) retries chunks that
    // failed earlier; otherwise React.lazy's cached rejection would hide that screen until a full reload.
    resetFailedLazyScreens();
  }

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, chunkError: isChunkLoadError(error) };
  }

  /** Bumped when the step changes or the boundary goes away, so a retry still waiting on the network gives up. */
  private generation = 0;

  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey === this.props.resetKey) return;
    this.generation++;
    if (this.state.failed || this.state.busy) {
      resetFailedLazyScreens();
      this.setState({ failed: false, chunkError: false, busy: false, unreachable: false });
    }
  }

  componentWillUnmount() {
    this.generation++;
  }

  private retryInPage = () => {
    resetFailedLazyScreens();
    this.setState((s) => ({ failed: false, attempt: s.attempt + 1, busy: false }));
  };

  /** A failed chunk only loads again after a reload (Chromium keeps the failure), so reload, keeping the trip. */
  private retry = async () => {
    if (!this.state.chunkError) return this.retryInPage();
    const gen = this.generation;
    this.setState({ busy: true });
    if (await reloadKeepingTrip({ stillValid: () => gen === this.generation })) return;
    if (gen !== this.generation) return;
    // Still unreachable (or just reloaded): try in this page, which also works in browsers that don't keep failures.
    this.setState({ unreachable: true });
    this.retryInPage();
  };

  render() {
    if (this.state.failed) {
      if (this.props.optional) return null;
      return (
        <section className={`${this.props.part ? 'load-failed' : 'app-message'} stack gap-sm`} role="alert">
          <h2>{this.props.part ? 'Couldn’t load this' : 'Couldn’t load this screen'}</h2>
          <p className="muted">
            {this.state.unreachable
              ? 'Still can’t reach Throttle Coach. Try again once you’re back online; your trip is kept.'
              : 'Check your connection and try again, or reload the page if an update was just deployed.'}
          </p>
          <div className="row gap-sm">
            <button type="button" className="btn primary" disabled={this.state.busy} onClick={() => void this.retry()}>
              {this.state.busy ? 'Trying…' : 'Try again'}
            </button>
            <button
              type="button"
              className="btn ghost"
              onClick={() => void reloadKeepingTrip({ force: true })}
            >
              Reload page
            </button>
          </div>
        </section>
      );
    }
    return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
  }
}
