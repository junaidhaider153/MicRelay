import {
  ConnectionState,
  Room,
  RoomEvent,
  Track,
  createLocalAudioTrack,
  type LocalAudioTrack,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  type TrackPublication,
} from "livekit-client";
import {
  CAPTURE_DEFAULTS,
  EMPTY_HOST_TELEMETRY,
  buildSafeAudioConstraints,
  createTransmitController,
  extractTrackSettings,
  parseHostAudioTelemetry,
  parseIceDiagnostics,
  type HostAudioTelemetry,
  type IceDiagnostics,
  type TrackSettingsDiagnostics,
  type TransmitController,
} from "./audioConstraints.js";

export type HostConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

export interface RemoteAudioTrackEvent {
  mediaStreamTrack: MediaStreamTrack;
  participantIdentity: string;
  trackSid: string;
}

export interface ConnectHostReceiveOnlyOptions {
  livekitUrl: string;
  token: string;
  /** Optional diagnostic flag (T3.2 Row 5): forces ICE relay-only (`TURN/TLS`) transport. */
  forceRelay?: boolean;
  onAudioTrackSubscribed: (event: RemoteAudioTrackEvent) => void;
  onAudioTrackUnsubscribed: (event: { participantIdentity: string; trackSid: string }) => void;
  onConnectionStateChanged?: (state: HostConnectionState) => void;
  onDisconnected?: () => void;
}

export interface HostRoomConnection {
  getTelemetry?: () => Promise<HostAudioTelemetry>;
  /**
   * Opt-in Host Talkback (Hold to Reply): lazily acquires the host mic with EC/NS/AGC,
   * mutes BEFORE publishing, and arms serialized PTT control. Never called automatically.
   */
  enableTalkback?: () => Promise<void>;
  /** Mutes/unmutes the armed host talkback track (serialized to prevent stuck-hot races). */
  setHostTransmitting?: (active: boolean) => Promise<void>;
  /** Mutes, unpublishes, and stops the host talkback mic track cleanly. */
  disableTalkback?: () => Promise<void>;
  disconnect: () => Promise<void>;
}

function mapConnectionState(state: ConnectionState): HostConnectionState {
  switch (state) {
    case ConnectionState.Connected:
      return "connected";
    case ConnectionState.Connecting:
      return "connecting";
    case ConnectionState.Reconnecting:
    case ConnectionState.SignalReconnecting:
      return "reconnecting";
    case ConnectionState.Disconnected:
    default:
      return "disconnected";
  }
}

function isHostIdentity(identity: string): boolean {
  return identity.startsWith("host_");
}

interface HostAudioSubscriptionCallbacks {
  onHostSpeakingChange?: (speaking: boolean) => void;
  onAudioPlaybackBlocked?: (blocked: boolean) => void;
}

interface HostAudioSubscriptionHandle {
  subscribeExistingHostTracks: () => void;
  unlockHostAudio: () => Promise<void>;
  cleanup: () => void;
}

/**
 * Shared attendee-side host audio subscriber used by both `connectSpeakerPublisher` and
 * `connectAttendeeListener`.
 *
 * SECURITY / BANDWIDTH SAFEGUARD:
 * - Room MUST connect with `autoSubscribe: false`.
 * - Calls `publication.setSubscribed(true)` ONLY for `host_*` remote audio publications so
 *   attendees never subscribe to or download any other attendee's audio.
 * - Manages a single hidden `<audio>` playback element, detects browser autoplay blocks,
 *   and drives `onHostSpeakingChange` directly from LiveKit TrackMuted/TrackUnmuted events.
 */
