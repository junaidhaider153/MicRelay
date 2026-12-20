import {
  ConnectionState,
  Room,
  RoomEvent,
  Track,
  createLocalAudioTrack,
  type LocalAudioTrack,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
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

/**
 * Connects the host browser to LiveKit in strict receive-only mode.
 * SECURITY / AUDIO SAFETY:
 * - Never calls getUserMedia() or publishes local tracks.
 * - Filters TrackSubscribed strictly to audio tracks and forwards `track.mediaStreamTrack`
 *   to HostAudioEngine WITHOUT calling `track.attach()` on any unmuted element, so Host
 *   Panic Mute and Master Gain control 100% of audio output.
 */
export async function connectHostReceiveOnly(
  options: ConnectHostReceiveOnlyOptions
): Promise<HostRoomConnection> {
  const room = new Room({
    adaptiveStream: false,
    dynacast: false,
  });

  let activeRemoteTrack: RemoteTrack | null = null;

  const handleTrackSubscribed = (
    track: RemoteTrack,
    _publication: RemoteTrackPublication,
    participant: RemoteParticipant
  ) => {
    if (track.kind !== Track.Kind.Audio) {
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
    disconnect: async () => {
      activeRemoteTrack = null;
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
}

export interface SpeakerRoomConnection {
  setTransmitting: (active: boolean) => Promise<void>;
  getTrackSettings: () => TrackSettingsDiagnostics;
  getIceDiagnostics: () => Promise<IceDiagnostics>;
  disconnect: () => Promise<void>;
}

/**
 * Connects an approved speaker to LiveKit in arm-then-talk mode (ADR-020 / TDD §2.5):
 * 1. Acquires local mic track using feature-detected constraints (configs/audio_dsp.yaml).
 * 2. Calls `track.mute()` BEFORE `publishTrack()` so arming produces zero open-mic blip.
 * 3. Publishes mono speech audio (32 kbps maxBitrate, DTX + RED enabled, stopMicTrackOnMute=false).
 * 4. Serializes `setTransmitting(active)` so a rapid press-and-release never leaves the mic hot.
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

  const handleConnectionStateChanged = (state: ConnectionState) => {
    options.onConnectionStateChanged?.(mapConnectionState(state));
  };

  const handleDisconnected = () => {
    controller.markDisconnected();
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
    disconnect: async () => {
      controller.markDisconnected();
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
