/** Shared Express route helpers. */
import type { Response } from 'express';

/** Aborts upstream work when the client goes away before we answer. */
export function clientAbort(res: Response): AbortSignal {
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) ac.abort();
  });
  return ac.signal;
}