function attachHostAudioSubscription(
  room: Room,
  callbacks: HostAudioSubscriptionCallbacks
): HostAudioSubscriptionHandle {
  let hostAudioTrack: RemoteTrack | null = null;
  let hostAudioEl: HTMLAudioElement | null = null;
  let lastSpeaking = false;

  const setSpeaking = (next: boolean) => {
    if (lastSpeaking !== next) {
      lastSpeaking = next;
      callbacks.onHostSpeakingChange?.(next);
    }
  };

  const detachHostAudioElement = () => {
    if (hostAudioTrack && hostAudioEl) {
      try {
        hostAudioTrack.detach(hostAudioEl);
      } catch {
        // Ignore detach errors during teardown.
      }
    }
    hostAudioTrack = null;

    if (hostAudioEl) {
      try {
        hostAudioEl.pause();
        hostAudioEl.srcObject = null;
        hostAudioEl.remove();
      } catch {
        // Ignore DOM teardown errors.
      }
      hostAudioEl = null;
    }
    callbacks.onAudioPlaybackBlocked?.(false);
    setSpeaking(false);
  };

  const subscribeIfHostAudio = (
    publication: RemoteTrackPublication,
    participant: RemoteParticipant
  ) => {
    if (!isHostIdentity(participant.identity)) {
      return;
    }
    if (publication.kind !== Track.Kind.Audio) {
      return;
    }
    if (!publication.isSubscribed) {
      publication.setSubscribed(true);
    }
  };

  const subscribeExistingHostTracks = () => {
    for (const participant of room.remoteParticipants.values()) {
      if (!isHostIdentity(participant.identity)) {
        continue;
      }
      for (const publication of participant.audioTrackPublications.values()) {
        subscribeIfHostAudio(publication, participant);
      }
    }
  };

  const handleParticipantConnected = (participant: RemoteParticipant) => {
    if (!isHostIdentity(participant.identity)) {
      return;
    }
    for (const publication of participant.audioTrackPublications.values()) {
      subscribeIfHostAudio(publication, participant);
    }
  };

  const handleTrackPublished = (
    publication: RemoteTrackPublication,
    participant: RemoteParticipant
  ) => {
    subscribeIfHostAudio(publication, participant);
  };

  const handleTrackSubscribed = (
    track: RemoteTrack,
    publication: RemoteTrackPublication,
    participant: RemoteParticipant
  ) => {
    if (!isHostIdentity(participant.identity) || track.kind !== Track.Kind.Audio) {
      return;
    }

    // Always detach any previous host track/element first to guarantee zero overlap/leaks.
    detachHostAudioElement();

    hostAudioTrack = track;
    if (typeof document !== "undefined") {
      const el = document.createElement("audio");
      el.autoplay = true;
      el.setAttribute("playsinline", "true");
      el.style.display = "none";
      document.body.appendChild(el);
      track.attach(el);
      hostAudioEl = el;

      void Promise.resolve(el.play())
        .then(() => {
          callbacks.onAudioPlaybackBlocked?.(false);
        })
        .catch(() => {
          callbacks.onAudioPlaybackBlocked?.(true);
        });
    }

    setSpeaking(!publication.isMuted);
  };

  const handleTrackUnsubscribed = (
    track: RemoteTrack,
    _publication: RemoteTrackPublication,
    participant: RemoteParticipant
  ) => {
    if (!isHostIdentity(participant.identity) || track.kind !== Track.Kind.Audio) {
      return;
    }
    detachHostAudioElement();
  };

  const handleTrackMuted = (publication: TrackPublication, participant: Participant) => {
    if (!isHostIdentity(participant.identity) || publication.kind !== Track.Kind.Audio) {
      return;
    }
    setSpeaking(false);
  };

  const handleTrackUnmuted = (publication: TrackPublication, participant: Participant) => {
    if (!isHostIdentity(participant.identity) || publication.kind !== Track.Kind.Audio) {
      return;
    }
    setSpeaking(true);
  };

  const handleParticipantDisconnected = (participant: RemoteParticipant) => {
    if (!isHostIdentity(participant.identity)) {
      return;
    }
    detachHostAudioElement();
  };

  const handleAudioPlaybackStatusChanged = () => {
    if (!room.canPlaybackAudio && hostAudioTrack) {
      callbacks.onAudioPlaybackBlocked?.(true);
    } else if (room.canPlaybackAudio) {
      callbacks.onAudioPlaybackBlocked?.(false);
    }
  };

  room.on(RoomEvent.ParticipantConnected, handleParticipantConnected);
  room.on(RoomEvent.TrackPublished, handleTrackPublished);
  room.on(RoomEvent.TrackSubscribed, handleTrackSubscribed);
  room.on(RoomEvent.TrackUnsubscribed, handleTrackUnsubscribed);
  room.on(RoomEvent.TrackMuted, handleTrackMuted);
  room.on(RoomEvent.TrackUnmuted, handleTrackUnmuted);
  room.on(RoomEvent.ParticipantDisconnected, handleParticipantDisconnected);
  room.on(RoomEvent.AudioPlaybackStatusChanged, handleAudioPlaybackStatusChanged);

  return {
    subscribeExistingHostTracks,
    unlockHostAudio: async () => {
      await room.startAudio().catch(() => undefined);
      if (hostAudioEl) {
        try {
          await hostAudioEl.play();
          callbacks.onAudioPlaybackBlocked?.(false);
        } catch {
          callbacks.onAudioPlaybackBlocked?.(true);
        }
      } else {
        callbacks.onAudioPlaybackBlocked?.(false);
      }
    },
    cleanup: () => {
      room.off(RoomEvent.ParticipantConnected, handleParticipantConnected);
      room.off(RoomEvent.TrackPublished, handleTrackPublished);
      room.off(RoomEvent.TrackSubscribed, handleTrackSubscribed);
      room.off(RoomEvent.TrackUnsubscribed, handleTrackUnsubscribed);
      room.off(RoomEvent.TrackMuted, handleTrackMuted);
      room.off(RoomEvent.TrackUnmuted, handleTrackUnmuted);
      room.off(RoomEvent.ParticipantDisconnected, handleParticipantDisconnected);
      room.off(RoomEvent.AudioPlaybackStatusChanged, handleAudioPlaybackStatusChanged);
      detachHostAudioElement();
    },
  };
}

