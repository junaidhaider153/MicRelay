// @vitest-environment jsdom
import { MEDIA_IDENTITY_PREFIXES } from "@micrelay/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type EventHandler = (...args: unknown[]) => void;

interface MockPublication {
  kind: string;
  isSubscribed: boolean;
  isMuted: boolean;
  setSubscribed: ReturnType<typeof vi.fn>;
}

interface MockRemoteParticipant {
  identity: string;
  trackPublications: Map<string, MockPublication>;
}

interface MockLocalAudioTrack {
  mediaStreamTrack: { getSettings: () => Record<string, unknown> };
  mute: ReturnType<typeof vi.fn>;
  unmute: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  getRTCStatsReport: ReturnType<typeof vi.fn>;
}

interface MockRoomInstance {
  readonly listeners: Map<string, Set<EventHandler>>;
  readonly remoteParticipants: Map<string, MockRemoteParticipant>;
  canPlaybackAudio: boolean;
  readonly connect: ReturnType<typeof vi.fn>;
  readonly disconnect: ReturnType<typeof vi.fn>;
  readonly startAudio: ReturnType<typeof vi.fn>;
  readonly localParticipant: {
    identity: string;
    publishTrack: ReturnType<typeof vi.fn<() => Promise<void>>>;
    unpublishTrack: ReturnType<typeof vi.fn<() => Promise<void>>>;
  };
  on(event: string, handler: EventHandler): MockRoomInstance;
  off(event: string, handler: EventHandler): MockRoomInstance;
  emit(event: string, ...args: unknown[]): void;
}

const state = vi.hoisted(() => ({
  rooms: [] as MockRoomInstance[],
  localTracks: [] as MockLocalAudioTrack[],
  events: [] as string[],
  seedParticipants: null as ((room: MockRoomInstance) => void) | null,
  nextCreateLocalTrackPromise: null as Promise<MockLocalAudioTrack> | null,
}));

vi.mock("livekit-client", () => {
  const RoomEvent = {
    ParticipantConnected: "participantConnected",
    ParticipantDisconnected: "participantDisconnected",
    TrackPublished: "trackPublished",
    TrackSubscribed: "trackSubscribed",
    TrackUnsubscribed: "trackUnsubscribed",
    TrackMuted: "trackMuted",
    TrackUnmuted: "trackUnmuted",
    ConnectionStateChanged: "connectionStateChanged",
    Disconnected: "disconnected",
    Reconnected: "reconnected",
    AudioPlaybackStatusChanged: "audioPlaybackStatusChanged",
  };
  const Track = {
    Kind: { Audio: "audio", Video: "video" },
    Source: { Microphone: "microphone" },
  };
  const ConnectionState = {
    Connected: "connected",
    Connecting: "connecting",
    Reconnecting: "reconnecting",
    SignalReconnecting: "signalReconnecting",
    Disconnected: "disconnected",
  };

  class MockRoom implements MockRoomInstance {
    readonly listeners = new Map<string, Set<EventHandler>>();
    readonly remoteParticipants = new Map<string, MockRemoteParticipant>();
    canPlaybackAudio = true;
    readonly connect = vi.fn(() => {
      state.seedParticipants?.(this);
      return Promise.resolve(undefined);
    });
    readonly disconnect = vi.fn().mockResolvedValue(undefined);
    readonly startAudio = vi.fn().mockResolvedValue(undefined);
    readonly localParticipant = {
      identity: "local_participant",
      publishTrack: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      unpublishTrack: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    };

    constructor() {
      state.rooms.push(this);
    }

    on(event: string, handler: EventHandler) {
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(handler);
      return this;
    }

    off(event: string, handler: EventHandler) {
      this.listeners.get(event)?.delete(handler);
      return this;
    }

    emit(event: string, ...args: unknown[]) {
      for (const handler of this.listeners.get(event) ?? []) {
        handler(...args);
      }
    }
  }

  const createLocalAudioTrack = vi.fn(() => {
    if (state.nextCreateLocalTrackPromise) {
      const pending = state.nextCreateLocalTrackPromise;
      state.nextCreateLocalTrackPromise = null;
      return pending;
    }
    const track: MockLocalAudioTrack = {
      mediaStreamTrack: { getSettings: () => ({ channelCount: 1, echoCancellation: true }) },
      mute: vi.fn(() => {
        state.events.push("localTrack:mute");
        return Promise.resolve(undefined);
      }),
      unmute: vi.fn(() => {
        state.events.push("localTrack:unmute");
        return Promise.resolve(undefined);
      }),
      stop: vi.fn(() => {
        state.events.push("localTrack:stop");
      }),
      getRTCStatsReport: vi.fn().mockResolvedValue(new Map()),
    };
    state.localTracks.push(track);
    return Promise.resolve(track);
  });

  return {
    Room: MockRoom,
    RoomEvent,
    Track,
    ConnectionState,
    createLocalAudioTrack,
  };
});

