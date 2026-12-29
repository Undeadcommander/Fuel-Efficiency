/**
 * Sliding-window and fixed-interval request pacers (FIFO, foreground-priority,
 * abortable without leaking slots, Worker-safe per-waiter timers).
 */
import { UpstreamError } from './http';

/**
 * Sliding-window pacer: at most `limit` calls start in any `windowMs`, at
 * least `minGapMs` apart. Waiters are served FIFO; an aborted waiter leaves the
 * queue without taking a slot, so the callers behind it move up (cancelled
 * hedges never delay later calls). The backlog is capped, so a burst can't
 * queue minutes of work behind it.
 *
 * Every waiter arms its own timer (created in its own request's context) and
 * any of them drains the queue. On Cloudflare Workers a timer dies with the
 * request that created it, so one shared timer armed by an ended request
 * would strand every waiter behind it.
 */
export type PacerPriority = 'foreground' | 'background';

export class WindowPacer {
  /** Start times of recent grants, oldest first (at most `limit` kept). */
  private readonly grants: number[] = [];
  private readonly waiters: Array<{ priority: PacerPriority; grant: () => void }> = [];

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxQueue = 8,
    private readonly minGapMs = 0,
  ) {}

  /** Earliest time a new call may start, from the recorded grants alone. */
  private nextFreeAt(now: number): number {
    while (this.grants.length > this.limit) this.grants.shift();
    let t = now;
    if (this.grants.length >= this.limit) t = Math.max(t, this.grants[this.grants.length - this.limit] + this.windowMs);
    const last = this.grants[this.grants.length - 1];
    if (last !== undefined) t = Math.max(t, last + this.minGapMs);
    return t;
  }

  /** Waiting callers (tests, diagnostics). */
  get queued(): number {
    return this.waiters.length;
  }

  wait(signal?: AbortSignal, priority: PacerPriority = 'foreground'): Promise<void> {
    if (signal?.aborted) return Promise.reject(new UpstreamError('request was cancelled', 'pacer'));
    const now = Date.now();
    const free = this.nextFreeAt(now);
    const hasHigherOrEqualQueued =
      priority === 'background' ? this.waiters.length > 0 : this.waiters.some((w) => w.priority === 'foreground');
    if (!hasHigherOrEqualQueued && free <= now) {
      this.grants.push(now);
      return Promise.resolve();
    }
    // Slots ahead of this caller: foreground callers only count foreground waiters so background prefetch can never
    // crowd out a user-initiated request with 503.
    const queuedAhead =
      priority === 'foreground' ? this.waiters.filter((w) => w.priority === 'foreground').length : this.waiters.length;
    if (queuedAhead + (free > now ? 1 : 0) >= this.maxQueue) {
      return Promise.reject(new UpstreamError('provider is busy; try again shortly', 'pacer', 503));
    }
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stopTimer = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      };
      const waiter = {
        priority,
        grant: () => {
          stopTimer();
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const arm = () => {
        const at = Date.now();
        timer = setTimeout(
          () => {
            timer = undefined;
            this.drain();
            if (this.waiters.includes(waiter)) arm();
          },
          Math.max(0, this.nextFreeAt(at) - at),
        );
      };
      const onAbort = () => {
        stopTimer();
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1); // never granted: no slot is used
        reject(new UpstreamError('request was cancelled', 'pacer'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (priority === 'foreground') {
        // Insert behind existing foreground waiters, ahead of background waiters.
        const firstBg = this.waiters.findIndex((w) => w.priority === 'background');
        if (firstBg >= 0) this.waiters.splice(firstBg, 0, waiter);
        else this.waiters.push(waiter);
      } else {
        this.waiters.push(waiter);
      }
      arm();
    });
  }

  /** Grants every waiter whose slot has come, foreground FIFO before background FIFO. Any waiter's timer may call it. */
  private drain(): void {
    const now = Date.now();
    while (this.waiters.length && this.nextFreeAt(now) <= now) {
      this.grants.push(now);
      this.waiters.shift()!.grant();
    }
  }
}

/**
 * Spaces calls to a polite provider (e.g. Nominatim: 1 request/second): one
 * call per `intervalMs`, FIFO, abortable without leaking a slot, capped backlog.
 */
export class MinInterval extends WindowPacer {
  constructor(intervalMs: number, maxQueue = 8) {
    super(1, intervalMs, maxQueue);
  }
}