/**
 * Connects the host browser to LiveKit in receive-first mode with optional opt-in Talkback.
 * SECURITY / AUDIO SAFETY:
 * - NEVER calls `getUserMedia()` on connect (auditorium PA mode stays receive-only by default).
 * - Filters `TrackSubscribed` strictly to remote audio tracks and forwards `track.mediaStreamTrack`
 *   to `HostAudioEngine` WITHOUT calling `track.attach()` on any unmuted element, so Host
 *   Panic Mute and Master Gain control 100% of speaker output.
 * - Opt-in `enableTalkback()` lazily acquires the host mic with EC/NS/AGC, mutes BEFORE
 *   publishing, and serializes `setHostTransmitting()` via `createTransmitController`.
 */
export async function connectHostReceiveOnly(
  options: ConnectHostReceiveOnlyOptions
): Promise<HostRoomConnection> {
  const room = new Room({
    adaptiveStream: false,
    dynacast: false,
  });

  let activeRemoteTrack: RemoteTrack | null = null;
  let talkbackTrack: LocalAudioTrack | null = null;
  let talkbackController: TransmitController | null = null;
  let disposed = false;

  const stopTalkbackLocal = async (): Promise<void> => {
    const controller = talkbackController;
    const track = talkbackTrack;
    talkbackController = null;
    talkbackTrack = null;

    if (controller) {
      controller.markDisconnected();
    }
    if (track) {
      try {
        await track.mute();
      } catch {
        // Ignore mute errors during teardown.
      }
      try {
        await room.localParticipant.unpublishTrack(track, true);
      } catch {
        // Ignore unpublish errors if already disconnected.
      }
      try {
        track.stop();
      } catch {
        // Ignore stop errors.
      }
    }
  };

  const handleTrackSubscribed = (
    track: RemoteTrack,
    _publication: RemoteTrackPublication,
    participant: RemoteParticipant
  ) => {
    if (track.kind !== Track.Kind.Audio) {
      return;
    }
    if (participant.identity === room.localParticipant.identity) {
      return;
    }
    const mediaStreamTrack = track.mediaStreamTrack;
    if (!mediaStreamTrack) {
      return;
    }
    activeRemoteTrack = track;
    options.onAudioTrackSubscribed({
      mediaStreamTrack,
      participantIdentity: participant.identity,
      trackSid: track.sid ?? "",
    });
  };

  const handleTrackUnsubscribed = (
    track: RemoteTrack,
    _publication: RemoteTrackPublication,
    participant: RemoteParticipant
  ) => {
    if (track.kind !== Track.Kind.Audio) {
      return;
    }
    if (activeRemoteTrack === track || (track.sid && activeRemoteTrack?.sid === track.sid)) {
      activeRemoteTrack = null;
    }
    options.onAudioTrackUnsubscribed({
      participantIdentity: participant.identity,
      trackSid: track.sid ?? "",
    });
  };

  const handleConnectionStateChanged = (state: ConnectionState) => {
    options.onConnectionStateChanged?.(mapConnectionState(state));
  };

  const handleDisconnected = () => {
    activeRemoteTrack = null;
    void stopTalkbackLocal();
    options.onConnectionStateChanged?.("disconnected");
    options.onDisconnected?.();
  };

  room.on(RoomEvent.TrackSubscribed, handleTrackSubscribed);
  room.on(RoomEvent.TrackUnsubscribed, handleTrackUnsubscribed);
  room.on(RoomEvent.ConnectionStateChanged, handleConnectionStateChanged);
  room.on(RoomEvent.Disconnected, handleDisconnected);

  try {
    options.onConnectionStateChanged?.("connecting");
    await room.connect(options.livekitUrl, options.token, {
      autoSubscribe: true,
      ...(options.forceRelay ? { rtcConfig: { iceTransportPolicy: "relay" } } : {}),
    });
    options.onConnectionStateChanged?.("connected");
  } catch (err) {
    disposed = true;
    room.off(RoomEvent.TrackSubscribed, handleTrackSubscribed);
    room.off(RoomEvent.TrackUnsubscribed, handleTrackUnsubscribed);
    room.off(RoomEvent.ConnectionStateChanged, handleConnectionStateChanged);
    room.off(RoomEvent.Disconnected, handleDisconnected);
    await room.disconnect().catch(() => undefined);
    throw err;
  }

  return {
    getTelemetry: async () => {
      const track = activeRemoteTrack;
      if (!track) {
        return { ...EMPTY_HOST_TELEMETRY };
      }
      const report = await track.getRTCStatsReport().catch(() => undefined);
      return parseHostAudioTelemetry(report);
    },
    enableTalkback: async () => {
      if (disposed) {
        throw new Error("Host audio room is disconnected");
      }
      if (talkbackTrack && talkbackController) {
        return;
      }

      const constraints = buildSafeAudioConstraints();
      const localTrack: LocalAudioTrack = await createLocalAudioTrack(constraints);
      // Mute BEFORE publishing so arming Talkback produces zero open-mic blip.
      await localTrack.mute();

      if (disposed) {
        localTrack.stop();
        return;
      }

      try {
        await room.localParticipant.publishTrack(localTrack, {
          source: Track.Source.Microphone,
          audioPreset: { maxBitrate: CAPTURE_DEFAULTS.opusTargetBitrateBps },
          dtx: true,
          red: true,
          forceStereo: false,
          stopMicTrackOnMute: false,
        });
      } catch (err) {
        try {
          await localTrack.mute();
        } catch {
          // Ignore.
        }
        localTrack.stop();
        throw err;
      }

      if (disposed) {
        try {
          await room.localParticipant.unpublishTrack(localTrack, true);
        } catch {
          // Ignore.
        }
        localTrack.stop();
        return;
      }

      talkbackTrack = localTrack;
      talkbackController = createTransmitController(localTrack);
    },
    setHostTransmitting: async (active: boolean) => {
      if (!talkbackController) {
        return;
      }
      await talkbackController.setTransmitting(active);
    },
    disableTalkback: async () => {
      await stopTalkbackLocal();
    },
    disconnect: async () => {
      disposed = true;
      activeRemoteTrack = null;
      await stopTalkbackLocal();
      room.off(RoomEvent.TrackSubscribed, handleTrackSubscribed);
      room.off(RoomEvent.TrackUnsubscribed, handleTrackUnsubscribed);
      room.off(RoomEvent.ConnectionStateChanged, handleConnectionStateChanged);
      room.off(RoomEvent.Disconnected, handleDisconnected);
      await room.disconnect();
    },
  };
}

