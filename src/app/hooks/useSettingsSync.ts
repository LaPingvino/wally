import { atom, useAtom, useSetAtom } from 'jotai';
import { useCallback, useEffect, useRef, useState } from 'react';
import { MatrixEvent } from 'matrix-js-sdk';
import { settingsAtom } from '../state/settings';
import { useMatrixClient } from './useMatrixClient';
import { useAccountDataCallback } from './useAccountDataCallback';
import {
  SETTINGS_SYNC_EVENT_TYPE,
  deserializeFromSync,
  readSyncEnabled,
  serializeForSync,
  syncableEqual,
} from '../utils/settingsSync';

export type SyncStatus = 'idle' | 'syncing' | 'error';

const DEBOUNCE_MS = 2000;
// Bound on remembered echo tokens. Rapid edits queue several uploads in
// flight; one ref is not enough — a 4-deep ring is plenty for human-paced
// toggling while keeping the memory footprint trivial.
const ECHO_TOKEN_HISTORY = 4;

export const settingsSyncLastSyncedAtom = atom<number | null>(null);
export const settingsSyncStatusAtom = atom<SyncStatus>('idle');

const newToken = (): string => Math.random().toString(36).slice(2, 10);

export function useSettingsSyncEffect(): void {
  const mx = useMatrixClient();
  const [settings, setSettings] = useAtom(settingsAtom);
  const setLastSynced = useSetAtom(settingsSyncLastSyncedAtom);
  const setSyncStatus = useSetAtom(settingsSyncStatusAtom);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const syncEnabled = settings.settingsSyncEnabled;
  // Per-device opt-out: when paused this device is FULLY DECOUPLED — it neither
  // pushes its changes nor applies incoming ones, so a change made here after the
  // switch is a real local override that sticks (a one-way "still receive" pause
  // would let the next remote update steamroll it). Re-enabling rejoins and adopts
  // the shared settings. The account-level enable flag still mirrors independently
  // (applyRemoteEnabled), so the global on/off keeps following the account.
  const effectiveSync = syncEnabled && !settings.settingsSyncPausedLocally;

  // Block uploads until the initial server-authoritative load has finished.
  // Without this, a fresh device under sliding sync races ahead of the
  // initial server fetch and uploads local defaults, clobbering remote state.
  const [serverBootDone, setServerBootDone] = useState(false);
  const initialLoadedRef = useRef(false);
  const pendingTokensRef = useRef<string[]>([]);
  // Snapshot of the last synced payload (without synctoken) so local-only
  // setting changes and incoming remote applications never trigger redundant
  // uploads back to the server.
  const lastSyncedJsonRef = useRef<string | null>(null);

  // Mirror the cross-device ENABLE switch from account data onto this device,
  // REGARDLESS of the local switch — this is what makes "sync my settings" follow
  // the account. A device that reads `enabled: true` adopts sync (the gated
  // effects below then pull the synced settings); one that reads `false` stays off
  // and waits. Reads null (absent/old blob) leave the local switch untouched.
  const applyRemoteEnabled = useCallback(
    (content: unknown) => {
      const remote = readSyncEnabled(content);
      if (remote === null || remote === settingsRef.current.settingsSyncEnabled) return;
      setSettings({ ...settingsRef.current, settingsSyncEnabled: remote });
    },
    [setSettings]
  );

  // On mount, reconcile the enable flag & blob from the SERVER-authoritative copy:
  // under sliding sync the local account-data copy can be starved or stale on a
  // restored pos, so we force-fetch from the server before enabling uploads.
  useEffect(() => {
    let cancelled = false;
    setServerBootDone(false);
    initialLoadedRef.current = false;
    const loaded = mx.getAccountData(SETTINGS_SYNC_EVENT_TYPE)?.getContent();
    if (loaded) applyRemoteEnabled(loaded);
    const getFromServer = mx.getAccountDataFromServer as unknown as (
      type: string,
      forceServer?: boolean
    ) => Promise<Record<string, unknown> | undefined>;
    getFromServer
      .call(mx, SETTINGS_SYNC_EVENT_TYPE, true)
      .then((content) => {
        if (cancelled) return;
        if (content) {
          mx.store?.storeAccountDataEvents?.([
            new MatrixEvent({ type: SETTINGS_SYNC_EVENT_TYPE, content }),
          ]);
          applyRemoteEnabled(content);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setServerBootDone(true);
      });
    return () => {
      cancelled = true;
    };
  }, [mx, applyRemoteEnabled]);

  useEffect(() => {
    if (!effectiveSync) {
      initialLoadedRef.current = false;
      pendingTokensRef.current = [];
      lastSyncedJsonRef.current = null;
      return;
    }
    if (!serverBootDone) return;
    const event = mx.getAccountData(SETTINGS_SYNC_EVENT_TYPE);
    let baseline = settingsRef.current;
    if (event) {
      const { synctoken: _ignored, ...content } = event.getContent() as Record<string, unknown>;
      const merged = deserializeFromSync(content, settingsRef.current);
      if (merged) {
        baseline = merged;
        if (!syncableEqual(merged, settingsRef.current)) {
          setSettings(merged);
        }
        setLastSynced(Date.now());
      }
    }
    // Only record baseline as already-synced when a server blob existed; if no
    // blob exists yet, leave null so enabling sync on a first device uploads it.
    lastSyncedJsonRef.current = event ? JSON.stringify(serializeForSync(baseline)) : null;
    initialLoadedRef.current = true;
  }, [mx, effectiveSync, serverBootDone, setSettings, setLastSynced]);

  const onAccountData = useCallback(
    (event: MatrixEvent) => {
      if (event.getType() !== SETTINGS_SYNC_EVENT_TYPE) return;

      const rawContent = event.getContent() as Record<string, unknown>;
      // Reconcile the ENABLE flag first, UNGATED: a remote turn-on (or off) must
      // reach a device whose own switch is currently off. When this flips us on,
      // the gated initial-load effect re-runs and pulls the settings next.
      applyRemoteEnabled(rawContent);
      // Don't apply incoming settings while decoupled (paused) — only the enable
      // flag above is honoured then, so local overrides on this device survive.
      if (!settingsRef.current.settingsSyncEnabled || settingsRef.current.settingsSyncPausedLocally) return;

      const token = rawContent.synctoken;

      if (typeof token === 'string') {
        const idx = pendingTokensRef.current.indexOf(token);
        if (idx !== -1) {
          // Our own echo — drop it (and anything older) to keep the ring
          // bounded and ensure we don't re-recognize a recycled token.
          pendingTokensRef.current.splice(0, idx + 1);
          setLastSynced(Date.now());
          setSyncStatus('idle');
          return;
        }
      }

      const { synctoken: _ignored, ...content } = rawContent;
      const merged = deserializeFromSync(content, settingsRef.current);
      if (!merged) return;
      // Record the incoming remote payload BEFORE setSettings so the upload
      // effect sees no diff and does not echo the remote change back.
      lastSyncedJsonRef.current = JSON.stringify(serializeForSync(merged));
      if (!syncableEqual(merged, settingsRef.current)) {
        setSettings(merged);
      }
      setLastSynced(Date.now());
    },
    [applyRemoteEnabled, setSettings, setLastSynced, setSyncStatus]
  );
  useAccountDataCallback(mx, onAccountData);

  const timerRef = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => {
    if (!effectiveSync) return undefined;
    if (!initialLoadedRef.current) return undefined;

    // Skip upload if nothing in the syncable subset actually changed (e.g. a
    // local-only setting changed, or we just applied an incoming remote blob).
    const payload = serializeForSync(settingsRef.current);
    const payloadJson = JSON.stringify(payload);
    if (payloadJson === lastSyncedJsonRef.current) return undefined;

    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      const latestPayload = serializeForSync(settingsRef.current);
      const latestJson = JSON.stringify(latestPayload);
      if (latestJson === lastSyncedJsonRef.current) return;
      const token = newToken();
      const tokens = pendingTokensRef.current;
      tokens.push(token);
      if (tokens.length > ECHO_TOKEN_HISTORY) tokens.splice(0, tokens.length - ECHO_TOKEN_HISTORY);
      setSyncStatus('syncing');
      const content = { ...latestPayload, synctoken: token };
      mx.setAccountData(SETTINGS_SYNC_EVENT_TYPE, content)
        .then(() => {
          lastSyncedJsonRef.current = latestJson;
        })
        .catch(() => {
          const i = pendingTokensRef.current.indexOf(token);
          if (i !== -1) pendingTokensRef.current.splice(i, 1);
          setSyncStatus('error');
        });
    }, DEBOUNCE_MS);

    return () => clearTimeout(timerRef.current);
  }, [mx, settings, effectiveSync, serverBootDone, setSyncStatus]);

  // Propagate an explicit OFF to account data so other sessions stop too. This is
  // the one write the gated upload effect above can't make (it early-returns when
  // disabled). Only on a genuine true→false transition, and only if the blob still
  // says enabled — so MIRRORING a remote off (which already set the blob false)
  // doesn't write it back and loop.
  const prevSyncEnabledRef = useRef(syncEnabled);
  useEffect(() => {
    const was = prevSyncEnabledRef.current;
    prevSyncEnabledRef.current = syncEnabled;
    if (syncEnabled || !was) return; // only true -> false
    const content = mx.getAccountData(SETTINGS_SYNC_EVENT_TYPE)?.getContent();
    if (!content || content.enabled === false) return; // no blob, or already off (mirrored)
    const token = newToken();
    const tokens = pendingTokensRef.current;
    tokens.push(token);
    if (tokens.length > ECHO_TOKEN_HISTORY) tokens.splice(0, tokens.length - ECHO_TOKEN_HISTORY);
    // serializeForSync carries enabled:false now that the local switch is off.
    mx.setAccountData(SETTINGS_SYNC_EVENT_TYPE, {
      ...serializeForSync(settingsRef.current),
      synctoken: token,
    }).catch(() => {});
  }, [mx, syncEnabled]);
}
