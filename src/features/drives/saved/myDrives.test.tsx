// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MyDrive } from '../../../shared/api';
import { SAMPLE_TWISTY_DRIVE } from '../../../shared/fixtures/drives';
import { driveKey, MY_DRIVE_MAX_POINTS } from '../../../shared/myDrive';
import { useSessionStore } from '../../account/sessionStore';
import type { SpiritedDrive } from '../../../shared/types';
import { useAppStore } from '../../../state/store';
import { DroveItButton, SaveButton } from './MyDriveActions';
import { snapshotDrive, useMyDrives } from './myDrivesStore';
import { RatePlannedDrive } from './RatePlannedDrive';
import { useYourDrives, YourDrives, yourDrivesSummary } from './YourDrives';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const SESSION = { token: 'tok_'.padEnd(43, 'x'), expiresAt: Date.now() + 86_400_000, user: { id: 'u1', email: 'dana@example.com', name: 'Dana' } };
const KEY = driveKey(SAMPLE_TWISTY_DRIVE);

const MyDriveActions = ({ drive }: { drive: SpiritedDrive }) => (
  <>
    <SaveButton drive={drive} />
    <DroveItButton drive={drive} />
  </>
);
/** The tab as SpiritedDrives shows it, with the only drive picked. */
function Tab({ onPlan = () => {} }: { onPlan?: (drive: SpiritedDrive, id?: string) => void }) {
  const list = useYourDrives();
  return (
    <>
      <p>{yourDrivesSummary(list)}</p>
      <YourDrives list={list} selectedId={list[0]?.id} onSelect={() => {}} onPlan={onPlan} />
    </>
  );
}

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
    fireEvent.click(within(dialog).getByRole('button', { name: 'Too busy' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save rating' }));
    await waitFor(() => expect(server.get(KEY)?.rating).toMatchObject({ stars: 4, tags: ['too-busy'] }));
    expect(server.get(KEY)).toMatchObject({ saved: false, drivenCount: 1 });
    expect(await screen.findByText('Driven once, rated 4 of 5')).toBeInTheDocument();
  });

  it('undoes a change the server refuses and says why', async () => {
    useSessionStore.setState({ session: SESSION });
    failPuts = true;
    await act(() => useMyDrives.getState().toggleSave(SAMPLE_TWISTY_DRIVE));
    expect(useMyDrives.getState().drives[KEY]).toBeUndefined();
    expect(useMyDrives.getState().error).toMatch(/Couldn’t save this drive/);
    // Also on the plan screen, for the drive planned there.
    useMyDrives.setState({ lastPlanned: { id: KEY, drive: SAMPLE_TWISTY_DRIVE } });
    useAppStore.setState({ fixedPath: SAMPLE_TWISTY_DRIVE.route.points });
    render(<RatePlannedDrive />);
    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn’t save this drive/);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
    useAppStore.setState({ fixedPath: undefined });
  });

  it('unsaving a never-driven drive removes it from the account', async () => {
    useSessionStore.setState({ session: SESSION });
    await act(() => useMyDrives.getState().toggleSave(SAMPLE_TWISTY_DRIVE));
    expect(server.has(KEY)).toBe(true);
    await act(() => useMyDrives.getState().toggleSave(SAMPLE_TWISTY_DRIVE));
    expect(server.has(KEY)).toBe(false);
  });

  it('lists saved and driven drives, plans one with its stored id, and asks before deleting', async () => {
    useSessionStore.setState({ session: SESSION });
    await act(() => useMyDrives.getState().markDriven(SAMPLE_TWISTY_DRIVE, { stars: 5, tags: ['great-roads'] }));
    const onPlan = vi.fn();
    render(<Tab onPlan={onPlan} />);
    expect(screen.getByText('1 driven.')).toBeInTheDocument();
    const drive = within(screen.getByRole('article', { name: SAMPLE_TWISTY_DRIVE.name }));
    expect(drive.getByText(/driven once/)).toBeInTheDocument();
    expect(drive.getByRole('button', { name: 'Great roads' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Rate 2 more drives to start')).toBeInTheDocument();
    fireEvent.click(drive.getByRole('button', { name: `Plan this drive: ${SAMPLE_TWISTY_DRIVE.name}` }));
    expect(onPlan).toHaveBeenCalledWith(expect.objectContaining({ name: SAMPLE_TWISTY_DRIVE.name }), KEY);
    fireEvent.click(drive.getByRole('button', { name: `Delete ${SAMPLE_TWISTY_DRIVE.name}` }));
    expect(drive.getByText('Delete this drive and its rating from your list?')).toBeInTheDocument();
    fireEvent.click(drive.getByRole('button', { name: 'Keep it' }));
    expect(server.size).toBe(1);
    fireEvent.click(drive.getByRole('button', { name: `Delete ${SAMPLE_TWISTY_DRIVE.name}` }));
    fireEvent.click(drive.getByRole('button', { name: 'Delete it' }));
    await waitFor(() => expect(server.size).toBe(0));
    expect(screen.getByText(/^Nothing here yet/)).toBeInTheDocument();
  });

  it('takes back an unanswered delete question when another drive is picked', async () => {
    useSessionStore.setState({ session: SESSION });
    await act(() => useMyDrives.getState().markDriven(SAMPLE_TWISTY_DRIVE, { stars: 5, tags: [] }));
    const list = Object.values(useMyDrives.getState().drives);
    const props = { list, onSelect: vi.fn(), onPlan: vi.fn() };
    const { rerender } = render(<YourDrives {...props} selectedId={list[0].id} />);
    fireEvent.click(screen.getByRole('button', { name: `Delete ${SAMPLE_TWISTY_DRIVE.name}` }));
    expect(screen.getByRole('button', { name: 'Delete it' })).toBeInTheDocument();
    rerender(<YourDrives {...props} selectedId="another" />);
    rerender(<YourDrives {...props} selectedId={list[0].id} />);
    expect(screen.queryByRole('button', { name: 'Delete it' })).toBeNull();
  });

  it('changes a rating in the list without counting another drive', async () => {
    useSessionStore.setState({ session: SESSION });
    await act(() => useMyDrives.getState().markDriven(SAMPLE_TWISTY_DRIVE, { stars: 3, tags: ['scenic'] }));
    render(<Tab />);
    fireEvent.click(screen.getByLabelText(/5 stars/));
    await waitFor(() => expect(server.get(KEY)?.rating).toMatchObject({ stars: 5, tags: ['scenic'] }));
    fireEvent.click(screen.getByRole('button', { name: 'Too busy' }));
    await waitFor(() => expect(server.get(KEY)?.rating?.tags).toEqual(['scenic', 'too-busy']));
    expect(server.get(KEY)?.drivenCount).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: /^Drove it again/ }));
    await waitFor(() => expect(server.get(KEY)?.drivenCount).toBe(2));
  });

  it('signed out, the tab offers to sign in', () => {
    render(<Tab />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(useSessionStore.getState().panelOpen).toBe(true);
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