export interface ConnectSpeakerPublisherOptions {
  livekitUrl: string;
  token: string;
  /** Optional diagnostic flag (T3.2 Row 5): forces ICE relay-only (`TURN/TLS`) transport. */
  forceRelay?: boolean;
  onConnectionStateChanged?: (state: HostConnectionState) => void;
  onDisconnected?: () => void;
  /** Fired when the remote `host_*` Talkback audio track starts or stops transmitting. */
  onHostSpeakingChange?: (speaking: boolean) => void;
  /** Fired when browser autoplay blocks playback of remote host audio. */
  onAudioPlaybackBlocked?: (blocked: boolean) => void;
}

export interface SpeakerRoomConnection {
  setTransmitting: (active: boolean) => Promise<void>;
  getTrackSettings: () => TrackSettingsDiagnostics;
  getIceDiagnostics: () => Promise<IceDiagnostics>;
  unlockHostAudio?: () => Promise<void>;
  disconnect: () => Promise<void>;
}

/**
 * Connects an approved speaker to LiveKit in arm-then-talk mode (ADR-020 / TDD §2.5):
 * 1. Acquires local mic track using feature-detected constraints (configs/audio_dsp.yaml).
 * 2. Calls `track.mute()` BEFORE `publishTrack()` so arming produces zero open-mic blip.
 * 3. Publishes mono speech audio (32 kbps maxBitrate, DTX + RED enabled, stopMicTrackOnMute=false).
 * 4. Uses `autoSubscribe: false` and explicitly subscribes ONLY to `host_*` remote audio
 *    publications so the speaker can hear Host Talkback without ever subscribing to other attendees.
 * 5. Serializes `setTransmitting(active)` so a rapid press-and-release never leaves the mic hot.
 */
