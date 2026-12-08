import { useEffect, useRef } from 'react';
import { atom, useAtomValue } from 'jotai';
import {
  ClientEvent,
  Direction,
  type MatrixClient,
  NotificationCountType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { useMatrixClient } from './useMatrixClient';
import { useSelectedRoom } from './router/useSelectedRoom';

// Per-room target depth measured against `room.getLiveTimeline().getEvents().length`.
// Every room aims for the same small "feels populated" cushion. The current
// room is no longer DEEP-prefetched here — subscribe-on-open (the sliding-sync
// per-room subscription at timeline_limit 50) inflates it server-side, so this
// scheduler just gives it top PRIORITY (see scoreRoom) to reach the cushion
// first. With the threads drawer open we go deeper — the user is hunting thread
// roots that may sit far back, and thread aggregation only works once the root
// events are in the timeline.
const TARGET_BACKGROUND = 50;
const TARGET_THREADS_OPEN = 500;

// roomId of the room whose threads drawer is currently open (or null).
// Room.tsx writes this; the scheduler reads it to deepen that room's target.
export const threadsDrawerRoomIdAtom = atom<string | null>(null);

// How many rooms can be backfilling at once. Concurrent fetches are bounded so
// we don't blast the homeserver, and so the scheduler can react quickly when
// priority changes (currently-running rooms get aborted to free a slot).
const MAX_CONCURRENT = 3;

// How often to recompute priorities even if no event triggered a tick. Defends
// against missed signals — a room becoming "stale" (not currently viewed) and
// then becoming hot again should resume backfill within this window.
const TICK_INTERVAL_MS = 30_000;

type SchedulerContext = {
  currentRoomId: string | undefined;
  threadsRoomId: string | null;
};

type Score = { room: Room; score: number; target: number };

function targetFor(room: Room, ctx: SchedulerContext): number {
  if (room.roomId === ctx.threadsRoomId) return TARGET_THREADS_OPEN;
  return TARGET_BACKGROUND;
}

export function scoreRoom(room: Room, ctx: SchedulerContext, target: number): number {
  const timeline = room.getLiveTimeline();
  const eventCount = timeline.getEvents().length;
  if (eventCount >= target) return -1;
  // Nothing further back (the room is shorter than the target, or we reached its start): the
  // SDK's backgroundBackfill returns at once on a missing backwards token, so a room like this
  // kept winning a slot every tick — open, unread or recent short rooms filled all
  // MAX_CONCURRENT slots and the rest never backfilled (audit 2026-11-08). Same test as the SDK.
  if (!timeline.getPaginationToken(Direction.Backward)) return -1;

  let score = 0;
  // The open room gets top priority so it reaches the cushion FIRST — this is
  // the on-open focused backfill: it covers the brief gap before the
  // subscribe-on-open poll lands, and classic sync (no subscription) entirely.
  // Depth comes from TARGET_BACKGROUND now, not a deep 200-event prefetch.
  if (room.roomId === ctx.currentRoomId) score += 100;
  // Threads drawer open implies the user is actively hunting thread roots
  // in this room — push it past everything else, including a different
  // currently-selected room (shouldn't happen, but safe).
  if (room.roomId === ctx.threadsRoomId) score += 200;

  const highlight = room.getUnreadNotificationCount(NotificationCountType.Highlight);
  const total = room.getUnreadNotificationCount(NotificationCountType.Total);
  if (highlight > 0) score += 30;
  else if (total > 0) score += 20;

  // A room that shows as unread but whose READ MARKER isn't in the loaded
  // timeline is "vitally missing" information: we can't tell whether it's truly
  // unread or a stale server count (read elsewhere, outside the sliding window).
  // Prioritise loading it back to the marker so unread state becomes verifiable
  // (and a stale count can self-correct). This is what makes "read but still
  // shows" rooms resolve instead of lingering.
  if (total > 0) {
    const me = room.client.getUserId();
    const readUpTo = me ? room.getEventReadUpTo(me) : null;
    const markerLoaded = !!readUpTo && room.getLiveTimeline().getEvents().some((e) => e.getId() === readUpTo);
    if (!markerLoaded) score += 25;
  }

  // Recent activity → user more likely to navigate here.
  const lastActivity = room.getLastActiveTimestamp();
  if (lastActivity) {
    const hoursSince = (Date.now() - lastActivity) / 3_600_000;
    if (hoursSince < 1) score += 10;
    else if (hoursSince < 24) score += 5;
  }

  return score;
}

const ERROR_COOLDOWN_MS = 60_000;
const TIMELINE_THROTTLE_MS = 500;

class BackfillScheduler {
  private inFlight = new Map<string, AbortController>();
  private cooldownUntil = new Map<string, number>();
  private stopped = false;
  private lastCtx: SchedulerContext = { currentRoomId: undefined, threadsRoomId: null };

  constructor(private mx: MatrixClient) {}

  tick(ctx: SchedulerContext): void {
    if (this.stopped) return;
    this.lastCtx = ctx;
    const now = Date.now();
    const scored: Score[] = this.mx
      .getRooms()
      .filter((room) => {
        if (room.getMyMembership() !== 'join') return false;
        if (room.isSpaceRoom()) return false;
        const until = this.cooldownUntil.get(room.roomId);
        if (until && until > now) return false;
        return true;
      })
      .map((room) => {
        const target = targetFor(room, ctx);
        return { room, target, score: scoreRoom(room, ctx, target) };
      })
      .filter((s) => s.score > 0);

    scored.sort((a, b) => b.score - a.score);
    const winners = scored.slice(0, MAX_CONCURRENT);
    const winnerIds = new Set(winners.map((s) => s.room.roomId));

    // Abort any in-flight backfill that fell out of the top-N. This lets the
    // newly hot rooms grab the slot immediately rather than queueing.
    for (const [roomId, controller] of this.inFlight) {
      if (!winnerIds.has(roomId)) {
        controller.abort();
        this.inFlight.delete(roomId);
      }
    }

    for (const { room, target } of winners) {
      if (this.inFlight.has(room.roomId)) continue;
      const controller = new AbortController();
      this.inFlight.set(room.roomId, controller);
      const sdkRoom = room as unknown as {
        backgroundBackfill?: (opts: {
          targetDepth: number;
          abortSignal?: AbortSignal;
          chunkSize?: number;
        }) => Promise<void>;
      };
      const promise = sdkRoom.backgroundBackfill?.({
        targetDepth: target,
        abortSignal: controller.signal,
        chunkSize: 8,
      });
      if (!promise) {
        this.inFlight.delete(room.roomId);
        continue;
      }
      promise
        .then(() => {
          this.cooldownUntil.delete(room.roomId);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          // Back off a failing room so it doesn't monopolize a backfill slot.
          this.cooldownUntil.set(room.roomId, Date.now() + ERROR_COOLDOWN_MS);
          // eslint-disable-next-line no-console
          console.warn(`[backfill] ${room.roomId} backfill failed:`, err);
        })
        .finally(() => {
          if (this.inFlight.get(room.roomId) === controller) {
            this.inFlight.delete(room.roomId);
            // Immediately refill the freed slot instead of waiting for the next interval tick.
            if (!this.stopped) {
              queueMicrotask(() => this.tick(this.lastCtx));
            }
          }
        });
    }
  }

  stop(): void {
    this.stopped = true;
    for (const controller of this.inFlight.values()) controller.abort();
    this.inFlight.clear();
    this.cooldownUntil.clear();
  }
}

export const useBackgroundBackfill = (): void => {
  const mx = useMatrixClient();
  const selectedRoomId = useSelectedRoom();
  const threadsRoomId = useAtomValue(threadsDrawerRoomIdAtom);

  const schedulerRef = useRef<BackfillScheduler | undefined>(undefined);
  const ctxRef = useRef<SchedulerContext>({
    currentRoomId: selectedRoomId,
    threadsRoomId,
  });
  ctxRef.current = { currentRoomId: selectedRoomId, threadsRoomId };

  useEffect(() => {
    const scheduler = new BackfillScheduler(mx);
    schedulerRef.current = scheduler;

    const tick = () => scheduler.tick(ctxRef.current);
    let timelineTimer: number | undefined;
    const onTimeline = () => {
      if (timelineTimer !== undefined) return;
      timelineTimer = window.setTimeout(() => {
        timelineTimer = undefined;
        tick();
      }, TIMELINE_THROTTLE_MS);
    };

    tick();
    const onSync = () => tick();
    mx.on(ClientEvent.Sync, onSync);
    mx.on(RoomEvent.Timeline, onTimeline);
    const intervalId = window.setInterval(tick, TICK_INTERVAL_MS);

    return () => {
      mx.off(ClientEvent.Sync, onSync);
      mx.off(RoomEvent.Timeline, onTimeline);
      window.clearInterval(intervalId);
      if (timelineTimer !== undefined) window.clearTimeout(timelineTimer);
      scheduler.stop();
      schedulerRef.current = undefined;
    };
  }, [mx]);

  // Selection or threads-drawer changes don't need to tear down the scheduler
  // — just nudge it so the new priorities are applied immediately.
  useEffect(() => {
    schedulerRef.current?.tick(ctxRef.current);
  }, [selectedRoomId, threadsRoomId]);
};
