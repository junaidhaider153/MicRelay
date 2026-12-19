import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import dotenv from "dotenv";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActiveSpeakerSchema,
  QueueUpdatedPayloadSchema,
  RoomSnapshotSchema,
  ServerToClientEvents,
  SpeakerApprovedPrivatePayloadSchema,
  SpeakerApprovedPublicPayloadSchema,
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
  type IMediaService,
} from "../../apps/api/src/services/media/MediaService.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const TEST_JWT_SECRET = "mutex-integration-jwt-secret-at-least-32-chars";
const TEST_HMAC_SECRET = "mutex-integration-hmac-secret-at-least-32-chars";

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
      token: "secret-speaker-publish-jwt",
      expiresAt: "2026-12-19T23:45:00.000Z",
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
  };
}

async function startTestServer(opts?: { skipRowLockForTest?: boolean }) {
  const media = createMockMediaService();
  const authService = new AuthService({
    sessionJwtSecret: TEST_JWT_SECRET,
    inviteHmacSecret: TEST_HMAC_SECRET,
    hostSessionTtlHours: basePolicy.auth.host_session_ttl_hours,
    projectorSessionTtlHours: basePolicy.auth.projector_session_ttl_hours,
    participantSessionTtlHours: basePolicy.auth.participant_session_ttl_hours,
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
    policy: basePolicy,
    skipRowLockForTest: opts?.skipRowLockForTest,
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

async function seedRaceRoom(authService: AuthService, tag: string, opts?: { locked?: boolean }) {
  const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const room = await db.prisma.room.create({
    data: {
      title: `Race Room ${tag}`,
      publicCode: `R${tag.padStart(5, "0").slice(0, 5)}`,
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
        displayName: "Speaker A",
        livekitIdentity: `p_a_${tag}_${crypto.randomUUID().slice(0, 8)}`,
        connectionState: "CONNECTED",
        expiresAt,
      },
    }),
    db.prisma.participant.create({
      data: {
        roomId: room.id,
        displayName: "Speaker B",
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

describe("Single-speaker approval mutex & race tests (T1.5)", () => {
  it("passes 100 consecutive concurrent dual-approval races with exactly one winner each time", async () => {
    const { server, media, authService } = await startTestServer();

    for (let i = 0; i < 100; i += 1) {
      media.createSpeakerPublishToken.mockClear();
      const seeded = await seedRaceRoom(authService, `L${i}`);

      const [resA, resB] = await Promise.all([
        request(server.app)
          .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestA.id}/approve`)
          .set("Authorization", `Bearer ${seeded.hostToken}`)
          .send({ idempotencyKey: crypto.randomUUID() }),
        request(server.app)
          .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestB.id}/approve`)
          .set("Authorization", `Bearer ${seeded.hostToken}`)
          .send({ idempotencyKey: crypto.randomUUID() }),
      ]);

      const statuses = [resA.status, resB.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      const loser = resA.status === 409 ? resA : resB;
      expect(loser.body).toMatchObject({ error: { code: "ACTIVE_SPEAKER_EXISTS" } });

      expect(media.createSpeakerPublishToken).toHaveBeenCalledTimes(1);

      const activeCount = await db.prisma.speakingSession.count({
        where: { roomId: seeded.room.id, endedAt: null },
      });
      expect(activeCount).toBe(1);
    }
  }, 60_000);

  it("enforces single-speaker mutex via Layer-2 partial unique index even with FOR UPDATE skipped", async () => {
    const { server, media, authService } = await startTestServer({ skipRowLockForTest: true });

    for (let i = 0; i < 10; i += 1) {
      media.createSpeakerPublishToken.mockClear();
      const seeded = await seedRaceRoom(authService, `N${i}`);

      const [resA, resB] = await Promise.all([
        request(server.app)
          .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestA.id}/approve`)
          .set("Authorization", `Bearer ${seeded.hostToken}`)
          .send({ idempotencyKey: crypto.randomUUID() }),
        request(server.app)
          .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestB.id}/approve`)
          .set("Authorization", `Bearer ${seeded.hostToken}`)
          .send({ idempotencyKey: crypto.randomUUID() }),
      ]);

      const statuses = [resA.status, resB.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
      const loser = resA.status === 409 ? resA : resB;
      expect(loser.body).toMatchObject({ error: { code: "ACTIVE_SPEAKER_EXISTS" } });
      expect(media.createSpeakerPublishToken).toHaveBeenCalledTimes(1);

      const activeCount = await db.prisma.speakingSession.count({
        where: { roomId: seeded.room.id, endedAt: null },
      });
      expect(activeCount).toBe(1);
    }
  });

  it("runs compensating tx on SFU failure (no broadcasts) and preserves active speaker on replay SFU failure", async () => {
    const { server, baseUrl, media, authService } = await startTestServer();
    const seeded = await seedRaceRoom(authService, "COMP1");

    const socketA = connectSocket(baseUrl, { token: seeded.tokenA, roomId: seeded.room.id });
    const hostSocket = connectSocket(baseUrl, { token: seeded.hostToken, roomId: seeded.room.id });
    await Promise.all([
      waitForEvent(socketA, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT),
    ]);

    const leakedEvents: unknown[] = [];
    socketA.on(ServerToClientEvents.SPEAKER_GRANT, (e) => leakedEvents.push(e));
    hostSocket.on(ServerToClientEvents.SPEAKER_APPROVED, (e) => leakedEvents.push(e));

    // 1. Fresh approval fails at MediaService -> compensating tx reverts DB state, emits zero events
    media.createSpeakerPublishToken.mockRejectedValueOnce(
      new MediaServiceError("LiveKit createSpeakerPublishToken failed: 503", {
        code: "SFU_ERROR",
        operation: "createSpeakerPublishToken",
        status: 503,
      })
    );

    const failKey = crypto.randomUUID();
    const failRes = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestA.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: failKey });
    expect(failRes.status).toBe(503);
    expect(failRes.body).toMatchObject({ error: { code: "MEDIA_UNAVAILABLE" } });

    const roomAfterFail = await db.prisma.room.findUnique({ where: { id: seeded.room.id } });
    const reqAfterFail = await db.prisma.speakerRequest.findUnique({
      where: { id: seeded.requestA.id },
    });
    const failedSession = await db.prisma.speakingSession.findFirst({
      where: { roomId: seeded.room.id, idempotencyKey: failKey },
    });
    expect(roomAfterFail?.activeSpeakerId).toBeNull();
    expect(reqAfterFail?.status).toBe("QUEUED");
    expect(failedSession?.endedAt).not.toBeNull();
    expect(failedSession?.endReason).toBe("MEDIA_GRANT_FAILED");
    expect(leakedEvents).toHaveLength(0);

    // 2. Subsequent approval with a fresh idempotencyKey succeeds; concurrent replay with same key also succeeds
    const okKey = crypto.randomUUID();
    const [ok1, ok2] = await Promise.all([
      request(server.app)
        .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestA.id}/approve`)
        .set("Authorization", `Bearer ${seeded.hostToken}`)
        .send({ idempotencyKey: okKey }),
      request(server.app)
        .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestA.id}/approve`)
        .set("Authorization", `Bearer ${seeded.hostToken}`)
        .send({ idempotencyKey: okKey }),
    ]);
    expect(ok1.status).toBe(200);
    expect(ok2.status).toBe(200);

    // Reusing okKey for a DIFFERENT requestId -> 409 REQUEST_NOT_ACTIONABLE
    const wrongReqReplay = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestB.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: okKey });
    expect(wrongReqReplay.status).toBe(409);
    expect(wrongReqReplay.body).toMatchObject({ error: { code: "REQUEST_NOT_ACTIONABLE" } });

    // 3. If SFU fails during an idempotent replay of an ALREADY-ACTIVE session -> 503 WITHOUT tearing down speaker!
    media.createSpeakerPublishToken.mockRejectedValueOnce(
      new MediaServiceError("LiveKit transient error", {
        code: "SFU_ERROR",
        operation: "createSpeakerPublishToken",
        status: 503,
      })
    );
    const replayFail = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestA.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: okKey });
    expect(replayFail.status).toBe(503);

    const roomStillActive = await db.prisma.room.findUnique({ where: { id: seeded.room.id } });
    const sessionStillOpen = await db.prisma.speakingSession.findFirst({
      where: { roomId: seeded.room.id, idempotencyKey: okKey },
    });
    expect(roomStillActive?.activeSpeakerId).toBe(seeded.participantA.id);
    expect(sessionStillOpen?.endedAt).toBeNull();
  });

  it("isolates private speaker:grant vs public speaker:approved, allows locked-room approval, and enforces state guards", async () => {
    const { server, baseUrl, media, authService } = await startTestServer();
    // Seed a LOCKED room — approving already-queued requests MUST still work (TDD §2.2 step 3b)
    const seeded = await seedRaceRoom(authService, "LOCK1", { locked: true });

    const hostSocket = connectSocket(baseUrl, { token: seeded.hostToken, roomId: seeded.room.id });
    const projSocket = connectSocket(baseUrl, {
      token: seeded.projectorToken,
      roomId: seeded.room.id,
    });
    const socketA = connectSocket(baseUrl, { token: seeded.tokenA, roomId: seeded.room.id });
    const socketB = connectSocket(baseUrl, { token: seeded.tokenB, roomId: seeded.room.id });

    await Promise.all([
      waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(projSocket, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(socketA, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(socketB, ServerToClientEvents.ROOM_SNAPSHOT),
    ]);

    const leakedGrants: unknown[] = [];
    hostSocket.on(ServerToClientEvents.SPEAKER_GRANT, (e) => leakedGrants.push(e));
    projSocket.on(ServerToClientEvents.SPEAKER_GRANT, (e) => leakedGrants.push(e));
    socketB.on(ServerToClientEvents.SPEAKER_GRANT, (e) => leakedGrants.push(e));

    const grantAPromise = waitForEvent<unknown>(socketA, ServerToClientEvents.SPEAKER_GRANT);
    const approvedBPromise = waitForEvent<unknown>(socketB, ServerToClientEvents.SPEAKER_APPROVED);
    const queueUpdatedPromise = waitForEvent<unknown>(
      hostSocket,
      ServerToClientEvents.QUEUE_UPDATED
    );

    const res = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.requestA.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });

    expect(res.status).toBe(200);
    // Host HTTP response must NEVER contain livekitToken
    expect(JSON.stringify(res.body)).not.toContain("secret-speaker-publish-jwt");
    const body = res.body as { session: unknown; snapshot: unknown };
    const session = ActiveSpeakerSchema.parse(body.session);
    const snapshot = RoomSnapshotSchema.parse(body.snapshot);
    expect(snapshot.activeSpeaker?.sessionId).toBe(session.sessionId);

    // Verify ADR-023 per-session identity and 180s TTL passed to MediaService
    expect(media.createSpeakerPublishToken).toHaveBeenCalledWith(
      seeded.room.livekitRoomName,
      `${seeded.participantA.livekitIdentity}.${session.sessionId.replace(/-/g, "").slice(0, 8)}`,
      180
    );

    const [grantA, approvedB, queueUpdated] = await Promise.all([
      grantAPromise,
      approvedBPromise,
      queueUpdatedPromise,
    ]);
    expect(SpeakerApprovedPrivatePayloadSchema.parse(grantA).livekitToken).toBe(
      "secret-speaker-publish-jwt"
    );
    expect(SpeakerApprovedPublicPayloadSchema.parse(approvedB).sessionId).toBe(session.sessionId);
    expect(JSON.stringify(approvedB)).not.toContain("secret-speaker-publish-jwt");
    expect(QueueUpdatedPayloadSchema.parse(queueUpdated).queue.length).toBeGreaterThanOrEqual(1);
    expect(leakedGrants).toHaveLength(0);

    // State & auth guards on a fresh room
    const guardRoom = await seedRaceRoom(authService, "GRD1");
    const textReq = await db.prisma.speakerRequest.create({
      data: {
        roomId: guardRoom.room.id,
        participantId: guardRoom.participantA.id,
        requestType: "TEXT",
        textBody: "Cannot approve text",
        status: "QUEUED",
        sequenceNo: 3,
        idempotencyKey: crypto.randomUUID(),
      },
    });

    // Projector / participant rejected -> 403
    expect(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${guardRoom.room.id}/requests/${guardRoom.requestA.id}/approve`)
          .set("Authorization", `Bearer ${guardRoom.projectorToken}`)
          .send({ idempotencyKey: crypto.randomUUID() })
      ).status
    ).toBe(403);

    // TEXT request -> 409 REQUEST_NOT_ACTIONABLE
    const textApprove = await request(server.app)
      .post(`/api/v1/rooms/${guardRoom.room.id}/requests/${textReq.id}/approve`)
      .set("Authorization", `Bearer ${guardRoom.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(textApprove.status).toBe(409);
    expect(textApprove.body).toMatchObject({ error: { code: "REQUEST_NOT_ACTIONABLE" } });

    // DISCONNECTED participant -> 409 PARTICIPANT_NOT_CONNECTED
    await db.prisma.participant.update({
      where: { id: guardRoom.participantB.id },
      data: { connectionState: "DISCONNECTED" },
    });
    const discApprove = await request(server.app)
      .post(`/api/v1/rooms/${guardRoom.room.id}/requests/${guardRoom.requestB.id}/approve`)
      .set("Authorization", `Bearer ${guardRoom.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(discApprove.status).toBe(409);
    expect(discApprove.body).toMatchObject({ error: { code: "PARTICIPANT_NOT_CONNECTED" } });

    // REVOKING room -> 409 ROOM_REVOKING
    await db.prisma.room.update({
      where: { id: guardRoom.room.id },
      data: { status: "REVOKING" },
    });
    const revokingApprove = await request(server.app)
      .post(`/api/v1/rooms/${guardRoom.room.id}/requests/${guardRoom.requestA.id}/approve`)
      .set("Authorization", `Bearer ${guardRoom.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(revokingApprove.status).toBe(409);
    expect(revokingApprove.body).toMatchObject({ error: { code: "ROOM_REVOKING" } });

    // ENDED room -> 409 ROOM_ENDED
    await db.prisma.room.update({
      where: { id: guardRoom.room.id },
      data: { status: "ENDED", endedAt: new Date() },
    });
    const endedApprove = await request(server.app)
      .post(`/api/v1/rooms/${guardRoom.room.id}/requests/${guardRoom.requestA.id}/approve`)
      .set("Authorization", `Bearer ${guardRoom.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(endedApprove.status).toBe(409);
    expect(endedApprove.body).toMatchObject({ error: { code: "ROOM_ENDED" } });
  });
});
