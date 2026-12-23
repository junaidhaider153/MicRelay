import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import dotenv from "dotenv";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClientToServerEvents,
  ControlErrorPayloadSchema,
  CreateRoomResponseSchema,
  JoinRoomResponseSchema,
  ParticipantLeftPayloadSchema,
  QueuePositionPayloadSchema,
  QueueUpdatedPayloadSchema,
  RoomEndedPayloadSchema,
  RoomLockedPayloadSchema,
  RoomSnapshotEventSchema,
  ServerToClientEvents,
  SpeakerApprovedPrivatePayloadSchema,
  SpeakerApprovedPublicPayloadSchema,
  SpotlightUpdatedPayloadSchema,
  type ClientToServerEventMap,
  type ServerToClientEventMap,
} from "@micrelay/contracts";
import { createRealtimeServer, type RealtimeServerHandle } from "../../apps/api/src/app.js";
import { parseEnv } from "../../apps/api/src/config/env.js";
import { loadRoomPolicy, type RoomPolicy } from "../../apps/api/src/config/policy.js";
import { createDatabase, type DatabaseHandle } from "../../apps/api/src/db/prisma.js";
import { createLogger } from "../../apps/api/src/lib/logger.js";
import { AuthService } from "../../apps/api/src/services/authService.js";
import type { IMediaService } from "../../apps/api/src/services/media/MediaService.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const TEST_JWT_SECRET = "socket-integration-jwt-secret-at-least-32-chars";
const TEST_HMAC_SECRET = "socket-integration-hmac-secret-at-least-32-chars";

type TypedClientSocket = ClientSocket<ServerToClientEventMap, ClientToServerEventMap>;

let db: DatabaseHandle;
let basePolicy: RoomPolicy;
const activeClients: TypedClientSocket[] = [];
const activeServers: RealtimeServerHandle[] = [];

function createMockMediaService(): IMediaService {
  return {
    ensureRoom: vi.fn<IMediaService["ensureRoom"]>().mockResolvedValue(undefined),
    createHostReceiveToken: vi
      .fn<IMediaService["createHostReceiveToken"]>()
      .mockResolvedValue({
        livekitUrl: "wss://demo.livekit.cloud",
        token: "mock-host-lk-jwt",
        expiresAt: "2026-12-20T00:00:00.000Z",
      }),
    createSpeakerPublishToken: vi
      .fn<IMediaService["createSpeakerPublishToken"]>()
      .mockResolvedValue({
        livekitUrl: "wss://demo.livekit.cloud",
        token: "mock-speaker-lk-jwt",
        expiresAt: "2026-12-19T23:30:00.000Z",
      }),
    revokeSpeakerPublish: vi
      .fn<IMediaService["revokeSpeakerPublish"]>()
      .mockResolvedValue(undefined),
    removeParticipant: vi.fn<IMediaService["removeParticipant"]>().mockResolvedValue(undefined),
    closeRoom: vi.fn<IMediaService["closeRoom"]>().mockResolvedValue(undefined),
  };
}

async function startTestServer(opts?: {
  disconnectGraceMsOverride?: number;
  policyOverride?: RoomPolicy;
}) {
  const policy = opts?.policyOverride ?? basePolicy;
  const authService = new AuthService({
    sessionJwtSecret: TEST_JWT_SECRET,
    inviteHmacSecret: TEST_HMAC_SECRET,
    hostSessionTtlHours: policy.auth.host_session_ttl_hours,
    projectorSessionTtlHours: policy.auth.projector_session_ttl_hours,
    participantSessionTtlHours: policy.auth.participant_session_ttl_hours,
  });

  const server = createRealtimeServer({
    env: parseEnv({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      PUBLIC_APP_URL: "https://micrelay.example",
      DATABASE_URL: TEST_DB_URL,
    }),
    logger: createLogger("silent"),
    prisma: db.prisma,
    authService,
    mediaService: createMockMediaService(),
    policy,
    disconnectGraceMsOverride: opts?.disconnectGraceMsOverride,
  });

  await new Promise<void>((resolve) => {
    server.httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  activeServers.push(server);

  const address = server.httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { server, baseUrl };
}

function connectSocket(
  baseUrl: string,
  auth: { token: string; roomId: string }
): TypedClientSocket {
  const client: TypedClientSocket = createClient(baseUrl, {
    transports: ["websocket"],
    reconnection: false,
    auth,
  });
  activeClients.push(client);
  return client;
}

function waitForEvent<T>(socket: TypedClientSocket, event: string, timeoutMs = 4000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);

    (socket as unknown as { once: (ev: string, fn: (arg: T) => void) => void }).once(
      event,
      (payload: T) => {
        clearTimeout(timer);
        resolve(payload);
      }
    );
  });
}

