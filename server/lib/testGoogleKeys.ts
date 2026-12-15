/** Test helper: an RSA key pair posing as Google's, and signed ID tokens (TEST ONLY). */
import type { GoogleKeySource } from './googleAuth';

const b64url = (bytes: Uint8Array | string): string => {
  const raw = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  let s = '';
  for (const b of raw) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export interface FakeGoogle {
  keys: GoogleKeySource;
  /** How many times the key set was fetched. */
  fetches: () => number;
  sign: (claims: Record<string, unknown>, opts?: { kid?: string; alg?: string }) => Promise<string>;
}

export const TEST_CLIENT_ID = 'test-client.apps.googleusercontent.com';

export async function fakeGoogle(kid = 'k1'): Promise<FakeGoogle> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  let n = 0;
  return {
    keys: {
      async fetchKeys() {
        n++;
        return { keys: [{ kid, kty: 'RSA', alg: 'RS256', n: pub.n!, e: pub.e! }], maxAgeMs: 3_600_000 };
      },
    },
    fetches: () => n,
    async sign(claims, opts) {
      const h = b64url(JSON.stringify({ alg: opts?.alg ?? 'RS256', kid: opts?.kid ?? kid, typ: 'JWT' }));
      const p = b64url(JSON.stringify(claims));
      const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${h}.${p}`)));
      return `${h}.${p}.${b64url(sig)}`;
    },
  };
}

export function googleClaims(nowMs: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(nowMs / 1000);
  return {
    iss: 'https://accounts.google.com',
    aud: TEST_CLIENT_ID,
    sub: '1234567890',
    email: 'driver@example.com',
    email_verified: true,
    name: 'Dana Driver',
    iat: now,
    exp: now + 3600,
    ...over,
  };
}
