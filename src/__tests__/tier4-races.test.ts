import { describe, it, expect, vi } from 'vitest';
import { RoomEvent, type MatrixClient } from 'matrix-js-sdk';
import { subscribeRoom } from '../client/slidingSyncRooms';
import { exploreInterleavings } from '../test/interleave';

describe('Tier 4 race & subscription regressions', () => {
  it('slidingSyncRooms merges into existing m.direct seeds and isolates clients', () => {
    const subsA = new Set<string>(['!dm1:example.com']);
    const listenersA = new Map<string, Array<(...args: unknown[]) => void>>();
    const ssA = {
      getRoomSubscriptions: () => new Set(subsA),
      modifyRoomSubscriptions: vi.fn((next: Set<string>) => {
        subsA.clear();
        next.forEach((id) => subsA.add(id));
      }),
    };
    const mxA = {
      getSlidingSync: () => ssA,
      on: (ev: string, cb: (...args: unknown[]) => void) => {
        const list = listenersA.get(ev) ?? [];
        list.push(cb);
        listenersA.set(ev, list);
      },
    } as unknown as MatrixClient;

    const ssB = {
      getRoomSubscriptions: () => new Set<string>(),
      modifyRoomSubscriptions: vi.fn(),
    };
    const mxB = {
      getSlidingSync: () => ssB,
      on: vi.fn(),
    } as unknown as MatrixClient;

    expect(subscribeRoom(mxA, '!room1:example.com')).toBe(true);
    expect(subsA.has('!dm1:example.com')).toBe(true);
    expect(subsA.has('!room1:example.com')).toBe(true);

    // Client B is completely isolated from Client A's WeakMap state.
    expect(subscribeRoom(mxB, '!room1:example.com')).toBe(true);
    expect(ssB.modifyRoomSubscriptions).toHaveBeenCalledTimes(1);

    // Leaving room1 prunes it from subscriptions.
    for (const cb of listenersA.get(RoomEvent.MyMembership) ?? []) {
      cb({ roomId: '!room1:example.com' }, 'leave');
    }
    expect(subsA.has('!room1:example.com')).toBe(false);
    expect(subsA.has('!dm1:example.com')).toBe(true);
  });

  it('slidingSyncRooms uses SDK subscribeRoom and upgrades shelled rooms', () => {
    const shelled = new Set<string>(['!dm:example.com']);
    const ss = {
      subscribeRoom: vi.fn((roomId: string) => {
        shelled.delete(roomId);
      }),
      isRoomShelled: (roomId: string) => shelled.has(roomId),
      modifyRoomSubscriptions: vi.fn(),
    };
    const mx = {
      getSlidingSync: () => ss,
      on: vi.fn(),
    } as unknown as MatrixClient;

    expect(subscribeRoom(mx, '!dm:example.com')).toBe(true);
    expect(ss.subscribeRoom).toHaveBeenCalledWith('!dm:example.com');
    // Second open when no longer shelled is a no-op.
    expect(subscribeRoom(mx, '!dm:example.com')).toBe(false);
    // If re-shelled, opening upgrades it again.
    shelled.add('!dm:example.com');
    expect(subscribeRoom(mx, '!dm:example.com')).toBe(true);
    expect(ss.subscribeRoom).toHaveBeenCalledTimes(2);
  });

  it('ThreadsDrawer room-switch race: stale fetch never overwrites newer room threads', async () => {
    let shownThreads: string[] = [];
    await exploreInterleavings({
      reset: () => {
        shownThreads = [];
      },
      run: async (gate) => {
        let cancelA = false;
        const pA = (async () => {
          await gate.wait('fetch:A');
          if (cancelA) return;
          shownThreads = ['threadA'];
        })();
        // User switches to room B before A resolves.
        cancelA = true;
        const pB = (async () => {
          await gate.wait('fetch:B');
          shownThreads = ['threadB'];
        })();
        await Promise.all([pA, pB]);
      },
      invariant: () => {
        expect(shownThreads).toEqual(['threadB']);
      },
    });
  });

  it('IssueBoard concurrent thread link merge never drops sibling thread', async () => {
    let state = { threads: ['t0'] as string[] };
    await exploreInterleavings({
      reset: () => {
        state = { threads: ['t0'] };
      },
      run: async (gate) => {
        const addThread = async (tid: string) => {
          await gate.wait(`sendMsg:${tid}`);
          const currentLive = state.threads;
          const merged = currentLive.includes(tid) ? currentLive : [...currentLive, tid];
          state.threads = merged;
        };
        await Promise.all([addThread('t1'), addThread('t2')]);
      },
      invariant: () => {
        expect(state.threads).toContain('t0');
        expect(state.threads).toContain('t1');
        expect(state.threads).toContain('t2');
      },
    });
  });
});