function waitForConnectError(socket: TypedClientSocket, timeoutMs = 4000): Promise<Error> {
  return new Promise<Error>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for connect_error"));
    }, timeoutMs);

    socket.once("connect_error", (err) => {
      clearTimeout(timer);
      resolve(err);
    });
  });
}

beforeAll(() => {
  if (!TEST_DB_URL) {
    throw new Error("TEST_DATABASE_URL must be configured for integration tests");
  }
  db = createDatabase(TEST_DB_URL);
  basePolicy = loadRoomPolicy();
});

beforeEach(async () => {
  await db.pool.query(
    "TRUNCATE TABLE audit_logs, speaking_sessions, speaker_requests, participants, rooms RESTART IDENTITY CASCADE"
  );
});

afterEach(async () => {
  while (activeClients.length > 0) {
    const c = activeClients.pop();
    c?.disconnect();
  }
  while (activeServers.length > 0) {
    const s = activeServers.pop();
    if (s) {
      await s.close();
    }
  }
});

afterAll(async () => {
  if (db) {
    await db.disconnect();
  }
});

describe("SocketGateway (T1.3)", () => {
  it("authenticates host/projector/participant handshakes and rejects invalid, cross-room, or removed tokens", async () => {
    const { server, baseUrl } = await startTestServer();

    const room1 = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Socket Hall 1" })).body
    );
    const room2 = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Socket Hall 2" })).body
    );
    const joined = JoinRoomResponseSchema.parse(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room1.roomId}/join`)
          .send({ publicCode: room1.publicCode, displayName: "Alice" })
      ).body
    );

    // Invalid token -> rejected
    const badClient = connectSocket(baseUrl, { token: "invalid-jwt", roomId: room1.roomId });
    const badErr = await waitForConnectError(badClient);
    expect(badErr.message).toBe("UNAUTHORIZED");

    // Cross-room token -> rejected
    const crossClient = connectSocket(baseUrl, {
      token: joined.participantToken,
      roomId: room2.roomId,
    });
    const crossErr = await waitForConnectError(crossClient);
    expect(crossErr.message).toBe("FORBIDDEN");

    // Valid host, projector, and participant all connect and receive initial room:snapshot
    const hostSocket = connectSocket(baseUrl, { token: room1.hostToken, roomId: room1.roomId });
    const hostSnapPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT);

    const projSocket = connectSocket(baseUrl, {
      token: room1.projectorToken,
      roomId: room1.roomId,
    });
    const projSnapPromise = waitForEvent<unknown>(projSocket, ServerToClientEvents.ROOM_SNAPSHOT);

    const partSocket = connectSocket(baseUrl, {
      token: joined.participantToken,
      roomId: room1.roomId,
    });
    const partSnapPromise = waitForEvent<unknown>(partSocket, ServerToClientEvents.ROOM_SNAPSHOT);

    const [hostSnap, projSnap, partSnap] = await Promise.all([
      hostSnapPromise,
      projSnapPromise,
      partSnapPromise,
    ]);
    expect(RoomSnapshotEventSchema.parse(hostSnap).snapshot.roomId).toBe(room1.roomId);
    expect(RoomSnapshotEventSchema.parse(projSnap).snapshot.roomId).toBe(room1.roomId);
    expect(RoomSnapshotEventSchema.parse(partSnap).snapshot.roomId).toBe(room1.roomId);

    // On-demand resync via room:snapshot:request
    const resyncPromise = waitForEvent<unknown>(partSocket, ServerToClientEvents.ROOM_SNAPSHOT);
    partSocket.emit(ClientToServerEvents.ROOM_SNAPSHOT_REQUEST, { roomId: room1.roomId });
    expect(RoomSnapshotEventSchema.parse(await resyncPromise).roomId).toBe(room1.roomId);

    // Cross-room snapshot request emits control:error FORBIDDEN
    const errPromise = waitForEvent<unknown>(partSocket, ServerToClientEvents.ERROR);
    partSocket.emit(ClientToServerEvents.ROOM_SNAPSHOT_REQUEST, { roomId: room2.roomId });
    expect(ControlErrorPayloadSchema.parse(await errPromise).code).toBe("FORBIDDEN");

    // Removed participant rejected at handshake
    await db.prisma.participant.update({
      where: { id: joined.participantId },
      data: { connectionState: "REMOVED" },
    });
    const removedClient = connectSocket(baseUrl, {
      token: joined.participantToken,
      roomId: room1.roomId,
    });
    expect((await waitForConnectError(removedClient)).message).toBe("PARTICIPANT_REMOVED");
  });

  it("isolates private speaker:grant tokens strictly to participant:<id> and relays host:level only to projector", async () => {
    const { server, baseUrl } = await startTestServer();

    const room = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Isolation Hall" })).body
    );
    const alice = JoinRoomResponseSchema.parse(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/join`)
          .send({ publicCode: room.publicCode, displayName: "Alice" })
      ).body
    );
    const bob = JoinRoomResponseSchema.parse(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/join`)
          .send({ publicCode: room.publicCode, displayName: "Bob" })
      ).body
    );

    const hostSocket = connectSocket(baseUrl, { token: room.hostToken, roomId: room.roomId });
    const projSocket = connectSocket(baseUrl, { token: room.projectorToken, roomId: room.roomId });
    const aliceSocket = connectSocket(baseUrl, {
      token: alice.participantToken,
      roomId: room.roomId,
    });
    const bobSocket = connectSocket(baseUrl, { token: bob.participantToken, roomId: room.roomId });

    await Promise.all([
      waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(projSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(aliceSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(bobSocket, ServerToClientEvents.ROOM_SNAPSHOT),
    ]);

    const leakedGrants: unknown[] = [];
    hostSocket.on(ServerToClientEvents.SPEAKER_GRANT, (p) => leakedGrants.push(p));
    projSocket.on(ServerToClientEvents.SPEAKER_GRANT, (p) => leakedGrants.push(p));
    bobSocket.on(ServerToClientEvents.SPEAKER_GRANT, (p) => leakedGrants.push(p));

    const aliceGrantPromise = waitForEvent<unknown>(aliceSocket, ServerToClientEvents.SPEAKER_GRANT);
    const bobApprovedPromise = waitForEvent<unknown>(
      bobSocket,
      ServerToClientEvents.SPEAKER_APPROVED
    );
    const projApprovedPromise = waitForEvent<unknown>(
      projSocket,
      ServerToClientEvents.SPEAKER_APPROVED
    );

    server.socketGateway?.emitSpeakerApproved({
      roomId: room.roomId,
      roomStateVersion: 2,
      sessionId: crypto.randomUUID(),
      participantId: alice.participantId,
      displayName: "Alice",
      seatLabel: null,
      maxSlotSeconds: 60,
      armDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
      livekitToken: "secret-short-lived-speaker-token",
      livekitUrl: "wss://demo.livekit.cloud",
      tokenExpiresAt: new Date(Date.now() + 180_000).toISOString(),
    });

    const [aliceGrant, bobApproved, projApproved] = await Promise.all([
      aliceGrantPromise,
      bobApprovedPromise,
      projApprovedPromise,
    ]);

    expect(SpeakerApprovedPrivatePayloadSchema.parse(aliceGrant).livekitToken).toBe(
      "secret-short-lived-speaker-token"
    );
    expect(SpeakerApprovedPublicPayloadSchema.parse(bobApproved).participantId).toBe(
      alice.participantId
    );
    expect(JSON.stringify(bobApproved)).not.toContain("secret-short-lived-speaker-token");
    expect(JSON.stringify(projApproved)).not.toContain("secret-short-lived-speaker-token");
    expect(leakedGrants).toHaveLength(0);

    // host:level relays ONLY to projector sockets; non-host emitter rejected with FORBIDDEN
    const bobLevels: unknown[] = [];
    bobSocket.on(ServerToClientEvents.AUDIO_LEVEL, (p) => bobLevels.push(p));

    const projLevelPromise = waitForEvent<{ level: number }>(
      projSocket,
      ServerToClientEvents.AUDIO_LEVEL
    );
    hostSocket.emit(ClientToServerEvents.HOST_LEVEL, { level: 0.65 });
    expect((await projLevelPromise).level).toBe(0.65);
    expect(bobLevels).toHaveLength(0);

    const bobLevelErr = waitForEvent<unknown>(bobSocket, ServerToClientEvents.ERROR);
    bobSocket.emit(ClientToServerEvents.HOST_LEVEL, { level: 0.5 });
    expect(ControlErrorPayloadSchema.parse(await bobLevelErr).code).toBe("FORBIDDEN");
  });

  it("handles disconnect_grace_seconds cancellation on rapid reconnect and DB DISCONNECTED + participant:left on expiry", async () => {
    const { server, baseUrl } = await startTestServer({ disconnectGraceMsOverride: 150 });

    const room = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Presence Hall" })).body
    );
    const alice = JoinRoomResponseSchema.parse(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/join`)
          .send({ publicCode: room.publicCode, displayName: "Alice" })
      ).body
    );

    const hostSocket = connectSocket(baseUrl, { token: room.hostToken, roomId: room.roomId });
    await waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT);

    const leftEvents: unknown[] = [];
    hostSocket.on(ServerToClientEvents.PARTICIPANT_LEFT, (p) => leftEvents.push(p));

    // 1. Connect then disconnect and reconnect WITHIN 150ms grace -> no participant:left
    const alice1 = connectSocket(baseUrl, {
      token: alice.participantToken,
      roomId: room.roomId,
    });
    await waitForEvent(alice1, ServerToClientEvents.ROOM_SNAPSHOT);
    alice1.disconnect();

    await new Promise((r) => setTimeout(r, 40));
    const alice2 = connectSocket(baseUrl, {
      token: alice.participantToken,
      roomId: room.roomId,
    });
    await waitForEvent(alice2, ServerToClientEvents.ROOM_SNAPSHOT);

    await new Promise((r) => setTimeout(r, 200));
    expect(leftEvents).toHaveLength(0);
    const stillConnected = await db.prisma.participant.findUnique({
      where: { id: alice.participantId },
    });
    expect(stillConnected?.connectionState).toBe("CONNECTED");

    // 2. Disconnect and stay gone past 150ms grace -> DB DISCONNECTED + participant:left
    const leftPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.PARTICIPANT_LEFT);
    alice2.disconnect();

    const leftPayload = ParticipantLeftPayloadSchema.parse(await leftPromise);
    expect(leftPayload.participantId).toBe(alice.participantId);
    expect(leftPayload.participantCount).toBe(0);

    const afterExpiry = await db.prisma.participant.findUnique({
      where: { id: alice.participantId },
    });
    expect(afterExpiry?.connectionState).toBe("DISCONNECTED");
  });

  it("enforces per-socket token bucket limits and broadcasts REST lock/spotlight/end with room cleanup", async () => {
    const tightPolicy: RoomPolicy = {
      ...basePolicy,
      rate_limits: {
        ...basePolicy.rate_limits,
        socket_queue_events_per_10s: 2,
      },
    };
    const { server, baseUrl } = await startTestServer({
      policyOverride: tightPolicy,
      disconnectGraceMsOverride: 200,
    });

    const room = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Broadcast Hall" })).body
    );
    const alice = JoinRoomResponseSchema.parse(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/join`)
          .send({ publicCode: room.publicCode, displayName: "Alice" })
      ).body
    );

    const textReq = await db.prisma.speakerRequest.create({
      data: {
        roomId: room.roomId,
        participantId: alice.participantId,
        requestType: "TEXT",
        textBody: "Live socket spotlight check",
        status: "QUEUED",
        sequenceNo: 1,
        idempotencyKey: crypto.randomUUID(),
      },
    });

    const hostSocket = connectSocket(baseUrl, { token: room.hostToken, roomId: room.roomId });
    const aliceSocket = connectSocket(baseUrl, {
      token: alice.participantToken,
      roomId: room.roomId,
    });
    await Promise.all([
      waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(aliceSocket, ServerToClientEvents.ROOM_SNAPSHOT),
    ]);

    // 1. Token bucket: 2 snapshot requests allowed, 3rd emits control:error RATE_LIMITED
    const s1 = waitForEvent(aliceSocket, ServerToClientEvents.ROOM_SNAPSHOT);
    aliceSocket.emit(ClientToServerEvents.ROOM_SNAPSHOT_REQUEST, { roomId: room.roomId });
    await s1;

    const s2 = waitForEvent(aliceSocket, ServerToClientEvents.ROOM_SNAPSHOT);
    aliceSocket.emit(ClientToServerEvents.ROOM_SNAPSHOT_REQUEST, { roomId: room.roomId });
    await s2;

    const rateErrPromise = waitForEvent<unknown>(aliceSocket, ServerToClientEvents.ERROR);
    aliceSocket.emit(ClientToServerEvents.ROOM_SNAPSHOT_REQUEST, { roomId: room.roomId });
    expect(ControlErrorPayloadSchema.parse(await rateErrPromise).code).toBe("RATE_LIMITED");

    // 2. REST POST /lock -> broadcasts room:locked
    const lockEventPromise = waitForEvent<unknown>(aliceSocket, ServerToClientEvents.ROOM_LOCKED);
    await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/lock`)
      .set("Authorization", `Bearer ${room.hostToken}`)
      .send({ locked: true });
    expect(RoomLockedPayloadSchema.parse(await lockEventPromise).locked).toBe(true);

    // 3. REST POST /spotlight -> broadcasts spotlight:updated
    const spotEventPromise = waitForEvent<unknown>(
      aliceSocket,
      ServerToClientEvents.SPOTLIGHT_UPDATED
    );
    await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/spotlight`)
      .set("Authorization", `Bearer ${room.hostToken}`)
      .send({ requestId: textReq.id });
    expect(SpotlightUpdatedPayloadSchema.parse(await spotEventPromise).spotlightQuestion?.id).toBe(
      textReq.id
    );

    // 4. Alice disconnects (starts 200ms grace timer), then host ends room -> cancels grace timer,
    //    emits room:ended, disconnects remaining sockets, and fires ZERO late participant:left
    const lateLeftEvents: unknown[] = [];
    hostSocket.on(ServerToClientEvents.PARTICIPANT_LEFT, (p) => lateLeftEvents.push(p));

    aliceSocket.disconnect();
    const endedEventPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.ROOM_ENDED);
    const hostDisconnectPromise = new Promise<string>((resolve) => {
      hostSocket.once("disconnect", (reason) => resolve(reason));
    });

    await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/end`)
      .set("Authorization", `Bearer ${room.hostToken}`);

    expect(RoomEndedPayloadSchema.parse(await endedEventPromise).roomId).toBe(room.roomId);
    await hostDisconnectPromise;

    await new Promise((r) => setTimeout(r, 260));
    expect(lateLeftEvents).toHaveLength(0);
  });

  it("isolates full queue:updated to host, sends compact queue:position only on (voiceRank, myRequests) change, and coalesces rapid bursts monotonically (MR-08)", async () => {
    const { server, baseUrl } = await startTestServer();

    const room = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Coalesce Hall" })).body
    );

    const joinAttendee = async (displayName: string) =>
      JoinRoomResponseSchema.parse(
        (
          await request(server.app)
            .post(`/api/v1/rooms/${room.roomId}/join`)
            .send({ publicCode: room.publicCode, displayName })
        ).body
      );

    const alice = await joinAttendee("Alice");
    const bob = await joinAttendee("Bob");
    const carol = await joinAttendee("Carol");

    const hostSocket = connectSocket(baseUrl, { token: room.hostToken, roomId: room.roomId });
    const projSocket = connectSocket(baseUrl, { token: room.projectorToken, roomId: room.roomId });
    const aliceSocket = connectSocket(baseUrl, { token: alice.participantToken, roomId: room.roomId });
    const bobSocket = connectSocket(baseUrl, { token: bob.participantToken, roomId: room.roomId });
    const carolSocket = connectSocket(baseUrl, { token: carol.participantToken, roomId: room.roomId });

    await Promise.all([
      waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(projSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(aliceSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(bobSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(carolSocket, ServerToClientEvents.ROOM_SNAPSHOT),
    ]);

    const leakedFullQueueEvents: unknown[] = [];
    const alicePositions: Array<{ voiceRank: number; totalVoiceQueued: number; myRequests: Array<{ id: string }> }> = [];
    const bobPositions: Array<{ voiceRank: number; totalVoiceQueued: number; myRequests: Array<{ id: string }> }> = [];
    const carolPositions: Array<{ voiceRank: number; totalVoiceQueued: number; myRequests: Array<{ id: string }> }> = [];
    const projPositions: Array<{ voiceRank: number; totalVoiceQueued: number; myRequests: Array<{ id: string }> }> = [];
    const hostQueueFrames: Array<{ roomStateVersion: number; queue: Array<{ id: string }> }> = [];

    projSocket.on(ServerToClientEvents.QUEUE_UPDATED, (p) => leakedFullQueueEvents.push(p));
    aliceSocket.on(ServerToClientEvents.QUEUE_UPDATED, (p) => leakedFullQueueEvents.push(p));
    bobSocket.on(ServerToClientEvents.QUEUE_UPDATED, (p) => leakedFullQueueEvents.push(p));
    carolSocket.on(ServerToClientEvents.QUEUE_UPDATED, (p) => leakedFullQueueEvents.push(p));

    aliceSocket.on(ServerToClientEvents.QUEUE_POSITION, (p) => {
      alicePositions.push(QueuePositionPayloadSchema.parse(p));
    });
    bobSocket.on(ServerToClientEvents.QUEUE_POSITION, (p) => {
      bobPositions.push(QueuePositionPayloadSchema.parse(p));
    });
    carolSocket.on(ServerToClientEvents.QUEUE_POSITION, (p) => {
      carolPositions.push(QueuePositionPayloadSchema.parse(p));
    });
    projSocket.on(ServerToClientEvents.QUEUE_POSITION, (p) => {
      projPositions.push(QueuePositionPayloadSchema.parse(p));
    });
    hostSocket.on(ServerToClientEvents.QUEUE_UPDATED, (p) => {
      hostQueueFrames.push(QueueUpdatedPayloadSchema.parse(p));
    });

    // 1. Alice raises hand -> Alice gets voiceRank=1; Bob & Carol (not queued) receive ZERO queue frames; Projector gets totalVoiceQueued=1
    const alicePos1Promise = waitForEvent<unknown>(aliceSocket, ServerToClientEvents.QUEUE_POSITION);
    const projPos1Promise = waitForEvent<unknown>(projSocket, ServerToClientEvents.QUEUE_POSITION);
    const aliceReqRes = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${alice.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    expect(aliceReqRes.status).toBe(201);
    const aliceReqId = (aliceReqRes.body as { request: { id: string } }).request.id;

    await Promise.all([alicePos1Promise, projPos1Promise]);
    await new Promise((r) => setTimeout(r, 80));

    expect(leakedFullQueueEvents).toHaveLength(0);
    expect(alicePositions).toHaveLength(1);
    expect(alicePositions[0]?.voiceRank).toBe(1);
    expect(alicePositions[0]?.myRequests.map((q) => q.id)).toEqual([aliceReqId]);
    expect(bobPositions).toHaveLength(0);
    expect(carolPositions).toHaveLength(0);
    expect(projPositions.at(-1)?.totalVoiceQueued).toBe(1);
    expect(projPositions.at(-1)?.myRequests).toEqual([]);

    // 2. Bob raises hand BEHIND Alice -> Bob gets voiceRank=2, Alice MUST NOT receive a duplicate frame
    //    because totalVoiceQueued is excluded from attendee change-detection digest!
    const bobPos1Promise = waitForEvent<unknown>(bobSocket, ServerToClientEvents.QUEUE_POSITION);
    const projPos2Promise = waitForEvent<unknown>(projSocket, ServerToClientEvents.QUEUE_POSITION);
    const bobReqRes = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${bob.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    expect(bobReqRes.status).toBe(201);
    const bobReqId = (bobReqRes.body as { request: { id: string } }).request.id;

    await Promise.all([bobPos1Promise, projPos2Promise]);
    await new Promise((r) => setTimeout(r, 80));

    expect(alicePositions).toHaveLength(1); // Still 1 — zero flood when people join behind Alice!
    expect(bobPositions).toHaveLength(1);
    expect(bobPositions[0]?.voiceRank).toBe(2);
    expect(bobPositions[0]?.myRequests.map((q) => q.id)).toEqual([bobReqId]);
    expect(carolPositions).toHaveLength(0);
    expect(projPositions.at(-1)?.totalVoiceQueued).toBe(2);

    // 3. Alice cancels -> Alice transitions cleanly to voiceRank=0 / myRequests=[], Bob moves up to voiceRank=1
    const alicePos2Promise = waitForEvent<unknown>(aliceSocket, ServerToClientEvents.QUEUE_POSITION);
    const bobPos2Promise = waitForEvent<unknown>(bobSocket, ServerToClientEvents.QUEUE_POSITION);
    const projPos3Promise = waitForEvent<unknown>(projSocket, ServerToClientEvents.QUEUE_POSITION);
    const cancelRes = await request(server.app)
      .delete(`/api/v1/rooms/${room.roomId}/requests/${aliceReqId}`)
      .set("Authorization", `Bearer ${alice.participantToken}`);
    expect(cancelRes.status).toBe(200);

    await Promise.all([alicePos2Promise, bobPos2Promise, projPos3Promise]);
    await new Promise((r) => setTimeout(r, 80));

    expect(alicePositions.at(-1)?.voiceRank).toBe(0);
    expect(alicePositions.at(-1)?.myRequests).toEqual([]);
    expect(bobPositions.at(-1)?.voiceRank).toBe(1);
    expect(projPositions.at(-1)?.totalVoiceQueued).toBe(1);
    expect(leakedFullQueueEvents).toHaveLength(0);

    // 4. Coalescing + monotonicity: rapid calls (v50, v51, stale v49) collapse into a SINGLE host frame at v51
    const hostCountBefore = hostQueueFrames.length;
    const sampleQueue = hostQueueFrames.at(-1)?.queue ?? [];
    const coalescedHostPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.QUEUE_UPDATED);
    server.socketGateway?.emitQueueUpdated(room.roomId, 50, sampleQueue as never);
    server.socketGateway?.emitQueueUpdated(room.roomId, 51, sampleQueue as never);
    server.socketGateway?.emitQueueUpdated(room.roomId, 49, []); // Stale out-of-order call must NOT overwrite v51!

    await coalescedHostPromise;
    await new Promise((r) => setTimeout(r, 100));

    expect(hostQueueFrames.length - hostCountBefore).toBe(1);
    expect(hostQueueFrames.at(-1)?.roomStateVersion).toBe(51);
    expect(hostQueueFrames.at(-1)?.queue).toHaveLength(sampleQueue.length);
  });

  it("host receives a pending queue update before a newer lock event (MS-03)", async () => {
    const { server, baseUrl } = await startTestServer();
    const room = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Probe Hall" })).body
    );
    const alice = JoinRoomResponseSchema.parse(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/join`)
          .send({ publicCode: room.publicCode, displayName: "Alice" })
      ).body
    );

    const host = connectSocket(baseUrl, { token: room.hostToken, roomId: room.roomId });
    await waitForEvent<unknown>(host, ServerToClientEvents.ROOM_SNAPSHOT);

    const seen: string[] = [];
    host.onAny((eventName: string, payload: unknown) => {
      const version =
        typeof payload === "object" &&
        payload !== null &&
        "roomStateVersion" in payload &&
        typeof (payload as { roomStateVersion?: unknown }).roomStateVersion === "number"
          ? (payload as { roomStateVersion: number }).roomStateVersion
          : undefined;
      seen.push(`${eventName}@v${String(version)}`);
    });

    const raiseRes = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${alice.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    expect(raiseRes.status).toBe(201);

    const lockRes = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/lock`)
      .set("Authorization", `Bearer ${room.hostToken}`)
      .send({ locked: true });
    expect(lockRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 300));

    const queueIdx = seen.findIndex((s) => s.startsWith(`${ServerToClientEvents.QUEUE_UPDATED}@`));
    const lockIdx = seen.findIndex((s) => s.startsWith(`${ServerToClientEvents.ROOM_LOCKED}@`));
    expect(queueIdx).toBeGreaterThanOrEqual(0);
    expect(lockIdx).toBeGreaterThanOrEqual(0);
    expect(queueIdx).toBeLessThan(lockIdx);
  });

  it("a disconnect past the grace period keeps a written TEXT question while cancelling VOICE (MS-04)", async () => {
    const { server, baseUrl } = await startTestServer({ disconnectGraceMsOverride: 300 });
    const room = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Probe Hall" })).body
    );
    const alice = JoinRoomResponseSchema.parse(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/join`)
          .send({ publicCode: room.publicCode, displayName: "Alice" })
      ).body
    );

    const sock = connectSocket(baseUrl, { token: alice.participantToken, roomId: room.roomId });
    await waitForEvent<unknown>(sock, ServerToClientEvents.ROOM_SNAPSHOT);

    const textRes = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${alice.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "TEXT", textBody: "My question?" });
    expect(textRes.status).toBe(201);

    const voiceRes = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${alice.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    expect(voiceRes.status).toBe(201);

    sock.disconnect();
    await new Promise((r) => setTimeout(r, 900));

    const rows = await db.prisma.speakerRequest.findMany({
      where: { roomId: room.roomId },
      orderBy: { sequenceNo: "asc" },
      select: { requestType: true, status: true },
    });
    expect(rows).toEqual([
      { requestType: "TEXT", status: "QUEUED" },
      { requestType: "VOICE", status: "CANCELLED" },
    ]);
  });
});
