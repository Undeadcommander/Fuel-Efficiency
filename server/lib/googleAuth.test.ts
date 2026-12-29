import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetGoogleKeyCache, verifyGoogleIdToken } from './googleAuth';
import { fakeGoogle, googleClaims, TEST_CLIENT_ID, type FakeGoogle } from './testGoogleKeys';

const NOW = Date.UTC(2026, 11, 15, 12);
let g: FakeGoogle;
let other: FakeGoogle;

beforeAll(async () => {
  g = await fakeGoogle();
  other = await fakeGoogle();
});
beforeEach(() => resetGoogleKeyCache());

const verify = (token: string, now = NOW, keys = g.keys) => verifyGoogleIdToken(token, { clientId: TEST_CLIENT_ID, now, keys });

describe('verifyGoogleIdToken', () => {
  it('accepts a valid token and returns the identity', async () => {
    const id = await verify(await g.sign(googleClaims(NOW)));
    expect(id).toEqual({ sub: '1234567890', email: 'driver@example.com', emailVerified: true, name: 'Dana Driver' });
  });

  it('passes on the picture only from Google’s picture host', async () => {
    const picture = async (p: unknown) => (await verify(await g.sign(googleClaims(NOW, { picture: p })))).picture;
    expect(await picture('https://lh3.googleusercontent.com/a/abc=s96-c')).toBe('https://lh3.googleusercontent.com/a/abc=s96-c');
    for (const bad of ['http://lh3.googleusercontent.com/a', 'https://lh3.googleusercontent.com.evil.example/a', 'https://evil.example/a', 'https://user:pass@lh3.googleusercontent.com/a', 'javascript:alert(1)', 'nope', 7, undefined])
      expect(await picture(bad)).toBeUndefined();
  });

  it('accepts the bare issuer and an aud list containing our client', async () => {
    const id = await verify(await g.sign(googleClaims(NOW, { iss: 'accounts.google.com', aud: ['x', TEST_CLIENT_ID] })));
    expect(id.sub).toBe('1234567890');
  });

  it.each([
    ['wrong audience', { aud: 'someone-else.apps.googleusercontent.com' }, 'Wrong audience'],
    ['wrong issuer', { iss: 'https://evil.example.com' }, 'Wrong issuer'],
    ['expired', { exp: Math.floor(NOW / 1000) - 120 }, 'Expired token'],
    ['issued in the future', { iat: Math.floor(NOW / 1000) + 600 }, 'Token from the future'],
    ['no subject', { sub: '' }, 'No subject'],
    ['no email', { email: undefined }, 'No email'],
  ])('rejects a token that is %s', async (_name, over, message) => {
    await expect(verify(await g.sign(googleClaims(NOW, over)))).rejects.toThrow(message);
  });

  it('allows a minute of clock skew on expiry', async () => {
    await expect(verify(await g.sign(googleClaims(NOW, { exp: Math.floor(NOW / 1000) - 30 })))).resolves.toBeTruthy();
  });

  it('rejects a token signed by another key under the same kid', async () => {
    await expect(verify(await other.sign(googleClaims(NOW)))).rejects.toThrow('Bad signature');
  });

  it('rejects a tampered payload', async () => {
    const [h, , s] = (await g.sign(googleClaims(NOW))).split('.');
    const forged = btoa(JSON.stringify(googleClaims(NOW, { sub: 'attacker' }))).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    await expect(verify(`${h}.${forged}.${s}`)).rejects.toThrow('Bad signature');
  });

  it('rejects alg=none and unknown algorithms without fetching keys', async () => {
    await expect(verify(await g.sign(googleClaims(NOW), { alg: 'none' }))).rejects.toThrow('Unsupported token');
    await expect(verify(await g.sign(googleClaims(NOW), { alg: 'HS256' }))).rejects.toThrow('Unsupported token');
  });

  it('rejects garbage', async () => {
    for (const t of ['', 'a.b', 'a.b.c.d', 'not a jwt at all', 'x'.repeat(9000)]) await expect(verify(t)).rejects.toThrow();
  });

  it('caches keys, refetching once for an unknown kid and throttling repeated unknown kids', async () => {
    const before = g.fetches();
    await verify(await g.sign(googleClaims(NOW)));
    await verify(await g.sign(googleClaims(NOW)));
    expect(g.fetches() - before).toBe(1);
    await expect(verify(await g.sign(googleClaims(NOW), { kid: 'rotated' }))).rejects.toThrow('Unknown signing key');
    expect(g.fetches() - before).toBe(2);
    // Repeated unknown kids within the 60 s cooldown do not trigger another upstream fetch.
    await expect(verify(await g.sign(googleClaims(NOW), { kid: 'bogus-2' }))).rejects.toThrow('Unknown signing key');
    expect(g.fetches() - before).toBe(2);
  });
});
