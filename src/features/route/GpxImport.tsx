/** "Follow my exact route": GPX import with a clear way to remove it (WORKSTREAM B). */
import { useRef, useState } from 'react';
import { formatMiles } from '../../shared/units';
import { isInUnitedStates } from '../../shared/usBoundary';
import type { LatLng } from '../../shared/types';
import { downsamplePath, GpxParseError, parseGpx, pathLengthM } from './gpx';
import type { GpxMeta } from './plannerStore';

/** Points sent to the server for a fixed path (it simplifies further for TomTom). */
export const MAX_FIXED_PATH_POINTS = 3000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

export interface ImportedPath {
  points: LatLng[];
  meta: GpxMeta;
}

/** Parses + validates a GPX document; throws an Error with a user-facing message. */
export function importGpxText(xml: string, fileName: string): ImportedPath {
  const parsed = parseGpx(xml);
  const points = downsamplePath(parsed.points, MAX_FIXED_PATH_POINTS);
  const outside = points.find((p) => !isInUnitedStates(p));
  if (outside) {
    throw new Error(
      `This route leaves the United States near ${outside.lat.toFixed(3)}, ${outside.lng.toFixed(3)}. Route planning works only inside the US.`,
    );
  }
  return {
    points,
    meta: {
      name: parsed.name,
      rawPointCount: parsed.rawPointCount,
      keptPointCount: points.length,
      source: parsed.source,
      fileName,
      path: points,
    },
  };
}

export function GpxImport({
  fixedPath,
  meta,
  disabled,
  onImport,
  onRemove,
}: {
  fixedPath?: LatLng[];
  meta?: GpxMeta;
  disabled?: boolean;
  onImport: (path: ImportedPath) => void;
  onRemove: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setError(undefined);
    if (file.size > MAX_FILE_BYTES) {
      setError('That file is larger than 25 MB. Export a shorter track and try again.');
      return;
    }
    setBusy(true);
    try {
      onImport(importGpxText(await file.text(), file.name));
    } catch (e) {
      setError(e instanceof GpxParseError || e instanceof Error ? e.message : 'Could not read that file.');
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  if (fixedPath && fixedPath.length > 1) {
    return (
      <div className="rp-gpx panel stack gap-sm" aria-live="polite">
        <div className="row between wrap gap-sm">
          <div className="stack gap-xs">
            <span className="eyebrow">Following your exact route</span>
            <strong>{meta?.name || meta?.fileName || 'Imported route'}</strong>
            <span className="subtle">
              {formatMiles(pathLengthM(fixedPath))} · {(meta?.rawPointCount ?? fixedPath.length).toLocaleString('en-US')} GPS points
              {meta && meta.keptPointCount < meta.rawPointCount ? ` (simplified to ${meta.keptPointCount.toLocaleString('en-US')})` : ''}
            </span>
          </div>
          <button type="button" className="btn sm danger" onClick={onRemove}>
            Remove imported route
          </button>
        </div>
        <span className="subtle">
          The plan follows this path instead of choosing roads. Remove it to edit stops or let the app pick the most
          efficient route.
        </span>
      </div>
    );
  }

  return (
    <div className="rp-gpx stack gap-xs">
      <div className="row wrap gap-sm">
        <button type="button" className="btn sm" disabled={disabled || busy} onClick={() => fileRef.current?.click()}>
          {busy ? <span className="spinner" aria-hidden /> : <span aria-hidden>⤒</span>} Import GPX route…
        </button>
        <span className="subtle">Follow your exact route from a GPS app or bike computer.</span>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept=".gpx,application/gpx+xml,application/xml,text/xml"
        className="sr-only"
        tabIndex={-1}
        aria-label="GPX file"
        onChange={(e) => void onFile(e.target.files?.[0])}
      />
      {error && (
        <div className="alert danger" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
