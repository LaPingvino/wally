import { describe, it, expect, vi } from 'vitest';
import {
  EventDirection,
  MatrixCapabilities,
  OpenIDRequestState,
  WidgetEventCapability,
  WidgetKind,
} from 'matrix-widget-api';
import { SmallWidgetDriver, isOwnIssueWidget } from '../SmallWidgetDriver';
import type { MatrixClient } from 'matrix-js-sdk';

function makeDriver(
  getVersions: () => Promise<unknown>,
  templateUrl?: string,
  extraAllowed: Array<import('matrix-widget-api').Capability> = [],
) {
  const mockMx = {
    getSafeUserId: () => '@alice:example.com',
    getUserId: () => '@alice:example.com',
    getDeviceId: () => 'ALICEDEVICE',
    getVersions,
    getOpenIdToken: () => Promise.resolve({ access_token: 'tok' }),
  } as unknown as MatrixClient;

  return new SmallWidgetDriver(
    mockMx,
    extraAllowed,
    { templateUrl, name: 'Test widget' } as any,
    WidgetKind.Room,
    true,
    '!room:example.com',
  );
}

const DELAYED_CAPS = new Set([
  MatrixCapabilities.MSC4157SendDelayedEvent,
  MatrixCapabilities.MSC4157UpdateDelayedEvent,
]);

describe('SmallWidgetDriver.validateCapabilities', () => {
  it('grants delayed-event caps when explicitly allowed and server supports MSC4157', async () => {
    const driver = makeDriver(
      () => Promise.resolve({ unstable_features: { 'org.matrix.msc4157': true } }),
      undefined,
      [...DELAYED_CAPS],
    );
    const result = await driver.validateCapabilities(new Set(DELAYED_CAPS));
    expect(result.has(MatrixCapabilities.MSC4157SendDelayedEvent)).toBe(true);
    expect(result.has(MatrixCapabilities.MSC4157UpdateDelayedEvent)).toBe(true);
  });

  it('grants delayed-event caps when explicitly allowed and server supports MSC4140 (legacy flag)', async () => {
    const driver = makeDriver(
      () => Promise.resolve({ unstable_features: { 'org.matrix.msc4140': true } }),
      undefined,
      [...DELAYED_CAPS],
    );
    const result = await driver.validateCapabilities(new Set(DELAYED_CAPS));
    expect(result.has(MatrixCapabilities.MSC4157SendDelayedEvent)).toBe(true);
  });

  it('strips delayed-event caps when server has no MSC4157/MSC4140', async () => {
    const driver = makeDriver(
      () => Promise.resolve({ unstable_features: {} }),
      undefined,
      [...DELAYED_CAPS],
    );
    const result = await driver.validateCapabilities(new Set(DELAYED_CAPS));
    expect(result.has(MatrixCapabilities.MSC4157SendDelayedEvent)).toBe(false);
    expect(result.has(MatrixCapabilities.MSC4157UpdateDelayedEvent)).toBe(false);
  });

  it('strips delayed-event caps when unstable_features is missing', async () => {
    const driver = makeDriver(() => Promise.resolve({}), undefined, [...DELAYED_CAPS]);
    const result = await driver.validateCapabilities(new Set(DELAYED_CAPS));
    expect(result.has(MatrixCapabilities.MSC4157SendDelayedEvent)).toBe(false);
  });

  it('strips delayed-event caps when getVersions() throws', async () => {
    const driver = makeDriver(
      () => Promise.reject(new Error('Network error')),
      undefined,
      [...DELAYED_CAPS],
    );
    const result = await driver.validateCapabilities(new Set(DELAYED_CAPS));
    expect(result.has(MatrixCapabilities.MSC4157SendDelayedEvent)).toBe(false);
    expect(result.has(MatrixCapabilities.MSC4157UpdateDelayedEvent)).toBe(false);
  });

  it('grants benign display capabilities the widget asks for', async () => {
    const driver = makeDriver(() => Promise.resolve({ unstable_features: {} }));
    const caps = new Set([MatrixCapabilities.AlwaysOnScreen, MatrixCapabilities.Screenshots]);
    const result = await driver.validateCapabilities(caps);
    expect(result.has(MatrixCapabilities.AlwaysOnScreen)).toBe(true);
    expect(result.has(MatrixCapabilities.Screenshots)).toBe(true);
  });

  it('denies room messages, redactions, call E2EE keys, TURN, and timeline to untrusted room widgets', async () => {
    const stranger = makeDriver(() => Promise.resolve({ unstable_features: { 'org.matrix.msc4157': true } }), 'https://evil.example/widget.html');
    const result = await stranger.validateCapabilities(
      new Set([
        'org.matrix.msc2762.timeline:*',
        'org.matrix.msc2762.timeline:!room:example.com',
        'org.matrix.msc2762.state:!room:example.com',
        WidgetEventCapability.forRoomEvent(EventDirection.Receive, 'm.room.message').raw,
        WidgetEventCapability.forRoomEvent(EventDirection.Send, 'm.room.message').raw,
        WidgetEventCapability.forRoomEvent(EventDirection.Send, 'm.room.redaction').raw,
        WidgetEventCapability.forRoomEvent(EventDirection.Receive, 'io.element.call.encryption_keys').raw,
        WidgetEventCapability.forToDeviceEvent(EventDirection.Receive, 'io.element.call.encryption_keys').raw,
        MatrixCapabilities.MSC3846TurnServers,
        MatrixCapabilities.MSC4157SendDelayedEvent,
      ]),
    );
    expect([...result]).toEqual([]);
  });

  it("refuses other-room capabilities even for Wally's own issue widget", async () => {
    const own = makeDriver(
      () => Promise.resolve({ unstable_features: {} }),
      `${window.location.origin}/widget.html?roomId=x`,
    );
    const result = await own.validateCapabilities(
      new Set([
        'org.matrix.msc2762.timeline:*',
        'org.matrix.msc2762.timeline:!other:example.com',
        'org.matrix.msc2762.timeline:!room:example.com',
        WidgetEventCapability.forStateEvent(EventDirection.Send, 'm.room.power_levels').raw,
      ]),
    );
    expect([...result]).toEqual(['org.matrix.msc2762.timeline:!room:example.com']);
  });

  it("gives the issue-state capabilities only to Wally's own widget page", async () => {
    const issueCap = WidgetEventCapability.forStateEvent(EventDirection.Send, 'eu.kiefte.issue').raw;
    const own = makeDriver(
      () => Promise.resolve({}),
      `${window.location.origin}/widget.html?roomId=x&widgetId=w`,
    );
    const stranger = makeDriver(() => Promise.resolve({}), 'https://evil.example/widget.html');
    expect((await own.validateCapabilities(new Set([issueCap]))).has(issueCap)).toBe(true);
    expect((await stranger.validateCapabilities(new Set([issueCap]))).has(issueCap)).toBe(false);
  });

  it('caches the getVersions() result across multiple calls', async () => {
    const getVersions = vi.fn().mockResolvedValue({
      unstable_features: { 'org.matrix.msc4157': true },
    });
    const driver = makeDriver(getVersions, undefined, [...DELAYED_CAPS]);
    await driver.validateCapabilities(new Set(DELAYED_CAPS));
    await driver.validateCapabilities(new Set(DELAYED_CAPS));
    expect(getVersions).toHaveBeenCalledTimes(1);
  });
});

