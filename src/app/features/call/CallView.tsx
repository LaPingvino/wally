import { EventType, Room } from 'matrix-js-sdk';
import React, {
  useContext,
  useCallback,
  useEffect,
  useId,
  MouseEventHandler,
  useRef,
  useState,
  ReactNode,
} from 'react';
import { Box, Button, config, Icon, IconButton, Icons, PopOut, RectCords, Spinner, Text, Tooltip, TooltipProvider } from 'folds';
import { ConnectionState } from 'livekit-client';
import { useCallState } from '../../pages/client/call/CallProvider';
import { useCallMembers } from '../../hooks/useCallMemberships';
import { MicrophoneButton, VideoButton, ScreenShareButton } from './Controls';

import { LiveKitRoomContext } from '../../pages/client/call/PersistentCallContainer';
import { LiveKitVideoGrid, GridLayout } from './LiveKitVideoGrid';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { CallViewUser } from './CallViewUser';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { getMemberDisplayName } from '../../utils/room';
import { getMxIdLocalPart } from '../../utils/matrix';
import * as css from './CallView.css';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { useRoomCreators } from '../../hooks/useRoomCreators';
import { usePowerLevelsContext } from '../../hooks/usePowerLevels';
import { useRoomName } from '../../hooks/useRoomMeta';
import { useWallyConference } from '../../hooks/useWallyConference';
import { BreakoutPanel } from './BreakoutPanel';

/**
 * Video preview for the pre-join screen.
 * Requests camera when video is enabled, releases on disable/unmount.
 */
function PreJoinVideoPreview({ isVideoEnabled }: { isVideoEnabled: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  useEffect(() => {
    if (!isVideoEnabled) {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      if (videoRef.current) videoRef.current.srcObject = null;
      return;
    }

    let cancelled = false;
    navigator.mediaDevices
      .getUserMedia({ video: true })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) videoRef.current.srcObject = stream;
      })
      .catch(() => {
        // Camera not available — silently ignore
      });

    return () => {
      cancelled = true;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, [isVideoEnabled]);

  // Clean up on unmount
  useEffect(
    () => () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
    },
    []
  );

  return (
    <div
      style={{
        width: '100%',
        aspectRatio: '16/9',
        borderRadius: '8px',
        overflow: 'hidden',
        background: 'var(--bg-surface-low, #16213e)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {isVideoEnabled ? (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          aria-label="Camera preview"
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            transform: 'scaleX(-1)',
          }}
        />
      ) : (
        <Icon src={Icons.VideoCameraMute} size="600" />
      )}
    </div>
  );
}

/**
 * Visually hidden live region that announces call state changes to screen readers.
 */
function CallAriaAnnouncer({ isMicOn, isCamOn }: { isMicOn: boolean; isCamOn: boolean }) {
  const [announcement, setAnnouncement] = useState('');
  const isFirstRender = useRef(true);

  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      setAnnouncement(
        `Joined call. Microphone ${isMicOn ? 'on' : 'off'}. Camera ${isCamOn ? 'on' : 'off'}.`
      );
      return;
    }
    // Only announce individual toggle changes after initial join
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const prevMic = useRef(isMicOn);
  const prevCam = useRef(isCamOn);
  useEffect(() => {
    if (prevMic.current !== isMicOn) {
      prevMic.current = isMicOn;
      setAnnouncement(`Microphone ${isMicOn ? 'on' : 'off'}`);
    }
  }, [isMicOn]);
  useEffect(() => {
    if (prevCam.current !== isCamOn) {
      prevCam.current = isCamOn;
      setAnnouncement(`Camera ${isCamOn ? 'on' : 'off'}`);
    }
  }, [isCamOn]);

  return (
    <div
      role="status"
      aria-live="assertive"
      aria-atomic="true"
      style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0,0,0,0)' }}
    >
      {announcement}
    </div>
  );
}

/**
 * Global keyboard shortcuts for active calls.
 * M = toggle mic, V = toggle camera, Escape = end call.
 * Only active when not focused on an input/textarea.
 */