export async function connectSpeakerPublisher(
  options: ConnectSpeakerPublisherOptions
): Promise<SpeakerRoomConnection> {
  const constraints = buildSafeAudioConstraints();
  const localTrack: LocalAudioTrack = await createLocalAudioTrack(constraints);

  // Mute BEFORE publishing (ADR-020 / START_HERE.md §4).
  await localTrack.mute();

  const room = new Room({
    adaptiveStream: false,
    dynacast: false,
  });

  const controller = createTransmitController(localTrack);
  const hostAudioSub = attachHostAudioSubscription(room, {
    onHostSpeakingChange: options.onHostSpeakingChange,
    onAudioPlaybackBlocked: options.onAudioPlaybackBlocked,
  });

  const handleConnectionStateChanged = (state: ConnectionState) => {
    options.onConnectionStateChanged?.(mapConnectionState(state));
  };

  const handleDisconnected = () => {
    controller.markDisconnected();
    hostAudioSub.cleanup();
    void localTrack.mute().catch(() => undefined);
    options.onConnectionStateChanged?.("disconnected");
    options.onDisconnected?.();
  };

  room.on(RoomEvent.ConnectionStateChanged, handleConnectionStateChanged);
  room.on(RoomEvent.Disconnected, handleDisconnected);

  try {
    options.onConnectionStateChanged?.("connecting");
    await room.connect(options.livekitUrl, options.token, {
      autoSubscribe: false,
      ...(options.forceRelay ? { rtcConfig: { iceTransportPolicy: "relay" } } : {}),
    });
    hostAudioSub.subscribeExistingHostTracks();
    await room.localParticipant.publishTrack(localTrack, {
      source: Track.Source.Microphone,
      audioPreset: { maxBitrate: CAPTURE_DEFAULTS.opusTargetBitrateBps },
      dtx: true,
      red: true,
      forceStereo: false,
      stopMicTrackOnMute: false,
    });
    options.onConnectionStateChanged?.("connected");
  } catch (err) {
    controller.markDisconnected();
    hostAudioSub.cleanup();
    room.off(RoomEvent.ConnectionStateChanged, handleConnectionStateChanged);
    room.off(RoomEvent.Disconnected, handleDisconnected);
    try {
      await localTrack.mute();
    } catch {
      // Ignore mute errors during teardown.
    }
    localTrack.stop();
    await room.disconnect().catch(() => undefined);
    throw err;
  }

  return {
    setTransmitting: (active: boolean) => controller.setTransmitting(active),
    getTrackSettings: () => extractTrackSettings(localTrack.mediaStreamTrack),
    getIceDiagnostics: async () => {
      const report = await localTrack.getRTCStatsReport().catch(() => undefined);
      return parseIceDiagnostics(report);
    },
    unlockHostAudio: () => hostAudioSub.unlockHostAudio(),
    disconnect: async () => {
      controller.markDisconnected();
      hostAudioSub.cleanup();
      room.off(RoomEvent.ConnectionStateChanged, handleConnectionStateChanged);
      room.off(RoomEvent.Disconnected, handleDisconnected);
      await controller.setTransmitting(false).catch(() => undefined);
      try {
        await localTrack.mute();
      } catch {
        // Ignore.
      }
      localTrack.stop();
      await room.disconnect().catch(() => undefined);
    },
  };
}

