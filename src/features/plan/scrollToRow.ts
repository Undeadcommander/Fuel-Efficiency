/**
 * Brings a row of the plan's long lists to the middle of the card at once. The rows on the way only get their real heights
 * as they are drawn (`content-visibility`), which moves the row again: it is followed for a few frames.
 */
export function scrollToRow(scroller: HTMLElement, row: HTMLElement, frames = 8): void {
  const box = row.getBoundingClientRect();
  if (!row.isConnected) return;
  const by = box.top - scroller.getBoundingClientRect().top - (scroller.clientHeight - box.height) / 2;
  if (Math.abs(by) > 1) scroller.scrollTop += by;
  if (frames > 1) requestAnimationFrame(() => scrollToRow(scroller, row, frames - 1));
}
