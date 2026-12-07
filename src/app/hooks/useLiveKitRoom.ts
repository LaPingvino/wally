import { useState, useEffect, useCallback, useRef } from 'react';
import {
  Room,
  RoomEvent,
  ConnectionState,
  RemoteParticipant,
  RemoteTrackPublication,
  TrackPublication,
  RemoteTrack,
  LocalParticipant,
  Track,
  Participant,
} from 'livekit-client';
import type { BaseKeyProvider } from 'livekit-client';
import { callDebug } from '../features/call/callDebug';

interface RoomHandle {
  room: Room;
  worker: Worker | null;
}

function createRoomHandle(e2eeKeyProvider?: BaseKeyProvider): RoomHandle {
  const opts: ConstructorParameters<typeof Room>[0] = { adaptiveStream: true, dynacast: true };
  let worker: Worker | null = null;
  if (e2eeKeyProvider) {
    worker = new Worker(new URL('livekit-client/e2ee-worker', import.meta.url), { type: 'module' });
    opts.e2ee = {
      keyProvider: e2eeKeyProvider,
      worker,
    };
    callDebug('sfu', 'Room created WITH E2EE key provider');
  } else {
    callDebug('sfu', 'Room created WITHOUT E2EE (no key provider)');
  }
  return { room: new Room(opts), worker };
}

export interface LiveKitRoomState {
  room: Room | null;
  connectionState: ConnectionState;
  remoteParticipants: RemoteParticipant[];
  localParticipant: LocalParticipant | null;
  error: string | null;
}

export interface UseLiveKitRoomOptions {
  url: string;
  token: string;
  connect: boolean; // only connect when true (allows pre-join)
  onDisconnected?: () => void;
  /** Initial microphone state from pre-join screen. Default: false (off). */
  initialAudio?: boolean;
  /** Initial camera state from pre-join screen. Default: false (off). */
  initialVideo?: boolean;
  /** E2EE key provider for encrypted rooms */
  e2eeKeyProvider?: import('livekit-client').BaseKeyProvider;
}

/**
 * Manages a LiveKit Room connection lifecycle.
 *
 * When `connect` is true and url+token are provided, connects to the LK room.
 * Returns room state, participants, and control functions.
 */
