/*
 * Copyright 2024 New Vector Ltd.
 * Copyright 2020-2023 The Matrix.org Foundation C.I.C.
 *
 * SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
 * Please see LICENSE files in the repository root for full details.
 */

import { EventEmitter } from 'events';
import {
  ClientEvent,
  Direction,
  IEvent,
  KnownMembership,
  MatrixClient,
  MatrixEvent,
  MatrixEventEvent,
} from 'matrix-js-sdk';
import {
  ClientWidgetApi,
  EventDirection,
  IRoomEvent,
  IStickyActionRequest,
  IWidget,
  IWidgetData,
  MatrixCapabilities,
  WidgetApiFromWidgetAction,
  WidgetEventCapability,
  WidgetKind,
} from 'matrix-widget-api';
import { CinnyWidget } from './CinnyWidget';
import { SmallWidgetDriver } from './SmallWidgetDriver';
import { callDebug } from './callDebug';

export interface IApp extends IWidget {
  client: MatrixClient;
  roomId: string;
  eventId?: string;
  avatar_url?: string;
  sender: string;
  'io.element.managed_hybrid'?: boolean;
}

export class SmallWidget extends EventEmitter {
  private client: MatrixClient;

  private messaging: ClientWidgetApi | null = null;

  private mockWidget: CinnyWidget;

  public roomId?: string;

  public url?: string;

  public iframe: HTMLIFrameElement | null = null;

  private type: string; // Type of the widget (e.g., 'm.call')

  private readUpToMap: { [roomId: string]: string } = {}; // room ID to event ID

  private readonly eventsToFeed = new WeakSet<MatrixEvent>();

  private stickyPromise?: () => Promise<void>;

  constructor(private iapp: IApp) {
    super();
    this.client = iapp.client;
    this.roomId = iapp.roomId;
    this.url = iapp.url;
    this.type = iapp.type;
    this.mockWidget = new CinnyWidget(iapp);
  }

