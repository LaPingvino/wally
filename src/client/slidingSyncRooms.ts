import { RoomEvent, type MatrixClient, type Room } from 'matrix-js-sdk';

// Per-room sliding-sync subscriptions.
//
// Single source of truth for per-room subscriptions per MatrixClient:
//   - Prefers Tier 0's `ss.subscribeRoom(roomId)` (merges into desired subs,
//     upgrades shelled m.direct rooms, prunes left rooms automatically).
//   - Falls back to merging into `ss.getRoomSubscriptions()` (never clobbering
//     m.direct seeds), caps LRU size, prunes on leave, and scopes all state in a
//     WeakMap<MatrixClient, ...> so multi-account/logout never leaks room IDs.

type SlidingSyncLike = {
  subscribeRoom?: (roomId: string) => void;
  getRoomSubscriptions?: () => Set<string>;
  modifyRoomSubscriptions: (s: Set<string>) => void;
  resend?: () => void;
};

const MAX_CLIENT_SUBS = 60;

interface ClientSubState {
  // Ordered oldest → newest for LRU pruning when falling back to modifyRoomSubscriptions.
  opened: string[];
  leaveWired: boolean;
}

const stateByClient = new WeakMap<MatrixClient, ClientSubState>();

function getState(mx: MatrixClient): ClientSubState {
  let st = stateByClient.get(mx);
  if (!st) {
    st = { opened: [], leaveWired: false };
    stateByClient.set(mx, st);
  }
  return st;
}

const getSlidingSync = (mx: MatrixClient): SlidingSyncLike | undefined =>
  (mx as unknown as { getSlidingSync?: () => SlidingSyncLike | undefined }).getSlidingSync?.();

function touchLru(list: string[], roomId: string): boolean {
  const idx = list.indexOf(roomId);
  if (idx !== -1) {
    list.splice(idx, 1);
    list.push(roomId);
    return false;
  }
  list.push(roomId);
  return true;
}

function wireLeavePruning(mx: MatrixClient, st: ClientSubState): void {
  if (st.leaveWired) return;
  st.leaveWired = true;
  mx.on(RoomEvent.MyMembership, (room: Room, membership: string) => {
    if (membership !== 'leave' && membership !== 'ban') return;
    const idx = st.opened.indexOf(room.roomId);
    if (idx !== -1) st.opened.splice(idx, 1);
    const ss = getSlidingSync(mx);
    if (!ss || ss.subscribeRoom) return; // SDK handles leave pruning when subscribeRoom exists
    try {
      const current = new Set(ss.getRoomSubscriptions?.() ?? st.opened);
      if (current.delete(room.roomId)) {
        ss.modifyRoomSubscriptions(current);
      }
    } catch {
      // ignore if sync is stopped
    }
  });
}

// Returns true when this call actually added/upgraded the subscription —
// modifyRoomSubscriptions / subscribeRoom queues the resend itself, so a caller
// that also wants a bumpSync can skip it.
export function subscribeRoom(mx: MatrixClient, roomId: string): boolean {
  const ss = getSlidingSync(mx);
  if (!ss) return false;
  const st = getState(mx);
  wireLeavePruning(mx, st);

  const isNew = touchLru(st.opened, roomId);
  if (typeof ss.subscribeRoom === 'function') {
    // Always let the SDK upgrade a shelled m.direct room on first open; for
    // already-subscribed full rooms it's a cheap no-op.
    const isShelled = (ss as unknown as { isRoomShelled?: (id: string) => boolean }).isRoomShelled?.(roomId) ?? false;
    if (!isNew && !isShelled) return false;
    try {
      ss.subscribeRoom(roomId);
      return true;
    } catch {
      return false;
    }
  }

  if (!isNew) return false;
  try {
    // Merge into existing SDK subscriptions (preserving m.direct seeds) instead
    // of overwriting the whole set.
    const merged = new Set(ss.getRoomSubscriptions?.() ?? []);
    while (st.opened.length > MAX_CLIENT_SUBS) {
      const evicted = st.opened.shift();
      if (evicted && evicted !== roomId) merged.delete(evicted);
    }
    merged.add(roomId);
    ss.modifyRoomSubscriptions(merged);
    return true;
  } catch {
    return false;
  }
}

// "Catch up now" — reissue the CURRENT sliding-sync request so the server
// recomputes and streams what changed, instead of leaving us waiting out the
// 30s wake-driven long poll.
//
// Only ever call this off a REAL local signal (we just joined a room, the user
// pressed refresh). Never on a timer and never blind: it is a queued resend, so
// a periodic poke is at best noise and at worst an extra round-trip per tick.
// (It no longer ABORTS the in-flight request — that was lossy against
// Continuwuity; see SlidingSync.resend in the fork.) Mirrors WukkieMail's
// MatrixSource.bumpSync.
//
// No-op under classic /sync — and deliberately NOT a /sync call, because every
// /sync that advances `since` deletes this device's to-device queue.
export function bumpSync(mx: MatrixClient): void {
  try {
    getSlidingSync(mx)?.resend?.();
  } catch {
    // not running yet / unsupported — the next poll picks the change up anyway
  }
}
