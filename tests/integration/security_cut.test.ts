import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import dotenv from "dotenv";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActiveSpeakerSchema,
  ClientToServerEvents,
  ControlErrorPayloadSchema,
  ParticipantLeftPayloadSchema,
  RoomEndedPayloadSchema,
  RoomSnapshotEventSchema,
  RoomSnapshotSchema,
  ServerToClientEvents,
  SpeakerEndedPayloadSchema,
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
import {
  MediaServiceError,
  speakerIdentity,
  type IMediaService,
} from "../../apps/api/src/services/media/MediaService.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const TEST_JWT_SECRET = "security-cut-jwt-secret-at-least-32-chars-long";
const TEST_HMAC_SECRET = "security-cut-hmac-secret-at-least-32-chars-long";

type TypedClientSocket = ClientSocket<ServerToClientEventMap, ClientToServerEventMap>;

let db: DatabaseHandle;
let basePolicy: RoomPolicy;
const activeClients: TypedClientSocket[] = [];
const activeServers: RealtimeServerHandle[] = [];

function createMockMediaService() {
  const ensureRoom = vi.fn<IMediaService["ensureRoom"]>().mockResolvedValue(undefined);
  const createHostReceiveToken = vi
    .fn<IMediaService["createHostReceiveToken"]>()
    .mockResolvedValue({
      livekitUrl: "wss://demo.livekit.cloud",
      token: "mock-host-lk-jwt",
      expiresAt: "2026-12-20T00:00:00.000Z",
    });
  const createSpeakerPublishToken = vi
    .fn<IMediaService["createSpeakerPublishToken"]>()
    .mockResolvedValue({
      livekitUrl: "wss://demo.livekit.cloud",
      token: "mock-speaker-lk-jwt",
      expiresAt: "2026-12-19T23:55:00.000Z",
    });
  const revokeSpeakerPublish = vi
    .fn<IMediaService["revokeSpeakerPublish"]>()
    .mockResolvedValue(undefined);
  const removeParticipant = vi
    .fn<IMediaService["removeParticipant"]>()
    .mockResolvedValue(undefined);
  const closeRoom = vi.fn<IMediaService["closeRoom"]>().mockResolvedValue(undefined);

  const service: IMediaService = {
    ensureRoom,
    createHostReceiveToken,
    createSpeakerPublishToken,
    revokeSpeakerPublish,
    removeParticipant,
    closeRoom,
  };

  return {
    service,
    createSpeakerPublishToken,
    revokeSpeakerPublish,
    removeParticipant,
    closeRoom,
  };
}