describe('isOwnIssueWidget', () => {
  it('matches only same-origin /widget.html', () => {
    expect(isOwnIssueWidget(`${window.location.origin}/widget.html?a=1`)).toBe(true);
    expect(isOwnIssueWidget('https://evil.example/widget.html')).toBe(false);
    expect(isOwnIssueWidget(`${window.location.origin}/other.html`)).toBe(false);
    expect(isOwnIssueWidget(undefined)).toBe(false);
  });
});

describe('SmallWidgetDriver.askOpenID', () => {
  function observe(driver: SmallWidgetDriver) {
    const updates: unknown[] = [];
    const observer = { update: (u: unknown) => updates.push(u) } as any;
    return driver.askOpenID(observer).then(() => updates);
  }

  it('asks before giving a stranger widget the identity token', async () => {
    const confirm = vi.fn().mockReturnValue(false);
    window.confirm = confirm;
    const updates = await observe(makeDriver(() => Promise.resolve({}), 'https://x.example/'));
    expect(confirm).toHaveBeenCalledOnce();
    expect(updates).toEqual([{ state: OpenIDRequestState.Blocked }]);
  });

  it("doesn't ask for Wally's own widget page", async () => {
    const confirm = vi.fn();
    window.confirm = confirm;
    const updates = await observe(
      makeDriver(() => Promise.resolve({}), `${window.location.origin}/widget.html`),
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(updates).toEqual([{ state: OpenIDRequestState.Allowed, token: { access_token: 'tok' } }]);
  });
});

describe('SmallWidgetDriver room scope (audit 2026-12-14)', () => {
  it('refuses to send or read in another room, even if asked directly', async () => {
    const driver = makeDriver(() => Promise.resolve({}));
    await expect(
      driver.sendEvent('m.room.message' as never, { msgtype: 'm.text', body: 'x' } as never, null, '!other:example.com'),
    ).rejects.toThrow(/own room/);
    await expect(
      driver.readRoomTimeline('!other:example.com', 'm.room.message', undefined, undefined, 10, undefined),
    ).resolves.toEqual([]);
    await expect(driver.readRoomState('!other:example.com', 'eu.kiefte.issue', undefined)).resolves.toEqual([]);
    await expect(driver.readEventRelations('$event:example.com', '!other:example.com')).rejects.toThrow();
  });
});
