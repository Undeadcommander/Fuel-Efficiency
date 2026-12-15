// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MyDrive } from '../../../shared/api';
import { SAMPLE_TWISTY_DRIVE } from '../../../shared/fixtures/drives';
import { driveKey, MY_DRIVE_MAX_POINTS } from '../../../shared/myDrive';
import { useSessionStore } from '../../account/sessionStore';
import { MyDriveActions } from './MyDriveActions';
import { MyDrivesPanel } from './MyDrivesPanel';
import { snapshotDrive, useMyDrives } from './myDrivesStore';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const SESSION = { token: 'tok_'.padEnd(43, 'x'), expiresAt: Date.now() + 86_400_000, user: { id: 'u1', email: 'dana@example.com', name: 'Dana' } };
const KEY = driveKey(SAMPLE_TWISTY_DRIVE);

let server: Map<string, MyDrive>;
let failPuts = false;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  server = new Map();
  failPuts = false;
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/api/auth/config')) return json({ googleClientId: null, devLogin: true });
    if (u.endsWith('/api/account/drives') && (!init?.method || init.method === 'GET')) return json({ drives: [...server.values()] });
    const m = /\/api\/account\/drives\/(.+)$/.exec(u);
    if (m && init?.method === 'PUT') {
      if (failPuts) return json({ error: 'Server is busy', code: 'UPSTREAM_FAILED' }, 503);
      // Compare-and-set, like server/lib/accounts.ts putMyDrive.
      const { drive: d, base } = JSON.parse(String(init.body)) as { drive: MyDrive; base: number | null };
      const cur = server.get(d.id);
      if ((cur?.updatedAt ?? null) !== base) return json(cur ? { applied: false, drive: cur } : { applied: false });
      const stored = { ...d, updatedAt: Math.max(d.updatedAt, (base ?? 0) + 1) };
      server.set(d.id, stored);
      return json({ applied: true, drive: stored });
    }
    if (m && init?.method === 'DELETE') {
      const [id, q] = m[1]!.split('?base=');
      const cur = server.get(id!);
      if (q !== undefined && cur && cur.updatedAt !== Number(q)) return json({ applied: false, drive: cur });
      server.delete(id!);
      return new Response(null, { status: 204 });
    }
    return json({ error: 'nope', code: 'NOT_FOUND' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  useSessionStore.setState({ session: null, panelOpen: false, busy: false, error: undefined, notice: undefined });
  useMyDrives.setState({ drives: {}, status: 'idle', error: undefined, learning: true, resetAt: 0, dismissed: [], lastPlanned: undefined });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('saved drives', () => {
  it('keeps a small copy of the drive: path thinned, live traffic dropped', () => {
    const long = { ...SAMPLE_TWISTY_DRIVE, route: { ...SAMPLE_TWISTY_DRIVE.route, points: Array.from({ length: 5000 }, (_, i) => ({ lat: 37 + i * 1e-5, lng: -122, distanceM: i * 2 })) } };
    const snap = snapshotDrive(long);
    expect(snap.route.points).toHaveLength(MY_DRIVE_MAX_POINTS);
    expect(snap.route.points.at(-1)).toEqual(long.route.points.at(-1));
    expect(snap.route.traffic).toEqual([]);
  });

  it('signed out, Save opens sign-in and saves once signed in', async () => {
    render(<MyDriveActions drive={SAMPLE_TWISTY_DRIVE} />);
    fireEvent.click(screen.getByRole('button', { name: /^Save:/ }));
    expect(useSessionStore.getState().panelOpen).toBe(true);
    expect(useSessionStore.getState().panelReason).toMatch(/Sign in to save drives/);
    expect(server.size).toBe(0);
    act(() => useSessionStore.setState({ session: SESSION, panelOpen: false }));
    await waitFor(() => expect(server.get(KEY)?.saved).toBe(true));
    expect(screen.getByRole('button', { name: /^Saved:/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('Save right after sign-in keeps the rating already on the account', async () => {
    const rated: MyDrive = {
      id: KEY,
      drive: snapshotDrive(SAMPLE_TWISTY_DRIVE),
      saved: false,
      drivenCount: 1,
      lastDrivenAt: 2_000,
      rating: { stars: 4, tags: ['scenic'], at: 2_000 },
      updatedAt: 2_000,
    };
    server.set(KEY, rated);
    render(<MyDriveActions drive={SAMPLE_TWISTY_DRIVE} />);
    fireEvent.click(screen.getByRole('button', { name: /^Save:/ }));
    // Signs in: the Save runs before this device has the account's list.
    act(() => useSessionStore.setState({ session: SESSION, panelOpen: false }));
    await waitFor(() => expect(server.get(KEY)?.saved).toBe(true));
    expect(server.get(KEY)).toMatchObject({ drivenCount: 1, rating: { stars: 4, tags: ['scenic'] } });
    await waitFor(() => expect(useMyDrives.getState().drives[KEY]).toMatchObject({ saved: true, drivenCount: 1 }));
  });

  it('a change made from an old copy is redone on the account’s copy', async () => {
    useSessionStore.setState({ session: SESSION });
    await act(() => useMyDrives.getState().toggleSave(SAMPLE_TWISTY_DRIVE));
    // Another device rates it meanwhile.
    const there = server.get(KEY)!;
    server.set(KEY, { ...there, drivenCount: 1, rating: { stars: 5, tags: [], at: there.updatedAt + 10 }, updatedAt: there.updatedAt + 10 });
    await act(() => useMyDrives.getState().markDriven(SAMPLE_TWISTY_DRIVE, { stars: 3, tags: [] }));
    expect(server.get(KEY)).toMatchObject({ saved: true, drivenCount: 2, rating: { stars: 3 } });
    expect(useMyDrives.getState().drives[KEY]).toMatchObject({ drivenCount: 2, updatedAt: server.get(KEY)!.updatedAt });
    // Unsave from a stale copy of a drive driven elsewhere keeps it (and its history) instead of deleting it.
    useMyDrives.setState({ drives: { [KEY]: { ...server.get(KEY)!, drivenCount: 0, updatedAt: 1 } } });
    await act(() => useMyDrives.getState().toggleSave(SAMPLE_TWISTY_DRIVE));
    expect(server.get(KEY)).toMatchObject({ saved: false, drivenCount: 2 });
  });

  it('closing sign-in drops the pending save', () => {
    render(<MyDriveActions drive={SAMPLE_TWISTY_DRIVE} />);
    fireEvent.click(screen.getByRole('button', { name: /^Save:/ }));
    act(() => useSessionStore.getState().closePanel());
    act(() => useSessionStore.setState({ session: SESSION }));
    expect(useMyDrives.getState().drives[KEY]).toBeUndefined();
  });

  it('rates a drive with stars and tags', async () => {
    useSessionStore.setState({ session: SESSION });
    render(<MyDriveActions drive={SAMPLE_TWISTY_DRIVE} />);
    fireEvent.click(screen.getByRole('button', { name: /I drove it/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Save rating' })).toBeDisabled();
    fireEvent.click(within(dialog).getByLabelText(/4 stars/));
    fireEvent.click(within(dialog).getByLabelText('Too busy'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save rating' }));
    await waitFor(() => expect(server.get(KEY)?.rating).toMatchObject({ stars: 4, tags: ['too-busy'] }));
    expect(server.get(KEY)).toMatchObject({ saved: false, drivenCount: 1 });
    expect(await screen.findByText(/you rated it 4★/)).toBeInTheDocument();
  });

  it('undoes a change the server refuses and says why', async () => {
    useSessionStore.setState({ session: SESSION });
    failPuts = true;
    await act(() => useMyDrives.getState().toggleSave(SAMPLE_TWISTY_DRIVE));
    expect(useMyDrives.getState().drives[KEY]).toBeUndefined();
    expect(useMyDrives.getState().error).toMatch(/Couldn’t save this drive/);
  });

  it('unsaving a never-driven drive removes it from the account', async () => {
    useSessionStore.setState({ session: SESSION });
    await act(() => useMyDrives.getState().toggleSave(SAMPLE_TWISTY_DRIVE));
    expect(server.has(KEY)).toBe(true);
    await act(() => useMyDrives.getState().toggleSave(SAMPLE_TWISTY_DRIVE));
    expect(server.has(KEY)).toBe(false);
  });

  it('lists saved and driven drives and plans one with its stored id', async () => {
    useSessionStore.setState({ session: SESSION });
    await act(() => useMyDrives.getState().markDriven(SAMPLE_TWISTY_DRIVE, { stars: 5, tags: ['great-roads'] }));
    const onPlan = vi.fn();
    render(<MyDrivesPanel taste={undefined} onPlan={onPlan} />);
    fireEvent.click(screen.getByText('Your drives'));
    expect(screen.getByText(SAMPLE_TWISTY_DRIVE.name)).toBeInTheDocument();
    expect(screen.getByText(/Great roads/)).toBeInTheDocument();
    expect(screen.getByText(/rate 2 more drives to start/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: `Plan this drive: ${SAMPLE_TWISTY_DRIVE.name}` }));
    expect(onPlan).toHaveBeenCalledWith(expect.objectContaining({ name: SAMPLE_TWISTY_DRIVE.name }), KEY);
    fireEvent.click(screen.getByRole('button', { name: `Remove ${SAMPLE_TWISTY_DRIVE.name}` }));
    await waitFor(() => expect(server.size).toBe(0));
  });

  it('forgets this device’s copy at sign-out', async () => {
    useSessionStore.setState({ session: SESSION });
    await act(() => useMyDrives.getState().toggleSave(SAMPLE_TWISTY_DRIVE));
    expect(localStorage.getItem('throttle-coach.myDrives.v1')).toContain(KEY);
    act(() => useSessionStore.setState({ session: null }));
    expect(useMyDrives.getState().drives).toEqual({});
    expect(localStorage.getItem('throttle-coach.myDrives.v1')).toBeNull();
  });
});
