/**
 * Wires the settings sync engine to the app's real stores and the session. Started once from main.tsx; it does
 * nothing until someone signs in.
 */
import { applySavedAppSettings, savedAppSettings, useAppStore } from '../../state/store';
import { applySavedOwnerData, savedOwnerData, useOwnerData } from '../../state/ownerData';
import { savedSafety, useSafetyStore } from '../drives/conditions/safetyStore';
import { savedDrivePrefs, usePreferencesStore } from '../drives/preferencesStore';
import { accountApi, isSignedOutError } from './accountApi';
import { useSessionStore } from './sessionStore';
import { createSettingsSync, type SyncedDoc, type SyncStatus } from './settingsSync';
import { create } from 'zustand';

export const SYNCED_DOCS: readonly SyncedDoc[] = [
  {
    kind: 'app',
    label: 'your car and driving style',
    snapshot: savedAppSettings,
    parts: () => {
      const s = useAppStore.getState();
      return [s.vehicle, s.style, s.prices, s.signals, s.trafficAutoRefresh];
    },
    apply: applySavedAppSettings,
    subscribe: (cb) => useAppStore.subscribe(cb),
  },
  {
    kind: 'owner',
    label: 'your Tune-my-car answers and fuel log',
    snapshot: savedOwnerData,
    parts: () => {
      const s = useOwnerData.getState();
      return [s.tuning, s.fuelLog];
    },
    apply: applySavedOwnerData,
    subscribe: (cb) => useOwnerData.subscribe(cb),
  },
  {
    kind: 'drivePrefs',
    label: 'your drive preferences',
    snapshot: savedDrivePrefs,
    parts: () => {
      const s = usePreferencesStore.getState();
      return [s.presetId, s.prefs, s.basePresetId, s.custom];
    },
    apply: (data) => usePreferencesStore.getState().replaceAll(data),
    subscribe: (cb) => usePreferencesStore.subscribe(cb),
  },
  {
    kind: 'driveSafety',
    label: 'your safety weights',
    snapshot: savedSafety,
    parts: () => {
      const s = useSafetyStore.getState();
      return [s.importance, s.hideHighRisk];
    },
    apply: (data) => useSafetyStore.getState().replaceAll(data),
    subscribe: (cb) => useSafetyStore.subscribe(cb),
  },
];

/** Sync status for the account menu. */
export const useSyncStatus = create<{ status: SyncStatus }>()(() => ({ status: 'idle' }));

const joinLabels = (labels: string[]) =>
  labels.length <= 1 ? (labels[0] ?? '') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;

let engine: ReturnType<typeof createSettingsSync> | undefined;

/** Starts settings sync (idempotent). */
export function startAccountSync(): void {
  if (engine) return;
  const e = createSettingsSync({
    docs: SYNCED_DOCS,
    api: accountApi,
    session: () => {
      const s = useSessionStore.getState().session;
      return s ? { token: s.token, userId: s.user.id } : null;
    },
    onExpired: (token) => useSessionStore.getState().expire(token),
    onExpiresAt: (expiresAt) => useSessionStore.getState().refreshExpiry(expiresAt),
    onAdopted: (labels) => {
      const l = joinLabels(labels);
      useSessionStore.getState().setNotice(`Loaded ${l} from your account.`);
    },
    onStatus: (status) => useSyncStatus.setState({ status }),
    isSignedOutError,
  });
  engine = e;
  e.start();
  let userId = useSessionStore.getState().session?.user.id;
  if (userId) void e.sync();
  useSessionStore.subscribe((s) => {
    const next = s.session?.user.id;
    if (next === userId) return;
    const prev = userId;
    userId = next;
    if (next) void e.sync();
    else {
      // On session expiry, keep the sync record (userId + dirty edits) so signing back in pushes unsynced changes.
      if (s.signOutReason !== 'expired') e.forget(prev);
      useSyncStatus.setState({ status: 'idle' });
    }
  });
}

/** Push pending changes now (before signing out). */
export const flushAccountSync = (): Promise<void> => engine?.flush() ?? Promise.resolve();