export interface ConnectAttendeeListenerOptions {
  livekitUrl: string;
  token: string;
  forceRelay?: boolean;
  onConnectionStateChanged?: (state: HostConnectionState) => void;
  onDisconnected?: () => void;
  onHostSpeakingChange?: (speaking: boolean) => void;
  onAudioPlaybackBlocked?: (blocked: boolean) => void;
}

export interface AttendeeListenerConnection {
  unlockHostAudio: () => Promise<void>;
  disconnect: () => Promise<void>;
}

/**
 * Connects an opt-in remote/hybrid waiting attendee in strict receive-only mode.
 * - Never calls `getUserMedia()` or publishes any track.
 * - Connects with `autoSubscribe: false` and explicitly subscribes ONLY to `host_*`
 *   remote audio tracks so waiting attendees never download another attendee's audio.
 */
export async function connectAttendeeListener(
  options: ConnectAttendeeListenerOptions
): Promise<AttendeeListenerConnection> {
  const room = new Room({
    adaptiveStream: false,
    dynacast: false,
  });

  const hostAudioSub = attachHostAudioSubscription(room, {
    onHostSpeakingChange: options.onHostSpeakingChange,
    onAudioPlaybackBlocked: options.onAudioPlaybackBlocked,
  });

  const handleConnectionStateChanged = (state: ConnectionState) => {
    options.onConnectionStateChanged?.(mapConnectionState(state));
  };

  const handleDisconnected = () => {
    hostAudioSub.cleanup();
    options.onConnectionStateChanged?.("disconnected");
    options.onDisconnected?.();
  };

  room.on(RoomEvent.ConnectionStateChanged, handleConnectionStateChanged);
  room.on(RoomEvent.Disconnected, handleDisconnected);

  try {
    options.onConnectionStateChanged?.("connecting");
    await room.connect(options.livekitUrl, options.token, {
      autoSubscribe: false,
      ...(options.forceRelay ? { rtcConfig: { iceTransportPolicy: "relay" } } : {}),
    });
    hostAudioSub.subscribeExistingHostTracks();
    options.onConnectionStateChanged?.("connected");
  } catch (err) {
    hostAudioSub.cleanup();
    room.off(RoomEvent.ConnectionStateChanged, handleConnectionStateChanged);
    room.off(RoomEvent.Disconnected, handleDisconnected);
    await room.disconnect().catch(() => undefined);
    throw err;
  }

  return {
    unlockHostAudio: () => hostAudioSub.unlockHostAudio(),
    disconnect: async () => {
      hostAudioSub.cleanup();
      room.off(RoomEvent.ConnectionStateChanged, handleConnectionStateChanged);
      room.off(RoomEvent.Disconnected, handleDisconnected);
      await room.disconnect().catch(() => undefined);
    },
  };
}
