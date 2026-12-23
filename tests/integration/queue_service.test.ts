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
  QueueItemSchema,
  QueueUpdatedPayloadSchema,
  RoomSnapshotSchema,
  ServerToClientEvents,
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
const TEST_JWT_SECRET = "queue-integration-jwt-secret-at-least-32-chars";
const TEST_HMAC_SECRET = "queue-integration-hmac-secret-at-least-32-chars";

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

async function startTestServer(policyOverride?: RoomPolicy) {
  const policy = policyOverride ?? basePolicy;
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
    activeClients.pop()?.disconnect();
  }
  while (activeServers.length > 0) {
    const s = activeServers.pop();
    if (s) await s.close();
  }
});

afterAll(async () => {
  if (db) await db.disconnect();
});

describe("QueueService, REST routes & Socket.IO queue events (T1.4)", () => {
  it("assigns strictly monotonic sequenceNo under concurrent requests and replays idempotently", async () => {
    const { server } = await startTestServer();
    const room = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Queue Hall" })).body
    );

    const joinParticipant = async (name: string) =>
      JoinRoomResponseSchema.parse(
        (
          await request(server.app)
            .post(`/api/v1/rooms/${room.roomId}/join`)
            .send({ publicCode: room.publicCode, displayName: name })
        ).body
      );

    const [p1, p2, p3] = await Promise.all([
      joinParticipant("Alice"),
      joinParticipant("Bilal"),
      joinParticipant("Chen"),
    ]);

    const key1 = crypto.randomUUID();
    const key2 = crypto.randomUUID();
    const key3 = crypto.randomUUID();

    const [r1, r2, r3] = await Promise.all([
      request(server.app)
        .post(`/api/v1/rooms/${room.roomId}/requests`)
        .set("Authorization", `Bearer ${p1.participantToken}`)
        .send({ idempotencyKey: key1, requestType: "VOICE" }),
      request(server.app)
        .post(`/api/v1/rooms/${room.roomId}/requests`)
        .set("Authorization", `Bearer ${p2.participantToken}`)
        .send({ idempotencyKey: key2, requestType: "VOICE" }),
      request(server.app)
        .post(`/api/v1/rooms/${room.roomId}/requests`)
        .set("Authorization", `Bearer ${p3.participantToken}`)
        .send({ idempotencyKey: key3, requestType: "TEXT", textBody: "Will slides be shared?" }),
    ]);

    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(201);

    const req1 = QueueItemSchema.parse((r1.body as { request: unknown }).request);
    const req2 = QueueItemSchema.parse((r2.body as { request: unknown }).request);
    const req3 = QueueItemSchema.parse((r3.body as { request: unknown }).request);
    expect([req1.sequenceNo, req2.sequenceNo, req3.sequenceNo].sort((a, b) => a - b)).toEqual([
      1, 2, 3,
    ]);

    const snapBeforeRetry = RoomSnapshotSchema.parse(
      (
        await request(server.app)
          .get(`/api/v1/rooms/${room.roomId}/snapshot`)
          .set("Authorization", `Bearer ${room.hostToken}`)
      ).body
    );

    // Idempotent replay with key1 returns 200 with exact same request.id and no version bump
    const replay = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${p1.participantToken}`)
      .send({ idempotencyKey: key1, requestType: "VOICE" });
    expect(replay.status).toBe(200);
    const replayReq = QueueItemSchema.parse((replay.body as { request: unknown }).request);
    const replaySnap = RoomSnapshotSchema.parse((replay.body as { snapshot: unknown }).snapshot);
    expect(replayReq.id).toBe(req1.id);
    expect(replaySnap.version).toBe(snapBeforeRetry.version);
  });

  it("validates textBody for TEXT/VOICE, maps duplicate open VOICE to 409, and enforces room lock", async () => {
    const { server } = await startTestServer();
    const room = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Validation Hall" })).body
    );
    const p1 = JoinRoomResponseSchema.parse(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/join`)
          .send({ publicCode: room.publicCode, displayName: "Alice" })
      ).body
    );

    // Whitespace-only textBody for TEXT -> 400 VALIDATION_ERROR
    const blankText = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${p1.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "TEXT", textBody: "   \n\t  " });
    expect(blankText.status).toBe(400);
    expect(blankText.body).toMatchObject({ error: { code: "VALIDATION_ERROR" } });

    // textBody supplied on VOICE -> 400 VALIDATION_ERROR
    const voiceWithText = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${p1.participantToken}`)
      .send({
        idempotencyKey: crypto.randomUUID(),
        requestType: "VOICE",
        textBody: "Not allowed on voice",
      });
    expect(voiceWithText.status).toBe(400);
    expect(voiceWithText.body).toMatchObject({ error: { code: "VALIDATION_ERROR" } });

    // First VOICE succeeds
    const v1 = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${p1.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    expect(v1.status).toBe(201);

    // Second open VOICE with new idempotencyKey -> 409 REQUEST_NOT_ACTIONABLE (DB invariant)
    const v2 = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${p1.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    expect(v2.status).toBe(409);
    expect(v2.body).toMatchObject({ error: { code: "REQUEST_NOT_ACTIONABLE" } });

    // Multiple TEXT requests succeed
    const t1 = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${p1.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "TEXT", textBody: "Question 1?" });
    const t2 = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${p1.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "TEXT", textBody: "Question 2?" });
    expect(t1.status).toBe(201);
    expect(t2.status).toBe(201);

    // Locked room rejects new requests -> 409 ROOM_LOCKED
    await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/lock`)
      .set("Authorization", `Bearer ${room.hostToken}`)
      .send({ locked: true });

    const lockedReq = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${p1.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "TEXT", textBody: "Late Q" });
    expect(lockedReq.status).toBe(409);
    expect(lockedReq.body).toMatchObject({ error: { code: "ROOM_LOCKED" } });
  });

  it("enforces owner-only cancel, rejects cancel on ended room or removed participant, and clears spotlight on host reject/complete", async () => {
    const { server, baseUrl } = await startTestServer();
    const room = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Moderation Hall" })).body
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
    await waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT);

    const voiceRes = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${alice.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    const voiceItem = QueueItemSchema.parse((voiceRes.body as { request: unknown }).request);

    const textRes = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${alice.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "TEXT", textBody: "Exam format?" });
    const textItem = QueueItemSchema.parse((textRes.body as { request: unknown }).request);

    const bobVoiceRes = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests`)
      .set("Authorization", `Bearer ${bob.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    const bobVoice = QueueItemSchema.parse((bobVoiceRes.body as { request: unknown }).request);

    // Bob cannot cancel Alice's request -> 403 FORBIDDEN
    const forgedCancel = await request(server.app)
      .delete(`/api/v1/rooms/${room.roomId}/requests/${voiceItem.id}`)
      .set("Authorization", `Bearer ${bob.participantToken}`);
    expect(forgedCancel.status).toBe(403);
    expect(forgedCancel.body).toMatchObject({ error: { code: "FORBIDDEN" } });

    // Alice cancels her own VOICE request -> 200
    const ownCancel = await request(server.app)
      .delete(`/api/v1/rooms/${room.roomId}/requests/${voiceItem.id}`)
      .set("Authorization", `Bearer ${alice.participantToken}`);
    expect(ownCancel.status).toBe(200);

    // Spotlight Alice's TEXT question, then host completes it -> clears spotlight + broadcasts both events
    await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/spotlight`)
      .set("Authorization", `Bearer ${room.hostToken}`)
      .send({ requestId: textItem.id });

    // Wait for a coalesced queue:updated reflecting textItem's removal (ignoring any prior
    // in-flight coalesced frame still draining from ownCancel moments earlier on fast CI runners).
    const queueUpdatedPromise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        hostSocket.off(ServerToClientEvents.QUEUE_UPDATED, onQueue);
        reject(new Error("Timed out waiting for post-complete queue:updated"));
      }, 3000);
      const onQueue = (payload: unknown) => {
        const parsed = QueueUpdatedPayloadSchema.parse(payload);
        if (!parsed.queue.some((q) => q.id === textItem.id)) {
          clearTimeout(timer);
          hostSocket.off(ServerToClientEvents.QUEUE_UPDATED, onQueue);
          resolve(payload);
        }
      };
      hostSocket.on(ServerToClientEvents.QUEUE_UPDATED, onQueue);
    });
    const spotlightClearedPromise = waitForEvent<unknown>(
      hostSocket,
      ServerToClientEvents.SPOTLIGHT_UPDATED
    );

    const completeRes = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests/${textItem.id}/complete`)
      .set("Authorization", `Bearer ${room.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(completeRes.status).toBe(200);

    const [queuePayload, spotPayload] = await Promise.all([
      queueUpdatedPromise,
      spotlightClearedPromise,
    ]);
    expect(QueueUpdatedPayloadSchema.parse(queuePayload).queue.some((q) => q.id === textItem.id)).toBe(
      false
    );
    expect(SpotlightUpdatedPayloadSchema.parse(spotPayload).spotlightQuestion).toBeNull();

    // Host cannot mark VOICE request completed via /complete -> 409 REQUEST_NOT_ACTIONABLE
    const completeVoice = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests/${bobVoice.id}/complete`)
      .set("Authorization", `Bearer ${room.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(completeVoice.status).toBe(409);

    // Projector cannot reject -> 403 FORBIDDEN
    const projReject = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests/${bobVoice.id}/reject`)
      .set("Authorization", `Bearer ${room.projectorToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), reason: "Nope" });
    expect(projReject.status).toBe(403);

    // Host rejects Bob's VOICE request with reason -> 200
    const rejectRes = await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/requests/${bobVoice.id}/reject`)
      .set("Authorization", `Bearer ${room.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), reason: "Duplicate question" });
    expect(rejectRes.status).toBe(200);
    const dbRejected = await db.prisma.speakerRequest.findUnique({ where: { id: bobVoice.id } });
    expect(dbRejected?.status).toBe("REJECTED");
    expect(dbRejected?.rejectionReason).toBe("Duplicate question");

    // Re-queue Alice and test REMOVED participant + ENDED room cancel guards
    const aliceVoice2 = QueueItemSchema.parse(
      (
        (
          await request(server.app)
            .post(`/api/v1/rooms/${room.roomId}/requests`)
            .set("Authorization", `Bearer ${alice.participantToken}`)
            .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" })
        ).body as { request: unknown }
      ).request
    );

    await db.prisma.participant.update({
      where: { id: alice.participantId },
      data: { connectionState: "REMOVED" },
    });
    const removedCancel = await request(server.app)
      .delete(`/api/v1/rooms/${room.roomId}/requests/${aliceVoice2.id}`)
      .set("Authorization", `Bearer ${alice.participantToken}`);
    expect(removedCancel.status).toBe(403);
    expect(removedCancel.body).toMatchObject({ error: { code: "PARTICIPANT_REMOVED" } });

    // Restore Alice to CONNECTED, end room, then cancel -> 409 ROOM_ENDED
    await db.prisma.participant.update({
      where: { id: alice.participantId },
      data: { connectionState: "CONNECTED" },
    });
    await request(server.app)
      .post(`/api/v1/rooms/${room.roomId}/end`)
      .set("Authorization", `Bearer ${room.hostToken}`);

    const endedCancel = await request(server.app)
      .delete(`/api/v1/rooms/${room.roomId}/requests/${aliceVoice2.id}`)
      .set("Authorization", `Bearer ${alice.participantToken}`);
    expect(endedCancel.status).toBe(409);
    expect(endedCancel.body).toMatchObject({ error: { code: "ROOM_ENDED" } });
  });

  it("handles Socket.IO queue:raise-hand, queue:submit-text, queue:cancel and isolates per-type participant rate limits", async () => {
    const tightPolicy: RoomPolicy = {
      ...basePolicy,
      rate_limits: {
        ...basePolicy.rate_limits,
        raise_hand_per_participant_per_minute: 2,
        text_question_per_participant_per_minute: 2,
      },
    };
    const { server, baseUrl } = await startTestServer(tightPolicy);

    const room = CreateRoomResponseSchema.parse(
      (await request(server.app).post("/api/v1/rooms").send({ title: "Realtime Queue Hall" })).body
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
    const aliceSocket = connectSocket(baseUrl, {
      token: alice.participantToken,
      roomId: room.roomId,
    });
    await Promise.all([
      waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(aliceSocket, ServerToClientEvents.ROOM_SNAPSHOT),
    ]);

    // 1. Socket.IO queue:raise-hand -> broadcasts queue:updated to host
    const raiseKey = crypto.randomUUID();
    const afterRaisePromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.QUEUE_UPDATED);
    aliceSocket.emit(ClientToServerEvents.QUEUE_RAISE_HAND, { idempotencyKey: raiseKey });
    const afterRaise = QueueUpdatedPayloadSchema.parse(await afterRaisePromise);
    expect(afterRaise.queue).toHaveLength(1);
    const raisedId = afterRaise.queue[0]?.id ?? "";

    // Duplicate raise-hand via socket -> control:error echoing idempotencyKey
    const dupKey = crypto.randomUUID();
    const dupErrPromise = waitForEvent<unknown>(aliceSocket, ServerToClientEvents.ERROR);
    aliceSocket.emit(ClientToServerEvents.QUEUE_RAISE_HAND, { idempotencyKey: dupKey });
    const dupErr = ControlErrorPayloadSchema.parse(await dupErrPromise);
    expect(dupErr.code).toBe("REQUEST_NOT_ACTIONABLE");
    expect(dupErr.idempotencyKey).toBe(dupKey);

    // Host trying queue:raise-hand -> control:error FORBIDDEN
    const hostErrPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.ERROR);
    hostSocket.emit(ClientToServerEvents.QUEUE_RAISE_HAND, { idempotencyKey: crypto.randomUUID() });
    expect(ControlErrorPayloadSchema.parse(await hostErrPromise).code).toBe("FORBIDDEN");

    // Socket.IO queue:submit-text + queue:cancel
    const afterTextPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.QUEUE_UPDATED);
    aliceSocket.emit(ClientToServerEvents.QUEUE_SUBMIT_TEXT, {
      idempotencyKey: crypto.randomUUID(),
      textBody: "Hello via socket!",
    });
    const afterText = QueueUpdatedPayloadSchema.parse(await afterTextPromise);
    expect(afterText.queue).toHaveLength(2);

    const afterCancelPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.QUEUE_UPDATED);
    aliceSocket.emit(ClientToServerEvents.QUEUE_CANCEL, { requestId: raisedId });
    const afterCancel = QueueUpdatedPayloadSchema.parse(await afterCancelPromise);
    expect(afterCancel.queue).toHaveLength(1);

    // 2. REST per-requestType rate limits do NOT cross-burn each other's quotas:
    //    Alice sends 2 TEXT requests (hits limit=2), 3rd TEXT -> 429,
    //    yet Alice's VOICE request STILL succeeds (201) and Bob's TEXT STILL succeeds (201)!
    expect(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/requests`)
          .set("Authorization", `Bearer ${alice.participantToken}`)
          .send({ idempotencyKey: crypto.randomUUID(), requestType: "TEXT", textBody: "T1" })
      ).status
    ).toBe(201);
    expect(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/requests`)
          .set("Authorization", `Bearer ${alice.participantToken}`)
          .send({ idempotencyKey: crypto.randomUUID(), requestType: "TEXT", textBody: "T2" })
      ).status
    ).toBe(201);
    expect(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/requests`)
          .set("Authorization", `Bearer ${alice.participantToken}`)
          .send({ idempotencyKey: crypto.randomUUID(), requestType: "TEXT", textBody: "T3" })
      ).status
    ).toBe(429);

    // Alice's VOICE bucket was NOT burned by her TEXT requests
    expect(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/requests`)
          .set("Authorization", `Bearer ${alice.participantToken}`)
          .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" })
      ).status
    ).toBe(201);

    // Bob's TEXT bucket behind the same IP is independent of Alice's
    expect(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${room.roomId}/requests`)
          .set("Authorization", `Bearer ${bob.participantToken}`)
          .send({ idempotencyKey: crypto.randomUUID(), requestType: "TEXT", textBody: "Bob T1" })
      ).status
    ).toBe(201);
  });
});