async function startTestServer(opts?: {
  policyOverride?: RoomPolicy;
  disconnectGraceMsOverride?: number;
}) {
  const policy = opts?.policyOverride ?? basePolicy;
  const media = createMockMediaService();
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
    mediaService: media.service,
    policy,
    disconnectGraceMsOverride: opts?.disconnectGraceMsOverride,
  });

  await new Promise<void>((resolve) => {
    server.httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  activeServers.push(server);

  const address = server.httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { server, baseUrl, media, authService };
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

async function seedRoom(authService: AuthService, tag: string, opts?: { locked?: boolean }) {
  const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const room = await db.prisma.room.create({
    data: {
      title: `Cut Room ${tag}`,
      publicCode: `C${tag.padStart(5, "0").slice(0, 5)}`,
      invitationHash: `hash_${tag}_${crypto.randomUUID()}`,
      livekitRoomName: `lk_${tag}_${crypto.randomUUID()}`,
      status: "OPEN",
      locked: opts?.locked ?? false,
      maxSlotSeconds: 60,
      nextQueueSeq: 3,
      expiresAt,
    },
  });

  const [participantA, participantB] = await Promise.all([
    db.prisma.participant.create({
      data: {
        roomId: room.id,
        displayName: "Alice",
        livekitIdentity: `p_a_${tag}_${crypto.randomUUID().slice(0, 8)}`,
        connectionState: "CONNECTED",
        expiresAt,
      },
    }),
    db.prisma.participant.create({
      data: {
        roomId: room.id,
        displayName: "Bob",
        livekitIdentity: `p_b_${tag}_${crypto.randomUUID().slice(0, 8)}`,
        connectionState: "CONNECTED",
        expiresAt,
      },
    }),
  ]);

  const [requestA, requestB] = await Promise.all([
    db.prisma.speakerRequest.create({
      data: {
        roomId: room.id,
        participantId: participantA.id,
        requestType: "VOICE",
        status: "QUEUED",
        sequenceNo: 1,
        idempotencyKey: crypto.randomUUID(),
      },
    }),
    db.prisma.speakerRequest.create({
      data: {
        roomId: room.id,
        participantId: participantB.id,
        requestType: "VOICE",
        status: "QUEUED",
        sequenceNo: 2,
        idempotencyKey: crypto.randomUUID(),
      },
    }),
  ]);

  const [hostToken, projectorToken, tokenA, tokenB] = await Promise.all([
    authService.signHostToken(room.id, expiresAt),
    authService.signProjectorToken(room.id, expiresAt),
    authService.signParticipantToken(participantA.id, room.id, expiresAt),
    authService.signParticipantToken(participantB.id, room.id, expiresAt),
  ]);

  return {
    room,
    participantA,
    participantB,
    requestA,
    requestB,
    hostToken,
    projectorToken,
    tokenA,
    tokenB,
  };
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

describe("Fail-closed cut, finish, remove, and room end (T1.6)", () => {
  it("stays fail-closed in REVOKING (preserving locked) on SFU failure, recovers on retry, and heals orphaned REVOKING", async () => {
    const { server, baseUrl, media, authService } = await startTestServer();
    const seeded = await seedRoom(authService, "CUT1", { locked: true });

    const hostSocket = connectSocket(baseUrl, { token: seeded.hostToken, roomId: seeded.room.id });
    await waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT);

    // Approve A
    const approveRes = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestA.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(approveRes.status).toBe(200);
    const sessionA = ActiveSpeakerSchema.parse((approveRes.body as { session: unknown }).session);

    // 1. SFU fails both attempt 1 and fast retry -> stays fail-closed in REVOKING
    const sfuErr = new MediaServiceError("SFU unreachable", {
      code: "SFU_ERROR",
      operation: "revokeSpeakerPublish",
      status: 503,
    });
    media.revokeSpeakerPublish.mockRejectedValueOnce(sfuErr).mockRejectedValueOnce(sfuErr);

    const hostErrPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.ERROR);
    const failedCut = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/speaker/cut`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });

    expect(failedCut.status).toBe(503);
    expect(failedCut.body).toMatchObject({ error: { code: "MEDIA_UNAVAILABLE" } });
    expect(media.revokeSpeakerPublish).toHaveBeenCalledTimes(2);
    expect(ControlErrorPayloadSchema.parse(await hostErrPromise).code).toBe("MEDIA_UNAVAILABLE");

    // Room stays REVOKING with locked=true preserved, and approving B is blocked with 409 ROOM_REVOKING
    const roomWhileRevoking = await db.prisma.room.findUnique({ where: { id: seeded.room.id } });
    expect(roomWhileRevoking?.status).toBe("REVOKING");
    expect(roomWhileRevoking?.locked).toBe(true);

    const auditFail = await db.prisma.auditLog.findFirst({
      where: { roomId: seeded.room.id, action: "SPEAKER_REVOKE_FAILED" },
    });
    expect(auditFail).not.toBeNull();

    const blockedApproveB = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestB.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(blockedApproveB.status).toBe(409);
    expect(blockedApproveB.body).toMatchObject({ error: { code: "ROOM_REVOKING" } });

    // 2. SFU recovers -> retry POST /speaker/cut finishes revocation cleanly and returns room to OPEN (locked=true)
    const endedEventPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.SPEAKER_ENDED);
    const retryCut = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/speaker/cut`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(retryCut.status).toBe(200);

    const snapAfterCut = RoomSnapshotSchema.parse(
      (retryCut.body as { snapshot: unknown }).snapshot
    );
    expect(snapAfterCut.status).toBe("OPEN");
    expect(snapAfterCut.locked).toBe(true);
    expect(snapAfterCut.activeSpeaker).toBeNull();

    const endedPayload = SpeakerEndedPayloadSchema.parse(await endedEventPromise);
    expect(endedPayload.sessionId).toBe(sessionA.sessionId);
    expect(endedPayload.endReason).toBe("HOST_CUT");

    expect(media.revokeSpeakerPublish).toHaveBeenLastCalledWith(
      seeded.room.livekitRoomName,
      speakerIdentity(seeded.participantA.livekitIdentity, sessionA.sessionId)
    );

    // Approving B now succeeds
    const approveB = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestB.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(approveB.status).toBe(200);

    // 3. Orphaned REVOKING room (no open speaking_session) heals cleanly to OPEN on cut retry
    const orphanRoom = await seedRoom(authService, "ORPH1", { locked: true });
    await db.prisma.room.update({
      where: { id: orphanRoom.room.id },
      data: { status: "REVOKING" },
    });
    const healRes = await request(server.app)
      .post(`/api/v1/rooms/${orphanRoom.room.id}/speaker/cut`)
      .set("Authorization", `Bearer ${orphanRoom.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(healRes.status).toBe(200);
    const healedSnap = RoomSnapshotSchema.parse((healRes.body as { snapshot: unknown }).snapshot);
    expect(healedSnap.status).toBe("OPEN");
    expect(healedSnap.locked).toBe(true);
  });

  it("prevents stale speaker reclaim on reconnect and mints a fresh per-session identity on immediate re-approval (ADR-023)", async () => {
    const { server, baseUrl, media, authService } = await startTestServer();
    const seeded = await seedRoom(authService, "REAP1");

    const approve1 = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestA.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    const session1 = ActiveSpeakerSchema.parse((approve1.body as { session: unknown }).session);
    const identity1 = speakerIdentity(seeded.participantA.livekitIdentity, session1.sessionId);

    // Cut A
    expect(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${seeded.room.id}/speaker/cut`)
          .set("Authorization", `Bearer ${seeded.hostToken}`)
          .send({ idempotencyKey: crypto.randomUUID() })
      ).status
    ).toBe(200);

    // A reconnects socket -> snapshot shows activeSpeaker: null (no stale reclaim)
    const socketA = connectSocket(baseUrl, { token: seeded.tokenA, roomId: seeded.room.id });
    const snapEvent = RoomSnapshotEventSchema.parse(
      await waitForEvent<unknown>(socketA, ServerToClientEvents.ROOM_SNAPSHOT)
    );
    expect(snapEvent.snapshot.activeSpeaker).toBeNull();

    // A immediately raises hand again and is re-approved -> brand new ADR-023 per-session identity
    const reRaise = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests`)
      .set("Authorization", `Bearer ${seeded.tokenA}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    expect(reRaise.status).toBe(201);
    const reReqId = (reRaise.body as { request: { id: string } }).request.id;

    const approve2 = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${reReqId}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(approve2.status).toBe(200);
    const session2 = ActiveSpeakerSchema.parse((approve2.body as { session: unknown }).session);
    const identity2 = speakerIdentity(seeded.participantA.livekitIdentity, session2.sessionId);

    expect(identity2).not.toBe(identity1);
    expect(media.createSpeakerPublishToken).toHaveBeenLastCalledWith(
      seeded.room.livekitRoomName,
      identity2,
      180
    );
  });

  it("enforces speaker finish authorization, Socket.IO moderation:cut, and cutBucket rate limits", async () => {
    const tightPolicy: RoomPolicy = {
      ...basePolicy,
      rate_limits: {
        ...basePolicy.rate_limits,
        socket_cut_events_per_10s: 2,
      },
    };
    const { server, baseUrl, authService } = await startTestServer({ policyOverride: tightPolicy });
    const seeded = await seedRoom(authService, "FIN1");

    const hostSocket = connectSocket(baseUrl, { token: seeded.hostToken, roomId: seeded.room.id });
    const socketB = connectSocket(baseUrl, { token: seeded.tokenB, roomId: seeded.room.id });
    await Promise.all([
      waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(socketB, ServerToClientEvents.ROOM_SNAPSHOT),
    ]);

    // Approve A
    await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestA.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });

    // Non-active participant B cannot finish A's turn -> 403 NOT_ACTIVE_SPEAKER
    const wrongFinish = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/speaker/finish`)
      .set("Authorization", `Bearer ${seeded.tokenB}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(wrongFinish.status).toBe(403);
    expect(wrongFinish.body).toMatchObject({ error: { code: "NOT_ACTIVE_SPEAKER" } });

    // Participant B cannot call REST POST /speaker/cut or Socket moderation:cut -> 403 FORBIDDEN
    expect(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${seeded.room.id}/speaker/cut`)
          .set("Authorization", `Bearer ${seeded.tokenB}`)
          .send({ idempotencyKey: crypto.randomUUID() })
      ).status
    ).toBe(403);
    const bSocketErr = waitForEvent<unknown>(socketB, ServerToClientEvents.ERROR);
    socketB.emit(ClientToServerEvents.MODERATION_CUT, { idempotencyKey: crypto.randomUUID() });
    expect(ControlErrorPayloadSchema.parse(await bSocketErr).code).toBe("FORBIDDEN");

    // Active speaker A finishes own turn -> 200 PARTICIPANT_FINISHED
    const finEvent = waitForEvent<unknown>(hostSocket, ServerToClientEvents.SPEAKER_ENDED);
    const okFinish = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/speaker/finish`)
      .set("Authorization", `Bearer ${seeded.tokenA}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(okFinish.status).toBe(200);
    expect(SpeakerEndedPayloadSchema.parse(await finEvent).endReason).toBe("PARTICIPANT_FINISHED");

    // Approve B, then host cuts B via Socket.IO moderation:cut
    await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestB.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });

    const cutEvent = waitForEvent<unknown>(socketB, ServerToClientEvents.SPEAKER_ENDED);
    hostSocket.emit(ClientToServerEvents.MODERATION_CUT, { idempotencyKey: crypto.randomUUID() });
    expect(SpeakerEndedPayloadSchema.parse(await cutEvent).endReason).toBe("HOST_CUT");

    // cutBucket limit = 2: 2nd cut allowed (idempotent no-op), 3rd emits RATE_LIMITED
    hostSocket.emit(ClientToServerEvents.MODERATION_CUT, { idempotencyKey: crypto.randomUUID() });
    const rateErrPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.ERROR);
    hostSocket.emit(ClientToServerEvents.MODERATION_CUT, { idempotencyKey: crypto.randomUUID() });
    expect(ControlErrorPayloadSchema.parse(await rateErrPromise).code).toBe("RATE_LIMITED");
  });

  it("revokes active speaker on kick/ban, evicts socket with zero duplicate participant:left, and handles fail-closed room end", async () => {
    const { server, baseUrl, media, authService } = await startTestServer({
      disconnectGraceMsOverride: 80,
    });
    const seeded = await seedRoom(authService, "KICK1");

    // Seed a spotlighted TEXT question owned by Alice
    const aliceText = await db.prisma.speakerRequest.create({
      data: {
        roomId: seeded.room.id,
        participantId: seeded.participantA.id,
        requestType: "TEXT",
        textBody: "Alice spotlight question",
        status: "QUEUED",
        sequenceNo: 3,
        idempotencyKey: crypto.randomUUID(),
      },
    });
    await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/spotlight`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ requestId: aliceText.id });

    const hostSocket = connectSocket(baseUrl, { token: seeded.hostToken, roomId: seeded.room.id });
    const socketA = connectSocket(baseUrl, { token: seeded.tokenA, roomId: seeded.room.id });
    await Promise.all([
      waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(socketA, ServerToClientEvents.ROOM_SNAPSHOT),
    ]);

    // Approve Alice
    await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestA.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });

    const leftEvents: unknown[] = [];
    hostSocket.on(ServerToClientEvents.PARTICIPANT_LEFT, (e) => leftEvents.push(e));
    const spotlightClearedPromise = waitForEvent<unknown>(
      hostSocket,
      ServerToClientEvents.SPOTLIGHT_UPDATED
    );
    const aliceDisconnectedPromise = new Promise<string>((resolve) => {
      socketA.once("disconnect", (reason) => resolve(reason));
    });

    // Ban Alice while she is the active speaker
    const banRes = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/participants/${seeded.participantA.id}/remove`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), ban: true });

    expect(banRes.status).toBe(200);
    await aliceDisconnectedPromise;
    expect(SpotlightUpdatedPayloadSchema.parse(await spotlightClearedPromise).spotlightQuestion).toBeNull();

    // Wait past 80ms disconnect grace -> MUST still have exactly 1 participant:left (no duplicate!)
    await new Promise((r) => setTimeout(r, 150));
    expect(leftEvents).toHaveLength(1);
    expect(ParticipantLeftPayloadSchema.parse(leftEvents[0]).participantId).toBe(
      seeded.participantA.id
    );

    // Alice's old JWT is now rejected with 403 PARTICIPANT_REMOVED
    const oldTokenSnap = await request(server.app)
      .get(`/api/v1/rooms/${seeded.room.id}/snapshot`)
      .set("Authorization", `Bearer ${seeded.tokenA}`);
    expect(oldTokenSnap.status).toBe(403);
    expect(oldTokenSnap.body).toMatchObject({ error: { code: "PARTICIPANT_REMOVED" } });

    // Now approve Bob, then test fail-closed POST /rooms/:roomId/end!
    await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestB.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });

    // SFU failure during endRoom keeps room fail-closed in REVOKING (closeRoom NOT called)
    const endErr = new MediaServiceError("SFU down", {
      code: "SFU_ERROR",
      operation: "revokeSpeakerPublish",
      status: 503,
    });
    media.revokeSpeakerPublish.mockRejectedValueOnce(endErr).mockRejectedValueOnce(endErr);

    const failedEnd = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/end`)
      .set("Authorization", `Bearer ${seeded.hostToken}`);
    expect(failedEnd.status).toBe(503);
    expect(media.closeRoom).not.toHaveBeenCalled();
    expect(
      (await db.prisma.room.findUnique({ where: { id: seeded.room.id } }))?.status
    ).toBe("REVOKING");

    // SFU recovers -> retry POST /end revokes Bob, closes room, emits speaker:ended + room:ended
    const bobEndedPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.SPEAKER_ENDED);
    const roomEndedPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.ROOM_ENDED);

    const okEnd = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/end`)
      .set("Authorization", `Bearer ${seeded.hostToken}`);
    expect(okEnd.status).toBe(200);
    expect(RoomSnapshotSchema.parse((okEnd.body as { snapshot: unknown }).snapshot).status).toBe(
      "ENDED"
    );
    expect(SpeakerEndedPayloadSchema.parse(await bobEndedPromise).endReason).toBe("ROOM_ENDED");
    expect(RoomEndedPayloadSchema.parse(await roomEndedPromise).roomId).toBe(seeded.room.id);
    expect(media.closeRoom).toHaveBeenCalledTimes(1);
  });
});