import {
  connectAttendeeListener,
  connectHostReceiveOnly,
  connectSpeakerPublisher,
} from "./livekitClient.js";

describe("livekitClient Host Talkback & Attendee Selective Host Subscription", () => {
  beforeEach(() => {
    state.rooms.length = 0;
    state.localTracks.length = 0;
    state.events.length = 0;
    state.seedParticipants = null;
    state.nextCreateLocalTrackPromise = null;
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("subscribes ONLY to existing host_* audio publications (autoSubscribe: false), attaches DOM <audio>, rescues paused audio on TrackUnmuted, and handles autoplay unlock", async () => {
    const hostPub: MockPublication = {
      kind: "audio",
      isSubscribed: false,
      isMuted: true,
      setSubscribed: vi.fn(),
    };
    const hostVideoPub: MockPublication = {
      kind: "video",
      isSubscribed: false,
      isMuted: false,
      setSubscribed: vi.fn(),
    };
    const otherAttendeePub: MockPublication = {
      kind: "audio",
      isSubscribed: false,
      isMuted: false,
      setSubscribed: vi.fn(),
    };

    const onHostSpeakingChange = vi.fn();
    const onAudioPlaybackBlocked = vi.fn();

    let blockNextPlay = true;
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementation(function (this: HTMLMediaElement) {
        if (blockNextPlay) {
          const err = new Error("Autoplay blocked");
          err.name = "NotAllowedError";
          return Promise.reject(err);
        }
        Object.defineProperty(this, "paused", { configurable: true, value: false });
        return Promise.resolve();
      });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);

    const connPromise = connectAttendeeListener({
      livekitUrl: "wss://mock.livekit.cloud",
      token: "lk-listener-jwt",
      onHostSpeakingChange,
      onAudioPlaybackBlocked,
    });

    const room = state.rooms[0]!;
    // Seed existing remote participants BEFORE room.connect resolves
    room.remoteParticipants.set("host_sid", {
      identity: `${MEDIA_IDENTITY_PREFIXES.HOST}111111111111`,
      trackPublications: new Map([
        ["pub_host_audio", hostPub],
        ["pub_host_video", hostVideoPub],
      ]),
    });
    room.remoteParticipants.set("other_sid", {
      identity: "p_other_attendee.abcdef12",
      trackPublications: new Map([["pub_other_audio", otherAttendeePub]]),
    });

    const conn = await connPromise;

    // Connects with autoSubscribe: false, calls room.startAudio(), and subscribes ONLY to host_* audio
    expect(room.connect).toHaveBeenCalledWith(
      "wss://mock.livekit.cloud",
      "lk-listener-jwt",
      expect.objectContaining({ autoSubscribe: false })
    );
    expect(room.startAudio).toHaveBeenCalledTimes(1);
    expect(hostPub.setSubscribed).toHaveBeenCalledWith(true);
    expect(hostVideoPub.setSubscribed).not.toHaveBeenCalled();
    expect(otherAttendeePub.setSubscribed).not.toHaveBeenCalled();

    // Simulate host TrackSubscribed arriving (initially muted) -> attaches DOM <audio> with non-display:none styling
    const mockRemoteTrack = {
      kind: "audio",
      attach: vi.fn((el: HTMLAudioElement) => el),
      detach: vi.fn(),
    };
    const hostParticipant = room.remoteParticipants.get("host_sid")!;
    room.emit("trackSubscribed", mockRemoteTrack, hostPub, hostParticipant);

    await vi.waitFor(() => {
      expect(onAudioPlaybackBlocked).toHaveBeenCalledWith(true);
    });

    const audioEl = document.body.querySelector("audio");
    expect(audioEl).not.toBeNull();
    expect(audioEl?.autoplay).toBe(true);
    expect(audioEl?.muted).toBe(false);
    expect(audioEl?.volume).toBe(1);
    expect(audioEl?.getAttribute("playsinline")).toBe("true");
    expect(audioEl?.style.display).not.toBe("none");

    // 1-tap unlock clears blocked state and plays audio
    blockNextPlay = false;
    await conn.unlockHostAudio();
    expect(room.startAudio).toHaveBeenCalledTimes(2);
    expect(onAudioPlaybackBlocked).toHaveBeenLastCalledWith(false);

    // If browser paused element while muted, TrackUnmuted rescues playback & notifies speaking=true
    Object.defineProperty(audioEl!, "paused", { configurable: true, value: true });
    const playsBeforeUnmute = playSpy.mock.calls.length;
    hostPub.isMuted = false;
    room.emit("trackUnmuted", hostPub, hostParticipant);
    expect(onHostSpeakingChange).toHaveBeenLastCalledWith(true);
    expect(playSpy.mock.calls.length).toBeGreaterThan(playsBeforeUnmute);

    // Disconnect detaches and removes the <audio> element cleanly
    await conn.disconnect();
    expect(mockRemoteTrack.detach).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector("audio")).toBeNull();
    expect(onHostSpeakingChange).toHaveBeenLastCalledWith(false);
  });

  it("subscribes to existing host_* audio in connectSpeakerPublisher (autoSubscribe: false) without subscribing to non-host tracks", async () => {
    const hostPub: MockPublication = {
      kind: "audio",
      isSubscribed: false,
      isMuted: false,
      setSubscribed: vi.fn(),
    };
    const otherPub: MockPublication = {
      kind: "audio",
      isSubscribed: false,
      isMuted: false,
      setSubscribed: vi.fn(),
    };

    state.seedParticipants = (room) => {
      room.remoteParticipants.set("host_sid", {
        identity: `${MEDIA_IDENTITY_PREFIXES.HOST}222222222222`,
        trackPublications: new Map([["pub_host_audio", hostPub]]),
      });
      room.remoteParticipants.set("other_sid", {
        identity: "p_someone_else",
        trackPublications: new Map([["pub_other_audio", otherPub]]),
      });
    };

    const conn = await connectSpeakerPublisher({
      livekitUrl: "wss://mock.livekit.cloud",
      token: "lk-speaker-jwt",
    });
    const room = state.rooms[0]!;
    expect(room.connect).toHaveBeenCalledWith(
      "wss://mock.livekit.cloud",
      "lk-speaker-jwt",
      expect.objectContaining({ autoSubscribe: false })
    );
    expect(room.startAudio).toHaveBeenCalledTimes(1);
    expect(hostPub.setSubscribed).toHaveBeenCalledWith(true);
    expect(otherPub.setSubscribed).not.toHaveBeenCalled();

    await conn.disconnect();
  });

  it("arms Host Talkback muted before publishTrack and unmutes/mutes cleanly on setHostTransmitting", async () => {
    const hostConn = await connectHostReceiveOnly({
      livekitUrl: "wss://mock.livekit.cloud",
      token: "lk-host-jwt",
      onAudioTrackSubscribed: vi.fn(),
      onAudioTrackUnsubscribed: vi.fn(),
    });

    const room = state.rooms[0]!;
    room.localParticipant.publishTrack.mockImplementation(() => {
      state.events.push("localParticipant:publishTrack");
      return Promise.resolve(undefined);
    });

    // Zero getUserMedia on connectHostReceiveOnly
    expect(state.localTracks).toHaveLength(0);

    // Enable Talkback -> mute BEFORE publishTrack
    await hostConn.enableTalkback?.();
    expect(state.localTracks).toHaveLength(1);
    expect(state.events.slice(0, 2)).toEqual([
      "localTrack:mute",
      "localParticipant:publishTrack",
    ]);

    // Hold -> unmute; release -> mute
    await hostConn.setHostTransmitting?.(true);
    expect(state.localTracks[0]!.unmute).toHaveBeenCalledTimes(1);
    await hostConn.setHostTransmitting?.(false);
    expect(state.localTracks[0]!.mute).toHaveBeenCalledTimes(2); // initial arm mute + release mute

    // Disconnect unpublishes & stops the local mic track
    await hostConn.disconnect();
    expect(room.localParticipant.unpublishTrack).toHaveBeenCalledTimes(1);
    expect(state.localTracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("serializes disableTalkback -> re-enableTalkback without hanging, enforces publish timeout with mic cleanup, and forwards onRemoteAudioUnmuted", async () => {
    const onRemoteAudioUnmuted = vi.fn();
    const hostConn = await connectHostReceiveOnly({
      livekitUrl: "wss://mock.livekit.cloud",
      token: "lk-host-jwt",
      talkbackTimeoutMs: 50,
      onAudioTrackSubscribed: vi.fn(),
      onAudioTrackUnsubscribed: vi.fn(),
      onRemoteAudioUnmuted,
    });

    const room = state.rooms[0]!;

    // 1. Enable Talkback #1
    await hostConn.enableTalkback?.();
    expect(state.localTracks).toHaveLength(1);

    // 2. Disable Talkback #1 with a delayed unpublishTrack -> concurrent re-enable MUST wait for unpublish first
    const deferred: { resolve: (() => void) | null } = { resolve: null };
    room.localParticipant.unpublishTrack.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          deferred.resolve = resolve;
        })
    );
    room.localParticipant.publishTrack.mockImplementationOnce(() => {
      state.events.push("re-enable:publishTrack");
      return Promise.resolve(undefined);
    });

    const disablePromise = hostConn.disableTalkback?.();
    const reEnablePromise = hostConn.enableTalkback?.();

    // Flush microtasks: publishTrack MUST NOT have run yet while unpublish is pending
    await Promise.resolve();
    expect(state.events).not.toContain("re-enable:publishTrack");

    deferred.resolve?.();
    await Promise.all([disablePromise, reEnablePromise]);

    expect(state.localTracks[0]!.stop).toHaveBeenCalledTimes(1);
    expect(state.localTracks).toHaveLength(2);
    expect(state.events).toContain("re-enable:publishTrack");

    // Re-armed Talkback #2 unmutes cleanly
    await hostConn.setHostTransmitting?.(true);
    expect(state.localTracks[1]!.unmute).toHaveBeenCalledTimes(1);
    await hostConn.setHostTransmitting?.(false);

    // 3. Disable and simulate a hanging publishTrack -> times out cleanly & releases mic track!
    await hostConn.disableTalkback?.();
    room.localParticipant.publishTrack.mockImplementationOnce(() => new Promise<void>(() => {}));
    await expect(hostConn.enableTalkback?.()).rejects.toThrow(/Timed out publishing Talkback/i);
    expect(state.localTracks[2]!.stop).toHaveBeenCalledTimes(1);

    // 4. Remote TrackSubscribed forwards attachToElement/detachFromElement & connectHostReceiveOnly calls room.startAudio()
    expect(room.startAudio).toHaveBeenCalledTimes(1);

    // 5. Capture timeout stops any late-resolved mic track so getUserMedia never leaks open mic hardware
    const lateCapture: { resolve: ((track: MockLocalAudioTrack) => void) | null } = {
      resolve: null,
    };
    state.nextCreateLocalTrackPromise = new Promise<MockLocalAudioTrack>((resolve) => {
      lateCapture.resolve = resolve;
    });
    await expect(hostConn.enableTalkback?.()).rejects.toThrow(
      /Timed out accessing Talkback microphone/i
    );
    const lateTrack: MockLocalAudioTrack = {
      mediaStreamTrack: { getSettings: () => ({}) },
      mute: vi.fn().mockResolvedValue(undefined),
      unmute: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn(),
      getRTCStatsReport: vi.fn().mockResolvedValue(new Map()),
    };
    lateCapture.resolve?.(lateTrack);
    await Promise.resolve();
    await Promise.resolve();
    expect(lateTrack.stop).toHaveBeenCalledTimes(1);

    // 6. Remote TrackUnmuted triggers onRemoteAudioUnmuted (for Turn #2 playback rescue)
    room.emit(
      "trackUnmuted",
      { kind: "audio", trackSid: "TR_ATT_2" },
      { identity: "p_attendee.turn2" }
    );
    expect(onRemoteAudioUnmuted).toHaveBeenCalledWith({
      participantIdentity: "p_attendee.turn2",
      trackSid: "TR_ATT_2",
    });

    await hostConn.disconnect();
  });

  it("exposes LiveKit track.attach/detach wrappers on connectHostReceiveOnly TrackSubscribed events", async () => {
    const subscribedEvents: Array<{
      attachToElement?: (el: HTMLAudioElement) => void;
      detachFromElement?: (el: HTMLAudioElement) => void;
    }> = [];
    const hostConn = await connectHostReceiveOnly({
      livekitUrl: "wss://mock.livekit.cloud",
      token: "lk-host-jwt",
      onAudioTrackSubscribed: (ev) => subscribedEvents.push(ev),
      onAudioTrackUnsubscribed: vi.fn(),
    });

    const room = state.rooms[0]!;
    const mockRemoteTrack = {
      kind: "audio",
      sid: "TR_REMOTE_1",
      mediaStreamTrack: { id: "mst-1" },
      attach: vi.fn(),
      detach: vi.fn(),
    };
    room.emit(
      "trackSubscribed",
      mockRemoteTrack,
      { kind: "audio", trackSid: "TR_REMOTE_1" },
      { identity: "p_speaker.12345678" }
    );

    expect(subscribedEvents).toHaveLength(1);
    const fakeEl = document.createElement("audio");
    subscribedEvents[0]?.attachToElement?.(fakeEl);
    subscribedEvents[0]?.detachFromElement?.(fakeEl);
    expect(mockRemoteTrack.attach).toHaveBeenCalledWith(fakeEl);
    expect(mockRemoteTrack.detach).toHaveBeenCalledWith(fakeEl);

    await hostConn.disconnect();
  });
});