  /**
   * Initializes the widget messaging API.
   * @param iframe - The HTMLIFrameElement to bind to.
   * @returns The initialized ClientWidgetApi instance.
   */
  startMessaging(iframe: HTMLIFrameElement): ClientWidgetApi {
    callDebug('widget', 'startMessaging', { roomId: this.roomId, widgetUrl: this.url });
    // Ensure the driver is correctly instantiated
    // The capabilities array might need adjustment based on required permissions
    const driver = new SmallWidgetDriver(
      this.client,
      [],
      this.mockWidget,
      WidgetKind.Room,
      true,
      this.roomId
    );
    this.iframe = iframe;
    this.messaging = new ClientWidgetApi(this.mockWidget, iframe, driver);
    // Tell the host API which room is being viewed so read_events uses the
    // non-deprecated readRoomState / readRoomTimeline driver path.
    if (this.roomId) this.messaging.setViewedRoomId(this.roomId);

    // Emit events during the widget lifecycle
    this.messaging.on('preparing', () => this.emit('preparing'));
    this.messaging.on('error:preparing', (err: unknown) => this.emit('error:preparing', err));
    this.messaging.once('ready', () => this.emit('ready'));
    // this.messaging.on("capabilitiesNotified", () => this.emit("capabilitiesNotified")); // Uncomment if needed

    // Populate the map of "read up to" events for this widget with the current event in every room.
    // This is a bit inefficient, but should be okay. We do this for all rooms in case the widget
    // requests timeline capabilities in other rooms down the road. It's just easier to manage here.
    // eslint-disable-next-line no-restricted-syntax
    for (const room of this.client.getRooms()) {
      // Timelines are most recent last
      const events = room.getLiveTimeline()?.getEvents() || [];
      const roomEvent = events[events.length - 1];
      // force later code to think the room is fresh
      if (roomEvent) {
        const eventId = roomEvent.getId();
        if (eventId) this.readUpToMap[room.roomId] = eventId;
      }
    }

    this.messaging.on('action:org.matrix.msc2876.read_events', (ev: CustomEvent) => {
      const room = this.client.getRoom(this.roomId);
      const events: Partial<IEvent>[] = [];
      const { type, state_key: stateKey, limit } = ev.detail.data;
      // Answer only state the widget may read, respecting both specific state_key and limit.
      const requiredCap =
        typeof type === 'string' && typeof stateKey === 'string'
          ? WidgetEventCapability.forStateEvent(EventDirection.Receive, type, stateKey).raw
          : typeof type === 'string'
            ? WidgetEventCapability.forStateEvent(EventDirection.Receive, type).raw
            : '';
      const canRead =
        typeof type === 'string' &&
        stateKey !== undefined &&
        (this.messaging?.hasCapability(requiredCap) ||
          this.messaging?.hasCapability(
            WidgetEventCapability.forStateEvent(EventDirection.Receive, type).raw
          ));
      if (!canRead) return undefined;

      ev.preventDefault();
      if (room === null) {
        return this.messaging?.transport.reply(ev.detail, { events });
      }
      const state = room.getLiveTimeline().getState(Direction.Forward);
      if (state === undefined) {
        return this.messaging?.transport.reply(ev.detail, { events });
      }

      const max = typeof limit === 'number' && limit > 0 ? limit : Infinity;
      const stateEvents = state.events?.get(type);
      if (typeof stateKey === 'string') {
        const single = stateEvents?.get(stateKey);
        if (single) events.push(single.getEffectiveEvent());
      } else {
        Array.from(stateEvents?.values() ?? [])
          .slice(0, max)
          .forEach((eventObject) => {
            events.push(eventObject.getEffectiveEvent());
          });
      }

      return this.messaging?.transport.reply(ev.detail, { events });
    });

    this.client.on(ClientEvent.Event, this.onEvent);
    this.client.on(MatrixEventEvent.Decrypted, this.onEventDecrypted);
    this.client.on(ClientEvent.ToDeviceEvent, this.onToDeviceEvent);
    // NOTE: io.element.join is intentionally NOT handled here.
    // CallProvider.tsx handles it (sets isActiveCallReady + replies once).
    // Having a handler here too would cause a double-reply, potentially
    // corrupting EC's widget-api state machine after the lobby join.

    this.messaging.on(
      `action:${WidgetApiFromWidgetAction.UpdateAlwaysOnScreen}`,
      async (ev: CustomEvent<IStickyActionRequest>) => {
        if (this.messaging?.hasCapability(MatrixCapabilities.AlwaysOnScreen)) {
          ev.preventDefault();
          if (ev.detail.data.value) {
            // If the widget wants to become sticky we wait for the stickyPromise to resolve
            if (this.stickyPromise) await this.stickyPromise();
          }
          // Always reply — not replying causes a 10-second timeout in EC (e.g. after the lobby
          // sends UpdateAlwaysOnScreen(false) to release sticky mode).
          this.messaging.transport.reply(ev.detail, {});
        }
      }
    );

    return this.messaging;
  }

  private onEvent = (ev: MatrixEvent): void => {
    void this.client.decryptEventIfNeeded(ev).catch(() => {});
    this.feedEvent(ev);
  };

  private onEventDecrypted = (ev: MatrixEvent): void => {
    this.feedEvent(ev);
  };

  private onReadEvent = (ev: MatrixEvent): void => {
    this.feedEvent(ev);
  };

  private onToDeviceEvent = async (ev: MatrixEvent): Promise<void> => {
    try {
      await this.client.decryptEventIfNeeded(ev);
      if (ev.isDecryptionFailure()) return;
      await this.messaging?.feedToDevice(ev.getEffectiveEvent() as IRoomEvent, ev.isEncrypted());
    } catch {
      // ignore decryption or stopped-widget transport failures
    }
  };

  /**
   * Determines whether the event comes from a room that we've been invited to
   * (in which case we likely don't have the full timeline).
   */
  private isFromInvite(ev: MatrixEvent): boolean {
    const room = this.client.getRoom(ev.getRoomId());
    return room?.getMyMembership() === KnownMembership.Invite;
  }

  /**
   * Determines whether the event has a relation to an unknown parent.
   */
  private relatesToUnknown(ev: MatrixEvent): boolean {
    // Replies to unknown events don't count
    if (!ev.relationEventId || ev.replyEventId) return false;
    const room = this.client.getRoom(ev.getRoomId());
    return room === null || !room.findEventById(ev.relationEventId);
  }

  // eslint-disable-next-line class-methods-use-this
  private arrayFastClone<T>(a: T[]): T[] {
    return a.slice(0, a.length);
  }

