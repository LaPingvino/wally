import { useEffect, useState } from 'react';
import { Room, RoomEvent, Track } from 'livekit-client';

export interface TileDimensions {
  width: number;
  height: number;
}

/**
 * Tracks the source dimensions (width × height in pixels) of each participant's
 * active video publication — screenshare if present, camera otherwise.
 *
 * The layout packer uses this to pick cell shapes that minimize letterboxing.
 * Participants without dimensions yet (track not subscribed, camera off) are
 * omitted from the map — callers should fall back to a sensible default
 * (16:9 for cameras, 16:10 for shares).
 */
export function useParticipantDimensions(
  lkRoom: Room | null,
  extraRooms?: Room[]
): Map<string, TileDimensions> {
  const [dims, setDims] = useState<Map<string, TileDimensions>>(new Map());

  useEffect(() => {
    const rooms = [lkRoom, ...(extraRooms ?? [])].filter((r): r is Room => !!r);
    if (rooms.length === 0) {
      setDims(new Map());
      return;
    }

    const snapshot = () => {
      const next = new Map<string, TileDimensions>();
      for (const r of rooms) {
        const all = [
          ...(r === lkRoom ? [r.localParticipant] : []),
          ...Array.from(r.remoteParticipants.values()),
        ];
        for (const p of all) {
          const share = p.getTrackPublication(Track.Source.ScreenShare);
          const cam = p.getTrackPublication(Track.Source.Camera);
          const pub = share?.track ? share : cam;
          const d = pub?.dimensions;
          if (d && d.width > 0 && d.height > 0) {
            next.set(p.sid, { width: d.width, height: d.height });
          }
        }
      }
      setDims((prev) => {
        if (prev.size !== next.size) return next;
        for (const [k, v] of next) {
          const pv = prev.get(k);
          if (!pv || pv.width !== v.width || pv.height !== v.height) return next;
        }
        return prev;
      });
    };

    snapshot();
    for (const r of rooms) {
      r.on(RoomEvent.TrackSubscribed, snapshot);
      r.on(RoomEvent.TrackUnsubscribed, snapshot);
      r.on(RoomEvent.TrackMuted, snapshot);
      r.on(RoomEvent.TrackUnmuted, snapshot);
      r.on(RoomEvent.LocalTrackPublished, snapshot);
      r.on(RoomEvent.LocalTrackUnpublished, snapshot);
      r.on(RoomEvent.ParticipantConnected, snapshot);
      r.on(RoomEvent.ParticipantDisconnected, snapshot);
    }

    return () => {
      for (const r of rooms) {
        r.off(RoomEvent.TrackSubscribed, snapshot);
        r.off(RoomEvent.TrackUnsubscribed, snapshot);
        r.off(RoomEvent.TrackMuted, snapshot);
        r.off(RoomEvent.TrackUnmuted, snapshot);
        r.off(RoomEvent.LocalTrackPublished, snapshot);
        r.off(RoomEvent.LocalTrackUnpublished, snapshot);
        r.off(RoomEvent.ParticipantConnected, snapshot);
        r.off(RoomEvent.ParticipantDisconnected, snapshot);
      }
    };
  }, [lkRoom, extraRooms]);

  return dims;
}
