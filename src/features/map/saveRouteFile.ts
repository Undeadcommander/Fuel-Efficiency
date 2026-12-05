/**
 * Hands a route file to the user: the share sheet where the browser can share files (iPhone/iPad Safari, so it
 * goes straight to OsmAnd, Kurviger…), otherwise a plain download (Android opens it from the download, desktops
 * keep it for a phone or GPS unit). Chrome's share sheet does not accept .gpx files, so Android downloads.
 */
export type SaveOutcome = 'shared' | 'downloaded' | 'cancelled';

/** Must run inside a click handler: the share sheet needs the user's tap. */
export async function saveRouteFile(text: string, fileName: string, mime: string, title: string): Promise<SaveOutcome> {
  const blob = new Blob([text], { type: mime });
  if (typeof File !== 'undefined' && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    const file = new File([blob], fileName, { type: mime });
    let canShare = false;
    try {
      canShare = navigator.canShare?.({ files: [file] }) ?? false;
    } catch {
      canShare = false;
    }
    // Only phones and tablets: on a desktop the share sheet is a detour from just saving the file.
    const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    if (canShare && touch) {
      try {
        await navigator.share({ files: [file], title });
        return 'shared';
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return 'cancelled';
        // Anything else (e.g. the tap no longer counts as user activation): fall back to a download.
      }
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // Give the browser a moment to start the download before the URL goes away.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  return 'downloaded';
}
