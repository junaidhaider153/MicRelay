import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HOST_TOKEN_TTL_SECONDS,
  LiveKitMediaService,
  MAX_SPEAKER_TOKEN_TTL_SECONDS,
  MediaServiceError,
  isLiveKitCloudUrl,
  listenerMediaIdentity,
  speakerIdentity,
  type IRoomServiceClientLike,
} from "./MediaService.js";

const TEST_API_KEY = "APIkey_test_123456";
const TEST_API_SECRET = "super_secret_livekit_signing_key_at_least_32_bytes_long";
const CLOUD_URL = "wss://micrelay-demo.livekit.cloud";
const SELF_HOSTED_URL = "wss://livekit.campus.edu";

interface DecodedLiveKitJwt {
  sub?: string;
  iss?: string;
  iat?: number;
  nbf?: number;
  exp?: number;
  video?: {
    room?: string;
    roomJoin?: boolean;
    canPublish?: boolean;
    canSubscribe?: boolean;
    canPublishData?: boolean;
    canPublishSources?: string[];
  };
}

function decodeJwtPayload(jwt: string): DecodedLiveKitJwt {
  const parts = jwt.split(".");
  expect(parts).toHaveLength(3);
  const payloadBase64 = parts[1];
  expect(payloadBase64).toBeDefined();
  const json = Buffer.from(payloadBase64 ?? "", "base64url").toString("utf8");
  return JSON.parse(json) as DecodedLiveKitJwt;
}

function createMockRoomService() {
  const createRoom = vi.fn<IRoomServiceClientLike["createRoom"]>().mockResolvedValue({});
  const deleteRoom = vi.fn<IRoomServiceClientLike["deleteRoom"]>().mockResolvedValue(undefined);
  const updateParticipant = vi
    .fn<IRoomServiceClientLike["updateParticipant"]>()
    .mockResolvedValue({});
  const removeParticipant = vi
    .fn<IRoomServiceClientLike["removeParticipant"]>()
    .mockResolvedValue(undefined);

  const client: IRoomServiceClientLike = {
    createRoom,
    deleteRoom,
    updateParticipant,
    removeParticipant,
  };

  return {
    client,
    createRoom,
    deleteRoom,
    updateParticipant,
    removeParticipant,
  };
}

describe("speakerIdentity & isLiveKitCloudUrl helpers", () => {
  it("derives distinct per-session speaker identities for the same attendee (ADR-023)", () => {
    const first = speakerIdentity("p_alice", "6b6e0d2e-9c12-4a28-9a51-20c11b021a77");
    const second = speakerIdentity("p_alice", "9f44ab10-3321-4e77-8a11-771122334455");

    expect(first).toBe("p_alice.6b6e0d2e");
    expect(second).toBe("p_alice.9f44ab10");
    expect(first).not.toBe(second);
  });

  it("rejects malformed identity or sessionId inputs", () => {
    expect(() => speakerIdentity("", "6b6e0d2e-9c12-4a28-9a51-20c11b021a77")).toThrow(
      MediaServiceError
    );
    expect(() => speakerIdentity("has space", "6b6e0d2e-9c12-4a28-9a51-20c11b021a77")).toThrow(
      MediaServiceError
    );
    expect(() => speakerIdentity("p_alice", "not-hex-id")).toThrow(MediaServiceError);
  });

  it("detects LiveKit Cloud strictly via parsed hostname suffix", () => {
    expect(isLiveKitCloudUrl("wss://my-project.livekit.cloud")).toBe(true);
    expect(isLiveKitCloudUrl("wss://MY-PROJECT.LIVEKIT.CLOUD/rtc")).toBe(true);
    expect(isLiveKitCloudUrl("wss://livekit.campus.edu")).toBe(false);
    expect(isLiveKitCloudUrl("wss://notlivekit.cloud")).toBe(false);
    expect(isLiveKitCloudUrl("wss://evil.example/foo.livekit.cloud")).toBe(false);
  });
});

