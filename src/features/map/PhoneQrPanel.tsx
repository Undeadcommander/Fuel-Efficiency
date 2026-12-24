import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { encode } from 'uqr';
import { useDismiss } from '../../shell/useDismiss';
import './PhoneQrPanel.css';

export interface PhoneQrPanelProps {
  googleUrl: string;
  appleUrl: string;
  routeName: string;
  /** Optional status text shown beneath the QR (e.g. checking/verified note). */
  statusNote?: string;
  /** Optional button size matching OpenInMaps ('sm'). */
  size?: 'sm';
  /** Optional callback fired when the panel is opened (lets OpenInMaps trigger a route check). */
  onOpen?: () => void;
  /** The main action of its row: a filled button, with the code in a popover that closes on a press outside. */
  primary?: boolean;
}

type MapApp = 'google' | 'apple';

const BORDER = 4;

function buildQr(text: string): { total: number; d: string } | null {
  try {
    // ECC 'L' keeps dense 9-stop map URLs at a lower QR version so modules stay larger and easier to scan on screen.
    const { size, data } = encode(text, { ecc: 'L' });
    const total = size + BORDER * 2;
    let d = '';
    for (let y = 0; y < size; y++) {
      const row = data[y];
      let x = 0;
      while (x < size) {
        if (!row[x]) {
          x++;
          continue;
        }
        const start = x;
        while (x < size && row[x]) x++;
        d += `M${start + BORDER} ${y + BORDER}h${x - start}v1h${start - x}z`;
      }
    }
    return { total, d };
  } catch {
    return null;
  }
}

export function PhoneQrPanel({ googleUrl, appleUrl, routeName, statusNote, size, onOpen, primary = false }: PhoneQrPanelProps) {
  const [open, setOpen] = useState(false);
  const [app, setApp] = useState<MapApp>('google');
  const [copyMsg, setCopyMsg] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const dismiss = useCallback(() => setOpen(false), []);
  useDismiss(open && primary, dismiss, root, triggerRef);

  const activeUrl = app === 'google' ? googleUrl : appleUrl;
  const appLabel = app === 'google' ? 'Google Maps' : 'Apple Maps';
  // Encoded only while the panel is open: every drive card mounts one of these, and a QR encode is costly.
  const qr = useMemo(() => (open ? buildQr(activeUrl) : null), [open, activeUrl]);

  useEffect(() => {
    setCopyMsg('');
  }, [app, open]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const toggle = () => {
    if (open) {
      setOpen(false);
    } else {
      setOpen(true);
      onOpen?.();
    }
  };

  const copy = async () => {
    try {
      if (!navigator.clipboard) throw new Error('no clipboard');
      await navigator.clipboard.writeText(activeUrl);
      setCopyMsg('Link copied.');
    } catch {
      setCopyMsg('Could not copy link.');
    }
  };

  return (
    <div
      ref={root}
      className={`phone-qr ${primary ? 'is-popover' : ''}`}
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          e.stopPropagation();
          close();
        }
      }}
    >
      <button
        type="button"
        ref={triggerRef}
        className={`btn${size === 'sm' ? ' sm' : ''}${primary ? ' primary' : ''}`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={toggle}
      >
        Send to phone
      </button>

      {open && (
        <div
          id={panelId}
          role="group"
          aria-label={`QR code for ${routeName}`}
          className="phone-qr-panel panel"
        >
          <div className="row wrap phone-qr-head">
            <button
              type="button"
              className="btn sm"
              aria-pressed={app === 'google'}
              onClick={() => setApp('google')}
            >
              Google Maps
            </button>
            <button
              type="button"
              className="btn sm"
              aria-pressed={app === 'apple'}
              onClick={() => setApp('apple')}
            >
              Apple Maps
            </button>
            <button type="button" className="btn sm phone-qr-close" aria-label="Close QR code" onClick={close}>
              Close
            </button>
          </div>

          {qr ? (
            <svg
              role="img"
              aria-label={`QR code to open ${routeName} in ${appLabel}`}
              viewBox={`0 0 ${qr.total} ${qr.total}`}
              className="phone-qr-svg"
            >
              <rect className="phone-qr-bg" x={0} y={0} width={qr.total} height={qr.total} />
              <path className="phone-qr-fg" d={qr.d} />
            </svg>
          ) : (
            <p className="muted">Could not create a QR code for this link. Use Copy link instead.</p>
          )}

          <p className="muted phone-qr-caption">Scan with your phone camera to open in {appLabel}.</p>
          {statusNote && <p className="subtle phone-qr-note">{statusNote}</p>}

          <div className="row wrap phone-qr-actions">
            <button type="button" className="btn sm" onClick={copy}>
              Copy link
            </button>
            <span role="status" className="subtle">
              {copyMsg}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
