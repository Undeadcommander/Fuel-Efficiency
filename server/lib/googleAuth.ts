/**
 * Verifies a "Sign in with Google" ID token (an RS256 JWT) with WebCrypto, which both Node and Workers have:
 * signature against Google's published keys, then iss, aud (our client id), exp/iat. No dependency.
 * https://developers.google.com/identity/gsi/web/guides/verify-google-id-token
 */

export const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
/** Clock skew allowed between Google and this server. */
const SKEW_S = 60;
/** Key cache lifetime when Google's response has no usable max-age. */
const DEFAULT_KEYS_TTL_MS = 60 * 60 * 1000;
/** Minimum time between forced refetches on unknown kid (prevents on-demand upstream fetches). */
const MIN_REFETCH_INTERVAL_MS = 60 * 1000;

export interface GoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  /** https URL on Google's picture host. */
  picture?: string;
}

export class GoogleTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleTokenError';
  }
}

interface Jwk {
  kid: string;
  kty: string;
  alg?: string;
  n: string;
  e: string;
}

export interface GoogleKeySource {
  /** Google's current keys (a JWK set) and how long they may be cached. */
  fetchKeys(): Promise<{ keys: Jwk[]; maxAgeMs: number }>;
}

export const googleKeySource: GoogleKeySource = {
  async fetchKeys() {
    const res = await fetch(GOOGLE_CERTS_URL, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error(`Google keys ${res.status}`);
    const body = (await res.json()) as { keys?: Jwk[] };
    const m = /max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '');
    return { keys: Array.isArray(body.keys) ? body.keys : [], maxAgeMs: m ? Number(m[1]) * 1000 : DEFAULT_KEYS_TTL_MS };
  },
};

// Only settled key data is cached across requests (never a pending promise: a Worker request can't await I/O
// another request started).
let cached: { keys: Jwk[]; until: number; lastRefetchAt: number } | undefined;

export function resetGoogleKeyCache(): void {
  cached = undefined;
}

async function keyFor(kid: string, source: GoogleKeySource, now: number): Promise<Jwk | undefined> {
  let forcedRefetch = false;
  if (cached && cached.until > now) {
    const hit = cached.keys.find((k) => k.kid === kid);
    if (hit) return hit;
    // Unknown kid: allow one forced refetch for legitimate key rotation, then throttle for 60 s.
    if (cached.lastRefetchAt > 0 && now - cached.lastRefetchAt < MIN_REFETCH_INTERVAL_MS) return undefined;
    forcedRefetch = true;
  }
  const fresh = await source.fetchKeys();
  cached = { keys: fresh.keys, until: now + Math.max(60_000, fresh.maxAgeMs), lastRefetchAt: forcedRefetch ? now : 0 };
  return fresh.keys.find((k) => k.kid === kid);
}

const b64urlBytes = (s: string): Uint8Array<ArrayBuffer> => {
  if (s.length % 4 === 1) throw new GoogleTokenError('Malformed token');
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw new GoogleTokenError('Malformed token');
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

function decodePart(s: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
    if (v && typeof v === 'object') return v as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new GoogleTokenError('Malformed token');
}

/** Only this host is allowed by the site's CSP (img-src in public/_headers). */
const PICTURE_ORIGIN = 'https://lh3.googleusercontent.com';

function pictureUrl(x: unknown): string | undefined {
  if (typeof x !== 'string' || x.length > 2_048 || !URL.canParse(x)) return undefined;
  const url = new URL(x);
  return url.origin === PICTURE_ORIGIN ? url.href : undefined;
}

export async function verifyGoogleIdToken(
  token: string,
  opts: { clientId: string; now?: number; keys?: GoogleKeySource },
): Promise<GoogleIdentity> {
  const now = opts.now ?? Date.now();
  if (typeof token !== 'string' || token.length > 8_192) throw new GoogleTokenError('Malformed token');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) throw new GoogleTokenError('Malformed token');
  const [h, p, sig] = parts as [string, string, string];
  const header = decodePart(h);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new GoogleTokenError('Unsupported token');
  const jwk = await keyFor(header.kid, opts.keys ?? googleKeySource, now);
  if (!jwk || jwk.kty !== 'RSA') throw new GoogleTokenError('Unknown signing key');
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(sig), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new GoogleTokenError('Bad signature');

  const c = decodePart(p);
  const nowS = now / 1000;
  if (typeof c.iss !== 'string' || !ISSUERS.has(c.iss)) throw new GoogleTokenError('Wrong issuer');
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(opts.clientId)) throw new GoogleTokenError('Wrong audience');
  if (typeof c.exp !== 'number' || c.exp + SKEW_S < nowS) throw new GoogleTokenError('Expired token');
  if (typeof c.iat === 'number' && c.iat - SKEW_S > nowS) throw new GoogleTokenError('Token from the future');
  if (typeof c.sub !== 'string' || !c.sub || c.sub.length > 255) throw new GoogleTokenError('No subject');
  if (typeof c.email !== 'string' || !c.email || c.email.length > 320) throw new GoogleTokenError('No email');
  return {
    sub: c.sub,
    email: c.email,
    emailVerified: c.email_verified === true || c.email_verified === 'true',
    name: typeof c.name === 'string' && c.name.trim() ? c.name.trim().slice(0, 200) : undefined,
    picture: pictureUrl(c.picture),
  };
}