describe("LiveKitMediaService", () => {
  it("validates configuration on construction", () => {
    const { client } = createMockRoomService();

    expect(
      () =>
        new LiveKitMediaService({
          livekitUrl: "https://not-a-ws-url.example",
          apiKey: TEST_API_KEY,
          apiSecret: TEST_API_SECRET,
          roomServiceClient: client,
        })
    ).toThrow(MediaServiceError);

    expect(
      () =>
        new LiveKitMediaService({
          livekitUrl: CLOUD_URL,
          apiKey: "",
          apiSecret: TEST_API_SECRET,
          roomServiceClient: client,
        })
    ).toThrow(MediaServiceError);

    expect(
      () =>
        new LiveKitMediaService({
          livekitUrl: CLOUD_URL,
          apiKey: TEST_API_KEY,
          apiSecret: "   ",
          roomServiceClient: client,
        })
    ).toThrow(MediaServiceError);
  });

  it("mints host tokens with subscribe + microphone-only talkback publish grants", async () => {
    const { client } = createMockRoomService();
    const fixedNowMs = 1_766_150_000_000;
    const service = new LiveKitMediaService({
      livekitUrl: CLOUD_URL,
      apiKey: TEST_API_KEY,
      apiSecret: TEST_API_SECRET,
      roomServiceClient: client,
      nowMs: () => fixedNowMs,
    });

    const grant = await service.createHostReceiveToken("room_demo_1", "host_room_1");

    expect(grant.livekitUrl).toBe(CLOUD_URL);
    expect(grant.expiresAt).toBe(
      new Date(fixedNowMs + DEFAULT_HOST_TOKEN_TTL_SECONDS * 1000).toISOString()
    );
    expect(JSON.stringify(grant)).not.toContain(TEST_API_SECRET);

    const payload = decodeJwtPayload(grant.token);
    expect(payload.sub).toBe("host_room_1");
    expect(payload.iss).toBe(TEST_API_KEY);
    expect(payload.video).toMatchObject({
      roomJoin: true,
      room: "room_demo_1",
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      canPublishSources: ["microphone"],
    });
    expect((payload.exp ?? 0) - (payload.nbf ?? payload.iat ?? 0)).toBe(
      DEFAULT_HOST_TOKEN_TTL_SECONDS
    );
  });

  it("mints strict receive-only listener tokens (canPublish: false, canSubscribe: true) for opt-in remote attendees", async () => {
    const { client } = createMockRoomService();
    const fixedNowMs = 1_766_150_000_000;
    const service = new LiveKitMediaService({
      livekitUrl: CLOUD_URL,
      apiKey: TEST_API_KEY,
      apiSecret: TEST_API_SECRET,
      roomServiceClient: client,
      nowMs: () => fixedNowMs,
    });

    const listenerId = listenerMediaIdentity("p_alice");
    expect(listenerId).toBe("listener_p_alice");
    expect(() => listenerMediaIdentity("   ")).toThrow(MediaServiceError);

    const grant = await service.createListenerReceiveToken("room_demo_1", listenerId);
    expect(grant.livekitUrl).toBe(CLOUD_URL);
    expect(JSON.stringify(grant)).not.toContain(TEST_API_SECRET);

    const payload = decodeJwtPayload(grant.token);
    expect(payload.sub).toBe("listener_p_alice");
    expect(payload.video).toMatchObject({
      roomJoin: true,
      room: "room_demo_1",
      canPublish: false,
      canSubscribe: true,
      canPublishData: false,
    });
    expect(payload.video?.canPublishSources).toBeUndefined();
  });

  it("mints least-privilege microphone-only speaker tokens (with host-audio subscribe) and TTL <= 180s", async () => {
    const { client } = createMockRoomService();
    const fixedNowMs = 1_766_150_000_000;
    const service = new LiveKitMediaService({
      livekitUrl: CLOUD_URL,
      apiKey: TEST_API_KEY,
      apiSecret: TEST_API_SECRET,
      roomServiceClient: client,
      nowMs: () => fixedNowMs,
    });

    const identity = speakerIdentity("p_bob", "6b6e0d2e-9c12-4a28-9a51-20c11b021a77");
    const grant = await service.createSpeakerPublishToken("room_demo_1", identity, 120);

    expect(grant.livekitUrl).toBe(CLOUD_URL);
    expect(grant.expiresAt).toBe(new Date(fixedNowMs + 120 * 1000).toISOString());

    const payload = decodeJwtPayload(grant.token);
    expect(payload.sub).toBe("p_bob.6b6e0d2e");
    expect(payload.video).toMatchObject({
      roomJoin: true,
      room: "room_demo_1",
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      canPublishSources: ["microphone"],
    });
    expect((payload.exp ?? 0) - (payload.nbf ?? payload.iat ?? 0)).toBe(120);
  });

  it("enforces speaker token TTL bounds (1..180 integer seconds)", async () => {
    const { client } = createMockRoomService();
    const service = new LiveKitMediaService({
      livekitUrl: CLOUD_URL,
      apiKey: TEST_API_KEY,
      apiSecret: TEST_API_SECRET,
      roomServiceClient: client,
    });

    await expect(
      service.createSpeakerPublishToken("room_demo_1", "p_bob.6b6e0d2e", MAX_SPEAKER_TOKEN_TTL_SECONDS + 1)
    ).rejects.toThrow(MediaServiceError);
    await expect(
      service.createSpeakerPublishToken("room_demo_1", "p_bob.6b6e0d2e", 0)
    ).rejects.toThrow(MediaServiceError);
    await expect(
      service.createSpeakerPublishToken("room_demo_1", "p_bob.6b6e0d2e", -5)
    ).rejects.toThrow(MediaServiceError);
    await expect(
      service.createSpeakerPublishToken("room_demo_1", "p_bob.6b6e0d2e", 60.5)
    ).rejects.toThrow(MediaServiceError);
  });

  it("handles ensureRoom and idempotent closeRoom", async () => {
    const mock = createMockRoomService();
    const service = new LiveKitMediaService({
      livekitUrl: CLOUD_URL,
      apiKey: TEST_API_KEY,
      apiSecret: TEST_API_SECRET,
      roomServiceClient: mock.client,
    });

    await service.ensureRoom("room_demo_1");
    expect(mock.createRoom).toHaveBeenCalledWith({ name: "room_demo_1" });

    mock.deleteRoom.mockRejectedValueOnce(
      Object.assign(new Error("room not found"), { status: 404, code: "not_found" })
    );
    await expect(service.closeRoom("room_demo_1")).resolves.toBeUndefined();
    expect(mock.deleteRoom).toHaveBeenCalledWith("room_demo_1");
  });

  it("revokes publish permissions before removing participant with bigint seconds revokeTokenTs on Cloud", async () => {
    const mock = createMockRoomService();
    const callOrder: string[] = [];
    mock.updateParticipant.mockImplementation(() => {
      callOrder.push("updateParticipant");
      return Promise.resolve({});
    });
    mock.removeParticipant.mockImplementation(() => {
      callOrder.push("removeParticipant");
      return Promise.resolve(undefined);
    });

    const fixedNowMs = 1_766_150_000_987; // sub-second ms must truncate to 1766150000n seconds
    const service = new LiveKitMediaService({
      livekitUrl: CLOUD_URL,
      apiKey: TEST_API_KEY,
      apiSecret: TEST_API_SECRET,
      roomServiceClient: mock.client,
      nowMs: () => fixedNowMs,
    });

    await service.revokeSpeakerPublish("room_demo_1", "p_bob.6b6e0d2e");

    expect(callOrder).toEqual(["updateParticipant", "removeParticipant"]);
    expect(mock.updateParticipant).toHaveBeenCalledWith("room_demo_1", "p_bob.6b6e0d2e", {
      permission: {
        canPublish: false,
        canSubscribe: false,
        canPublishData: false,
      },
    });
    expect(mock.removeParticipant).toHaveBeenCalledWith("room_demo_1", "p_bob.6b6e0d2e", {
      revokeTokenTs: 1_766_150_000n,
    });
  });

  it("still executes Step 2 removeParticipant with revokeTokenTs when Step 1 updateParticipant returns 404", async () => {
    const mock = createMockRoomService();
    mock.updateParticipant.mockRejectedValueOnce(
      Object.assign(new Error("participant does not exist"), {
        status: 404,
        code: "not_found",
      })
    );

    const fixedNowMs = 1_766_150_123_456;
    const service = new LiveKitMediaService({
      livekitUrl: CLOUD_URL,
      apiKey: TEST_API_KEY,
      apiSecret: TEST_API_SECRET,
      roomServiceClient: mock.client,
      nowMs: () => fixedNowMs,
    });

    await expect(
      service.revokeSpeakerPublish("room_demo_1", "p_never_connected.abcdef12")
    ).resolves.toBeUndefined();

    expect(mock.updateParticipant).toHaveBeenCalledTimes(1);
    expect(mock.removeParticipant).toHaveBeenCalledTimes(1);
    expect(mock.removeParticipant).toHaveBeenCalledWith(
      "room_demo_1",
      "p_never_connected.abcdef12",
      { revokeTokenTs: 1_766_150_123n }
    );
  });

  it("omits revokeTokenTs on self-hosted LiveKit and treats 404 removeParticipant as idempotent", async () => {
    const mock = createMockRoomService();
    mock.removeParticipant.mockRejectedValueOnce(
      Object.assign(new Error("participant not found"), { status: 404, code: "not_found" })
    );

    const service = new LiveKitMediaService({
      livekitUrl: SELF_HOSTED_URL,
      apiKey: TEST_API_KEY,
      apiSecret: TEST_API_SECRET,
      roomServiceClient: mock.client,
    });

    await expect(
      service.removeParticipant("room_demo_1", "p_bob.6b6e0d2e", { revokeToken: true })
    ).resolves.toBeUndefined();

    expect(mock.removeParticipant).toHaveBeenCalledWith("room_demo_1", "p_bob.6b6e0d2e");
  });

  it("propagates non-404 SFU errors fail-closed without attaching cause or leaking secrets", async () => {
    const mock = createMockRoomService();
    const rawSdkError = Object.assign(
      new Error(
        `Upstream 503 for key=${TEST_API_KEY} secret=${TEST_API_SECRET} Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig123`
      ),
      { status: 503, code: "unavailable" }
    );
    mock.updateParticipant.mockRejectedValueOnce(rawSdkError);

    const service = new LiveKitMediaService({
      livekitUrl: CLOUD_URL,
      apiKey: TEST_API_KEY,
      apiSecret: TEST_API_SECRET,
      roomServiceClient: mock.client,
    });

    let caught: unknown;
    try {
      await service.revokeSpeakerPublish("room_demo_1", "p_bob.6b6e0d2e");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MediaServiceError);
    const mediaErr = caught as MediaServiceError;
    expect(mediaErr.code).toBe("SFU_ERROR");
    expect(mediaErr.operation).toBe("revokeSpeakerPublish");
    expect(mediaErr.status).toBe(503);
    expect(mediaErr.upstreamCode).toBe("unavailable");
    expect(mediaErr.cause).toBeUndefined();

    expect(mediaErr.message).not.toContain(TEST_API_SECRET);
    expect(mediaErr.message).not.toContain(TEST_API_KEY);
    expect(mediaErr.message).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(mediaErr.message).toContain("[REDACTED]");

    // Both concurrent calls are dispatched to halve WAN latency, and any non-404 SFU failure rejects fail-closed.
    expect(mock.removeParticipant).toHaveBeenCalledTimes(1);
  });

  it("enforces exact LiveKit JWT grants and TTL bounds for host, speaker, and listener token roles (MR-04)", async () => {
    const { client } = createMockRoomService();
    const fixedNowMs = 1_766_150_000_000;
    const service = new LiveKitMediaService({
      livekitUrl: CLOUD_URL,
      apiKey: TEST_API_KEY,
      apiSecret: TEST_API_SECRET,
      roomServiceClient: client,
      nowMs: () => fixedNowMs,
    });

    const hostGrant = await service.createHostReceiveToken("room_grants_1", "host_room_1");
    const speakerGrant = await service.createSpeakerPublishToken(
      "room_grants_1",
      speakerIdentity("p_alice", "6b6e0d2e-9c12-4a28-9a51-20c11b021a77"),
      180
    );
    const listenerGrant = await service.createListenerReceiveToken(
      "room_grants_1",
      listenerMediaIdentity("p_bob")
    );

    const hostJwt = decodeJwtPayload(hostGrant.token);
    expect(hostJwt.sub).toBe("host_room_1");
    expect(hostJwt.video).toEqual({
      roomJoin: true,
      room: "room_grants_1",
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      canPublishSources: ["microphone"],
    });
    expect((hostJwt.exp ?? 0) - (hostJwt.nbf ?? hostJwt.iat ?? 0)).toBe(
      DEFAULT_HOST_TOKEN_TTL_SECONDS
    );

    const speakerJwt = decodeJwtPayload(speakerGrant.token);
    expect(speakerJwt.sub).toBe("p_alice.6b6e0d2e");
    expect(speakerJwt.video).toEqual({
      roomJoin: true,
      room: "room_grants_1",
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      canPublishSources: ["microphone"],
    });
    expect((speakerJwt.exp ?? 0) - (speakerJwt.nbf ?? speakerJwt.iat ?? 0)).toBeLessThanOrEqual(
      MAX_SPEAKER_TOKEN_TTL_SECONDS
    );

    const listenerJwt = decodeJwtPayload(listenerGrant.token);
    expect(listenerJwt.sub).toBe("listener_p_bob");
    expect(listenerJwt.video).toEqual({
      roomJoin: true,
      room: "room_grants_1",
      canPublish: false,
      canSubscribe: true,
      canPublishData: false,
    });
    expect(listenerJwt.video?.canPublishSources).toBeUndefined();
    expect((listenerJwt.exp ?? 0) - (listenerJwt.nbf ?? listenerJwt.iat ?? 0)).toBe(
      DEFAULT_HOST_TOKEN_TTL_SECONDS
    );
  });

  it("lists only connected listener_ identities via listListenerIdentities, returns [] on 404, and sanitizes errors (MS-05)", async () => {
    const mock = createMockRoomService();
    const listParticipants = vi.fn().mockResolvedValueOnce([
      { identity: "host_room123456" },
      { identity: "p_speaker.12345678" },
      { identity: "listener_p_alice" },
      { identity: "listener_p_bob" },
    ]);
    const service = new LiveKitMediaService({
      livekitUrl: CLOUD_URL,
      apiKey: TEST_API_KEY,
      apiSecret: TEST_API_SECRET,
      roomServiceClient: {
        ...mock.client,
        listParticipants,
      },
    });

    const identities = await service.listListenerIdentities("room_demo_1");
    expect(listParticipants).toHaveBeenCalledWith("room_demo_1");
    expect(identities).toEqual(["listener_p_alice", "listener_p_bob"]);

    // 404 / room not found returns empty list
    listParticipants.mockRejectedValueOnce(
      Object.assign(new Error("room does not exist"), { status: 404, code: "not_found" })
    );
    await expect(service.listListenerIdentities("room_demo_1")).resolves.toEqual([]);

    // Non-404 errors fail closed and redact secrets
    listParticipants.mockRejectedValueOnce(
      Object.assign(new Error(`upstream failure with ${TEST_API_SECRET}`), { status: 503 })
    );
    await expect(service.listListenerIdentities("room_demo_1")).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(MediaServiceError);
      const mediaErr = err as MediaServiceError;
      expect(mediaErr.code).toBe("SFU_ERROR");
      expect(mediaErr.message).not.toContain(TEST_API_SECRET);
      expect(mediaErr.message).toContain("[REDACTED]");
      return true;
    });
  });
});