export function useLiveKitRoom({ url, token, connect, onDisconnected, initialAudio = false, initialVideo = false, e2eeKeyProvider }: UseLiveKitRoomOptions): LiveKitRoomState & {
  toggleMicrophone: () => Promise<void>;
  toggleCamera: () => Promise<void>;
  toggleScreenShare: () => Promise<void>;
  disconnect: () => void;
  isMicEnabled: boolean;
  isCamEnabled: boolean;
  isScreenShareEnabled: boolean;
} {
  // Always configure E2EE if a key provider exists — the Room is created once
  // via useState, so the provider must be available at construction time.
  // If it's undefined on first render but available later, E2EE would silently
  // be missing for the entire Room lifetime.
  const e2eeKeyProviderRef = useRef(e2eeKeyProvider);
  e2eeKeyProviderRef.current = e2eeKeyProvider;
  const [handle, setHandle] = useState<RoomHandle>(() => createRoomHandle(e2eeKeyProvider));
  const room = handle.room;
  // Recreate room whenever E2EE keyProvider changes (toggle OR fresh session provider),
  // terminating the previous E2EE Worker so threads don't leak across calls.
  const prevKeyProvider = useRef<BaseKeyProvider | undefined>(e2eeKeyProvider);
  useEffect(() => {
    if (e2eeKeyProvider !== prevKeyProvider.current) {
      prevKeyProvider.current = e2eeKeyProvider;
      callDebug('sfu', `E2EE key provider changed (${!!e2eeKeyProvider}), recreating Room`);
      setHandle((prev) => {
        try { void prev.room.disconnect(); } catch { /* ignore */ }
        try { prev.worker?.terminate(); } catch { /* ignore */ }
        return createRoomHandle(e2eeKeyProvider);
      });
    }
  }, [e2eeKeyProvider]);

  const latestHandleRef = useRef(handle);
  latestHandleRef.current = handle;
  useEffect(() => () => {
    try { void latestHandleRef.current.room.disconnect(); } catch { /* ignore */ }
    try { latestHandleRef.current.worker?.terminate(); } catch { /* ignore */ }
  }, []);
  const [connectionState, setConnectionState] = useState<ConnectionState>(ConnectionState.Disconnected);
  const [remoteParticipants, setRemoteParticipants] = useState<RemoteParticipant[]>([]);
  const [localParticipant, setLocalParticipant] = useState<LocalParticipant | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isMicEnabled, setIsMicEnabled] = useState(initialAudio);
  const [isCamEnabled, setIsCamEnabled] = useState(initialVideo);
  const [isScreenShareEnabled, setIsScreenShareEnabled] = useState(false);
  const onDisconnectedRef = useRef(onDisconnected);
  onDisconnectedRef.current = onDisconnected;
  const connectedRef = useRef(false);

  // Sync remote participants list
  const updateParticipants = useCallback(() => {
    const participants = Array.from(room.remoteParticipants.values());
    setRemoteParticipants([...participants]);
  }, [room]);

  useEffect(() => {
    const onConnectionStateChanged = (state: ConnectionState) => {
      callDebug('sfu', 'Connection state changed', state);
      setConnectionState(state);
      if (state === ConnectionState.Connected) {
        setLocalParticipant(room.localParticipant);
        updateParticipants();
      }
      if (state === ConnectionState.Disconnected && connectedRef.current) {
        connectedRef.current = false;
        onDisconnectedRef.current?.();
      }
    };

    const onParticipantConnected = (p: RemoteParticipant) => {
      callDebug('sfu', 'Participant connected', { identity: p.identity, name: p.name });
      updateParticipants();
    };

    const onParticipantDisconnected = (p: RemoteParticipant) => {
      callDebug('sfu', 'Participant disconnected', { identity: p.identity });
      updateParticipants();
    };

    const onTrackSubscribed = (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
      callDebug('sfu', 'Track subscribed', { participant: p.identity, source: track.source, kind: track.kind });
      updateParticipants(); // trigger re-render
    };

    const onTrackUnsubscribed = (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
      callDebug('sfu', 'Track unsubscribed', { participant: p.identity, source: track.source });
      updateParticipants();
    };

    const onTrackMuted = (pub: TrackPublication, p: Participant) => {
      updateParticipants();
      if (p === room.localParticipant) {
        setIsMicEnabled(room.localParticipant.isMicrophoneEnabled);
        setIsCamEnabled(room.localParticipant.isCameraEnabled);
      }
    };

    const onTrackUnmuted = (pub: TrackPublication, p: Participant) => {
      updateParticipants();
      if (p === room.localParticipant) {
        setIsMicEnabled(room.localParticipant.isMicrophoneEnabled);
        setIsCamEnabled(room.localParticipant.isCameraEnabled);
      }
    };

    const onLocalTrackPublished = () => {
      setIsMicEnabled(room.localParticipant.isMicrophoneEnabled);
      setIsCamEnabled(room.localParticipant.isCameraEnabled);
      setIsScreenShareEnabled(room.localParticipant.isScreenShareEnabled);
    };

    room.on(RoomEvent.ConnectionStateChanged, onConnectionStateChanged);
    room.on(RoomEvent.ParticipantConnected, onParticipantConnected);
    room.on(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
    room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
    room.on(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);
    room.on(RoomEvent.TrackMuted, onTrackMuted);
    room.on(RoomEvent.TrackUnmuted, onTrackUnmuted);
    room.on(RoomEvent.LocalTrackPublished, onLocalTrackPublished);
    room.on(RoomEvent.LocalTrackUnpublished, onLocalTrackPublished);

    return () => {
      room.off(RoomEvent.ConnectionStateChanged, onConnectionStateChanged);
      room.off(RoomEvent.ParticipantConnected, onParticipantConnected);
      room.off(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
      room.off(RoomEvent.TrackSubscribed, onTrackSubscribed);
      room.off(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);
      room.off(RoomEvent.TrackMuted, onTrackMuted);
      room.off(RoomEvent.TrackUnmuted, onTrackUnmuted);
      room.off(RoomEvent.LocalTrackPublished, onLocalTrackPublished);
      room.off(RoomEvent.LocalTrackUnpublished, onLocalTrackPublished);
    };
  }, [room, updateParticipants]);

  // Connect/disconnect based on `connect` flag
  useEffect(() => {
    if (!connect || !url || !token) return;

    let cancelled = false;
    // A new attempt: the last attempt's failure no longer applies (it used to stay on screen for
    // the rest of the session, even under a call that connected fine).
    setError(null);

    (async () => {
      try {
        callDebug('sfu', 'Connecting to LiveKit', { url });
        // Encrypt what we publish (audit 2026-11-08). The Room had a key provider but E2EE was
        // never switched on, so in encrypted rooms our media went out in the clear while Element
        // Call encrypts. Guests (no Matrix device, no keys) are refused in encrypted rooms since.
        // The Room itself, not the prop: they disagree for a render while the Room is recreated
        // after E2EE availability changed (setE2EEEnabled throws on a Room built without e2ee).
        if (room.options.e2ee) {
          await room.setE2EEEnabled(true);
          callDebug('e2ee', 'E2EE enabled for our published tracks');
        }
        await room.connect(url, token);
        if (cancelled) {
          room.disconnect();
          return;
        }
        connectedRef.current = true;
        callDebug('sfu', 'Connected to LiveKit room', { name: room.name, initialAudio, initialVideo });

        // Apply initial media state from pre-join screen
        if (initialAudio) {
          try {
            await room.localParticipant.setMicrophoneEnabled(true);
          } catch (e) {
            callDebug('error', 'Failed to enable microphone', e);
          }
        }
        if (cancelled) return;
        if (initialVideo) {
          try {
            await room.localParticipant.setCameraEnabled(true);
          } catch (e) {
            callDebug('error', 'Failed to enable camera', e);
          }
        }
      } catch (e) {
        if (!cancelled) {
          const msg = e instanceof Error ? e.message : String(e);
          callDebug('error', 'Failed to connect to LiveKit', msg);
          setError(msg);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (room.state !== ConnectionState.Disconnected) {
        room.disconnect();
        connectedRef.current = false;
      }
    };
  }, [connect, url, token, room]);

  const toggleMicrophone = useCallback(async () => {
    const next = !room.localParticipant.isMicrophoneEnabled;
    setIsMicEnabled(next); // optimistic — update UI immediately
    try {
      await room.localParticipant.setMicrophoneEnabled(next);
    } catch (e) {
      setIsMicEnabled(!next); // revert on failure
      callDebug('error', 'Mic toggle failed', e);
    }
  }, [room]);

  const toggleCamera = useCallback(async () => {
    const next = !room.localParticipant.isCameraEnabled;
    setIsCamEnabled(next); // optimistic
    try {
      await room.localParticipant.setCameraEnabled(next);
    } catch (e) {
      setIsCamEnabled(!next); // revert on failure
      callDebug('error', 'Camera toggle failed', e);
    }
  }, [room]);

  const toggleScreenShare = useCallback(async () => {
    const next = !room.localParticipant.isScreenShareEnabled;
    setIsScreenShareEnabled(next); // optimistic
    try {
      await room.localParticipant.setScreenShareEnabled(next);
    } catch (e) {
      setIsScreenShareEnabled(false); // revert
      callDebug('error', 'Screen share error', e);
    }
  }, [room]);

  const disconnect = useCallback(() => {
    room.disconnect();
    connectedRef.current = false;
  }, [room]);

  return {
    room,
    connectionState,
    remoteParticipants,
    localParticipant,
    error,
    toggleMicrophone,
    toggleCamera,
    toggleScreenShare,
    disconnect,
    isMicEnabled,
    isCamEnabled,
    isScreenShareEnabled,
  };
}