function CallKeyboardShortcuts({
  toggleMic,
  toggleCam,
  hangUp,
}: {
  toggleMic: () => void;
  toggleCam: () => void;
  hangUp: () => void;
}) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement)?.isContentEditable) return;

      if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        toggleMic();
      } else if (e.key === 'v' || e.key === 'V') {
        e.preventDefault();
        toggleCam();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        hangUp();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [toggleMic, toggleCam, hangUp]);

  return null;
}

export function CallViewUserGrid({ children }: { children: ReactNode }) {
  return (
    <Box
      className={css.CallViewUserGrid}
      style={{
        maxWidth: React.Children.count(children) === 4 ? '336px' : '503px',
      }}
    >
      {children}
    </Box>
  );
}

export function CallView({ room }: { room: Room }) {
  const lkCtx = useContext(LiveKitRoomContext);

  const mx = useMatrixClient();

  const [visibleCallNames, setVisibleCallNames] = useState('');
  const joinHeadingId = useId();

  const powerLevels = usePowerLevelsContext();
  const creators = useRoomCreators(room);

  const roomName = useRoomName(room);
  const wallyConference = useWallyConference(room);
  const [guestLinkCopied, setGuestLinkCopied] = useState(false);
  const [breakoutAnchor, setBreakoutAnchor] = useState<RectCords | undefined>();
  const [gridLayout, setGridLayout] = useState<GridLayout>('equal');
  const [pinnedSid, setPinnedSid] = useState<string | null>(null);
  const [showPip, setShowPip] = useState(false);
  const permissions = useRoomPermissions(creators, powerLevels);
  const canJoin = permissions.event(EventType.GroupCallMemberPrefix, mx.getSafeUserId());

  const {
    activeCallRoomId,
    activeBreakoutId,
    setActiveBreakoutId,
    lkConnected,
    isCallViewOpen,
    setCallViewOpen,
    setActiveCallRoomId,
    setLkCredentials,
    hangUp,
    setViewedCallRoomId,
    pendingJoin,
    confirmJoin,
    isAudioEnabled,
    isVideoEnabled,
    setAudioEnabled,
    setVideoEnabled,
  } = useCallState();

  const handleJoinBreakout = useCallback((lkUrl: string, lkToken: string, breakoutId: string) => {
    setLkCredentials(lkUrl, lkToken);
    setActiveBreakoutId(breakoutId);
  }, [setLkCredentials, setActiveBreakoutId]);

  const handleReturnToMain = useCallback(() => {
    setActiveBreakoutId(null);
    setActiveCallRoomId(room.roomId, room.isCallRoom());
    // Keep the call view visible even in text rooms (setActiveCallRoomId defaults
    // isCallViewOpen to room.isCallRoom(), which would collapse a text-room call).
    setCallViewOpen(true);
    // Skip pre-join — we're already in a call
    confirmJoin();
  }, [setActiveBreakoutId, setActiveCallRoomId, setCallViewOpen, confirmJoin, room]);

  const isActiveCallRoom = activeCallRoomId === room.roomId;
  const callIsCurrentAndReady = isActiveCallRoom && lkConnected;
  const callMembers = useCallMembers(mx, room.roomId);

  /** Resolve display name for a call membership, including guests */
  const getMemberName = useCallback((m: typeof callMembers[number]) => {
    const isGuest = m.deviceId?.startsWith('GUEST_') ?? false;
    console.log('[WallyCall:member]', { sender: m.sender, deviceId: m.deviceId, isGuest, membershipID: m.membershipID });
    if (isGuest) {
      // Read display_name from the call.member state event content
      const allEvents = room.currentState.getStateEvents(EventType.GroupCallMemberPrefix);
      for (const evt of allEvents) {
        const c = evt.getContent<{ device_id?: string; display_name?: string }>();
        if (c.device_id === m.deviceId && c.display_name) {
          return `${c.display_name} (Guest)`;
        }
      }
      return `Guest (${m.deviceId?.slice(6, 14) ?? '?'})`;
    }
    return getMemberDisplayName(room, m.sender ?? '') ?? getMxIdLocalPart(m.sender ?? '');
  }, [room]);

  const memberDisplayNames = callMembers.map(getMemberName);

  const { navigateRoom } = useRoomNavigate();
  const screenSize = useScreenSizeContext();
  const isMobile = screenSize === ScreenSize.Mobile;
  // Mobile defaults: show PiP self-view
  useEffect(() => {
    if (isMobile) setShowPip(true);
  }, [isMobile]);

  const handleJoinVCClick: MouseEventHandler<HTMLElement> = (evt) => {
    if (!canJoin) return;

    if (isMobile) {
      evt.stopPropagation();
      setViewedCallRoomId(room.roomId);
      navigateRoom(room.roomId);
    }
    if (!callIsCurrentAndReady) {
      hangUp();
      setActiveCallRoomId(room.roomId, true);
    }
  };

  // NOTE: Visibility is driven by isCallViewOpen (set in CallProvider when call starts).
  // For voice rooms isCallViewOpen=true by default; for regular rooms isCallViewOpen=false.
  const isCallViewVisible = (room.isCallRoom() || isActiveCallRoom) && isCallViewOpen;

  useEffect(() => {
    if (memberDisplayNames.length <= 2) {
      setVisibleCallNames(memberDisplayNames.join(' and '));
    } else {
      const visible = memberDisplayNames.slice(0, 2);
      const remaining = memberDisplayNames.length - 2;

      setVisibleCallNames(
        `${visible.join(', ')}, and ${remaining} other${remaining > 1 ? 's' : ''}`
      );
    }
  }, [memberDisplayNames]);

  return (
    <Box
      grow="Yes"
      direction="Column"
      style={{ display: isCallViewVisible ? 'flex' : 'none', position: 'relative', overflow: 'hidden' }}
    >
      {/* Pre-join screen — fills this call panel only (position: relative on parent) */}
      {isActiveCallRoom && pendingJoin && (
        <Box
          role="dialog"
          aria-labelledby={joinHeadingId}
          grow="Yes"
          direction="Column"
          alignItems="Center"
          justifyContent="Center"
          gap="400"
        >
          <Box
            direction="Column"
            alignItems="Center"
            gap="400"
            style={{ padding: '32px', maxWidth: '480px', width: '100%' }}
          >
            <PreJoinVideoPreview isVideoEnabled={isVideoEnabled} />
            <Text id={joinHeadingId} size="H4" style={{ textAlign: 'center' }}>
              {roomName}
            </Text>
            <Box direction="Row" gap="300">
              <MicrophoneButton
                enabled={isAudioEnabled}
                onToggle={() => setAudioEnabled(!isAudioEnabled)}
              />
              <VideoButton
                enabled={isVideoEnabled}
                onToggle={() => setVideoEnabled(!isVideoEnabled)}
              />
            </Box>
            <Box direction="Row" gap="200">
              <Button
                variant="Critical"
                fill="Soft"
                onClick={hangUp}
                aria-label="Cancel joining call"
              >
                <Text size="B400">Cancel</Text>
              </Button>
              <Button
                // eslint-disable-next-line jsx-a11y/no-autofocus
                autoFocus
                variant="Success"
                fill="Solid"
                before={<Icon src={Icons.Phone} size="200" filled />}
                onClick={confirmJoin}
                aria-label={`Join call in ${roomName}`}
              >
                <Text size="B400">Join</Text>
              </Button>
            </Box>
          </Box>
        </Box>
      )}

      {/* Keyboard shortcuts + ARIA announcements for call controls */}
      {isActiveCallRoom && !pendingJoin && lkCtx && (
        <>
          <CallKeyboardShortcuts
            toggleMic={lkCtx.toggleMicrophone}
            toggleCam={lkCtx.toggleCamera}
            hangUp={hangUp}
          />
          <CallAriaAnnouncer isMicOn={lkCtx.isMicEnabled} isCamOn={lkCtx.isCamEnabled} />
        </>
      )}

      {/* Active call: LK video grid + controls */}
      {isActiveCallRoom && !pendingJoin && (
        <Box grow="Yes" direction="Column" style={{ position: 'relative' }}>
          {/* Connection status overlay */}
          {lkCtx && lkCtx.connectionState !== ConnectionState.Connected && (
            <Box
              role="status"
              aria-live="polite"
              justifyContent="Center"
              alignItems="Center"
              style={{ position: 'absolute', inset: 0, zIndex: 2, background: 'rgba(0,0,0,0.5)' }}
            >
              <Box direction="Column" alignItems="Center" gap="200">
                <Spinner aria-hidden="true" />
                <Text size="T300" style={{ color: '#eee' }}>
                  {lkCtx.connectionState === ConnectionState.Reconnecting ? 'Reconnecting...' : 'Connecting...'}
                </Text>
              </Box>
            </Box>
          )}
          {/* Video grid */}
          {lkCtx && (
            <LiveKitVideoGrid
              localParticipant={lkCtx.localParticipant}
              remoteParticipants={lkCtx.remoteParticipants}
              isScreenShareEnabled={lkCtx.isScreenShareEnabled}
              matrixRoom={room}
              layout={gridLayout}
              lkRoom={lkCtx.room}
              extraRooms={lkCtx.extraRooms}
              showPip={showPip}
              pinnedParticipantSid={pinnedSid}
              onPinParticipant={(sid) => {
                setPinnedSid(sid);
                if (sid) setGridLayout('spotlight');
              }}
            />
          )}
          {/* Call controls */}
          {lkCtx && (
            <Box role="toolbar" aria-label="Call controls" justifyContent="Center" alignItems="Center" gap="200" style={{ padding: '8px', flexWrap: 'wrap' }}>
              <MicrophoneButton enabled={lkCtx.isMicEnabled} onToggle={lkCtx.toggleMicrophone} />
              <VideoButton enabled={lkCtx.isCamEnabled} onToggle={lkCtx.toggleCamera} />
              <ScreenShareButton enabled={lkCtx.isScreenShareEnabled} onToggle={lkCtx.toggleScreenShare} />
              <TooltipProvider
                position="Top"
                delay={500}
                tooltip={<Tooltip><Text size="T200">{gridLayout === 'equal' ? 'Spotlight View' : 'Grid View'}</Text></Tooltip>}
              >
                {(anchorRef) => (
                  <IconButton
                    ref={anchorRef}
                    variant={gridLayout === 'spotlight' ? 'Success' : 'Surface'}
                    fill="Soft"
                    radii="400"
                    size="400"
                    outlined
                    aria-label={gridLayout === 'equal' ? 'Switch to spotlight view' : 'Switch to grid view'}
                    aria-pressed={gridLayout === 'spotlight'}
                    onClick={() => {
                      setGridLayout((l) => l === 'equal' ? 'spotlight' : 'equal');
                    }}
                  >
                    <Icon size="400" src={gridLayout === 'equal' ? Icons.Pin : Icons.Explore} />
                  </IconButton>
                )}
              </TooltipProvider>
              <TooltipProvider
                position="Top"
                delay={500}
                tooltip={<Tooltip><Text size="T200">{showPip ? 'Show Self in Grid' : 'Float Self (PiP)'}</Text></Tooltip>}
              >
                {(anchorRef) => (
                  <IconButton
                    ref={anchorRef}
                    variant={showPip ? 'Success' : 'Surface'}
                    fill="Soft"
                    radii="400"
                    size="400"
                    outlined
                    aria-label={showPip ? 'Show self in grid' : 'Float self as picture-in-picture'}
                    aria-pressed={showPip}
                    onClick={() => setShowPip((v) => !v)}
                  >
                    <Icon size="400" src={Icons.Flag} />
                  </IconButton>
                )}
              </TooltipProvider>
              {wallyConference.available && wallyConference.endpoint && (
                <>
                  <TooltipProvider
                    position="Top"
                    delay={500}
                    tooltip={
                      <Tooltip>
                        <Text size="T200">{guestLinkCopied ? 'Link Copied!' : 'Invite Guest'}</Text>
                      </Tooltip>
                    }
                  >
                    {(anchorRef) => (
                      <IconButton
                        ref={anchorRef}
                        variant={guestLinkCopied ? 'Success' : 'Surface'}
                        fill="Soft"
                        radii="400"
                        size="400"
                        outlined
                        aria-label={guestLinkCopied ? 'Guest link copied' : 'Invite guest to call'}
                        onClick={() => {
                          const base = (wallyConference.endpoint ?? '').trim().replace(/\/+$/, '');
                          if (!/^https:\/\//i.test(base)) return;
                          const joinUrl = `${base}/${encodeURIComponent(room.roomId)}`;
                          navigator.clipboard.writeText(joinUrl);
                          setGuestLinkCopied(true);
                          setTimeout(() => setGuestLinkCopied(false), 2000);
                        }}
                      >
                        <Icon size="400" src={Icons.Link} filled={guestLinkCopied} />
                      </IconButton>
                    )}
                  </TooltipProvider>
                  <PopOut
                    anchor={breakoutAnchor}
                    position="Top"
                    align="End"
                    offset={8}
                    content={
                      breakoutAnchor ? (
                        <BreakoutPanel
                          room={room}
                          mx={mx}
                          endpoint={wallyConference.endpoint!}
                          userId={mx.getSafeUserId()}
                          onClose={() => setBreakoutAnchor(undefined)}
                          onJoinBreakout={handleJoinBreakout}
                          onReturnToMain={handleReturnToMain}
                          activeBreakoutId={activeBreakoutId}
                        />
                      ) : null
                    }
                  >
                    <TooltipProvider
                      position="Top"
                      delay={500}
                      tooltip={
                        <Tooltip>
                          <Text size="T200">Breakout Rooms</Text>
                        </Tooltip>
                      }
                    >
                      {(anchorRef) => (
                        <IconButton
                          ref={anchorRef}
                          variant={breakoutAnchor ? 'Success' : 'Surface'}
                          fill="Soft"
                          radii="400"
                          size="400"
                          outlined
                          aria-label="Manage breakout rooms"
                          onClick={(evt: React.MouseEvent<HTMLButtonElement>) => {
                            setBreakoutAnchor(
                              breakoutAnchor ? undefined : evt.currentTarget.getBoundingClientRect()
                            );
                          }}
                        >
                          <Icon size="400" src={Icons.Space} filled={!!breakoutAnchor} />
                        </IconButton>
                      )}
                    </TooltipProvider>
                  </PopOut>
                </>
              )}
              <Button variant="Critical" fill="Solid" onClick={hangUp} aria-label="End call">
                <Text size="B400">End</Text>
              </Button>
            </Box>
          )}
          {/* Error display */}
          {lkCtx?.error && (
            <Box role="alert" justifyContent="Center" style={{ padding: '8px' }}>
              <Text size="T200" style={{ color: 'var(--mx-critical)' }}>{lkCtx.error}</Text>
            </Box>
          )}
        </Box>
      )}

      {/* Not in call: member avatars + join button */}
      {!isActiveCallRoom && (
        <Box
          grow="Yes"
          justifyContent="Center"
          alignItems="Center"
          direction="Column"
          gap="300"
        >
          <CallViewUserGrid>
            {callMembers.slice(0, 6).map((callMember) => (
              <CallViewUser key={callMember.membershipID} room={room} callMembership={callMember} />
            ))}
          </CallViewUserGrid>

          <Box
            direction="Column"
            alignItems="Center"
            style={{
              paddingBlock: config.space.S200,
            }}
          >
            <Text
              size="H1"
              as="h2"
              style={{
                paddingBottom: config.space.S300,
              }}
            >
              {roomName}
            </Text>
            <Text size="T200">
              {visibleCallNames !== '' ? visibleCallNames : 'No one'}{' '}
              {memberDisplayNames.length > 1 ? 'are' : 'is'} currently in voice
            </Text>
          </Box>
          <Button
            variant="Secondary"
            disabled={!canJoin || isActiveCallRoom}
            onClick={handleJoinVCClick}
          >
            {isActiveCallRoom ? (
              <Box justifyContent="Center" alignItems="Center" gap="200">
                <Spinner />
                <Text size="B500">{activeCallRoomId === room.roomId ? `Joining` : 'Join Voice'}</Text>
              </Box>
            ) : (
              <Text size="B500">{canJoin ? 'Join Voice' : 'Channel Locked'}</Text>
            )}
          </Button>
        </Box>
      )}
    </Box>
  );
}