  private advanceReadUpToMarker(ev: MatrixEvent): boolean {
    const evId = ev.getId();
    if (evId === undefined) return false;
    const roomId = ev.getRoomId();
    if (roomId === undefined) return false;
    const room = this.client.getRoom(roomId);
    if (room === null) return false;

    const upToEventId = this.readUpToMap[ev.getRoomId()!];
    if (!upToEventId) {
      // There's no marker yet; start it at this event
      this.readUpToMap[roomId] = evId;
      return true;
    }

    // Small optimization for exact match (skip the search)
    if (upToEventId === evId) return false;

    // Timelines are most recent last, so reverse the order and limit ourselves to 100 events
    // to avoid overusing the CPU.
    const timeline = room.getLiveTimeline();
    const events = this.arrayFastClone(timeline.getEvents()).reverse().slice(0, 100);

    let advanced = false;

    events.some((timelineEvent) => {
      const id = timelineEvent.getId();

      if (id === upToEventId) {
        // The event must be somewhere before the "read up to" marker
        return true;
      }

      if (id === evId) {
        // The event is after the marker; advance it
        this.readUpToMap[roomId] = evId;
        advanced = true;
        return true;
      }
      // We can't say for sure whether the widget has seen the event; let's
      // just assume that it has
      return false;
    });

    return advanced;
  }

  private feedEvent(ev: MatrixEvent): void {
    if (this.messaging === null) return;

    if (
      // If we had decided earlier to feed this event to the widget, but
      // it just wasn't ready, give it another try
      this.eventsToFeed.delete(ev) ||
      // Skip marker timeline check for events with relations to unknown parent because these
      // events are not added to the timeline here and will be ignored otherwise:
      // https://github.com/matrix-org/matrix-js-sdk/blob/d3dfcd924201d71b434af3d77343b5229b6ed75e/src/models/room.ts#L2207-L2213
      this.relatesToUnknown(ev) ||
      // Skip marker timeline check for rooms where membership is
      // 'invite', otherwise the membership event from the invitation room
      // will advance the marker and new state events will not be
      // forwarded to the widget.
      this.isFromInvite(ev) ||
      // Check whether this event would be before or after our "read up to" marker. If it's
      // before, or we can't decide, then we assume the widget will have already seen the event.
      // If the event is after, or we don't have a marker for the room, then the marker will advance and we'll
      // send it through.
      // This approach of "read up to" prevents widgets receiving decryption spam from startup or
      // receiving ancient events from backfill and such.
      this.advanceReadUpToMarker(ev)
    ) {
      // If the event is still being decrypted, remember that we want to
      // feed it to the widget (even if not strictly in the order given by
      // the timeline) and get back to it later
      if (ev.isBeingDecrypted() || ev.isDecryptionFailure()) {
        this.eventsToFeed.add(ev);
      } else {
        const raw = ev.getEffectiveEvent();
        if (ev.getType() === 'org.matrix.msc3401.call.member' || ev.getType() === 'm.call.member') {
          callDebug('sfu', 'feedEvent call.member', {
            type: ev.getType(),
            sender: ev.getSender(),
            roomId: ev.getRoomId(),
          });
        }
        this.messaging.feedEvent(raw as IRoomEvent, this.roomId ?? '').catch(() => null);
      }
    }
  }

  /**
   * Stops the widget messaging and cleans up resources.
   */
  stopMessaging() {
    callDebug('widget', 'stopMessaging', { roomId: this.roomId });
    this.client.off(ClientEvent.Event, this.onEvent);
    this.client.off(MatrixEventEvent.Decrypted, this.onEventDecrypted);
    this.client.off(ClientEvent.ToDeviceEvent, this.onToDeviceEvent);
    if (this.messaging) {
      this.messaging.stop();
      this.messaging.removeAllListeners();
      this.messaging = null;
    }
  }
}

export const createVirtualWidget = (
  client: MatrixClient,
  id: string,
  creatorUserId: string,
  name: string,
  type: string,
  url: URL,
  waitForIframeLoad: boolean,
  data: IWidgetData,
  roomId: string
): IApp => ({
  client,
  id,
  creatorUserId,
  name,
  type,
  url: url.toString(), // Store URL as string in the definition
  waitForIframeLoad,
  data,
  roomId,
  // Add other required fields from IWidget if necessary
  sender: creatorUserId, // Example: Assuming sender is the creator
});
