import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import dotenv from "dotenv";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActiveSpeakerSchema,
  RoomSnapshotSchema,
  ServerToClientEvents,
  SpeakerEndedPayloadSchema,
  SpeakerStartedPayloadSchema,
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
const TEST_JWT_SECRET = "recovery-integration-jwt-secret-at-least-32-chars";
const TEST_HMAC_SECRET = "recovery-integration-hmac-secret-at-least-32-chars";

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
      expiresAt: "2026-12-19T23:59:00.000Z",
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
    revokeSpeakerPublish,
    closeRoom,
  };
}

async function startTestServer(opts?: {
  reaperIntervalMsOverride?: number;
  disconnectCutMsOverride?: number;
  policyOverride?: RoomPolicy;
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
    reaperIntervalMsOverride: opts?.reaperIntervalMsOverride ?? 60_000,
    disconnectCutMsOverride: opts?.disconnectCutMsOverride ?? 120,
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

async function seedRoomWithSpeaker(
  authService: AuthService,
  tag: string,
  opts?: { status?: "OPEN" | "REVOKING" | "ENDED" }
) {
  const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const status = opts?.status ?? "OPEN";
  const room = await db.prisma.room.create({
    data: {
      title: `Recovery Room ${tag}`,
      publicCode: `V${tag.padStart(5, "0").slice(0, 5)}`,
      invitationHash: `hash_${tag}_${crypto.randomUUID()}`,
      livekitRoomName: `lk_${tag}_${crypto.randomUUID()}`,
      status,
      locked: false,
      maxSlotSeconds: 60,
      nextQueueSeq: 2,
      expiresAt,
      ...(status === "ENDED" ? { endedAt: new Date() } : {}),
    },
  });

  const participant = await db.prisma.participant.create({
    data: {
      roomId: room.id,
      displayName: "Speaker One",
      livekitIdentity: `p_rec_${tag}_${crypto.randomUUID().slice(0, 8)}`,
      connectionState: "CONNECTED",
      expiresAt,
    },
  });

  const reqRow = await db.prisma.speakerRequest.create({
    data: {
      roomId: room.id,
      participantId: participant.id,
      requestType: "VOICE",
      status: "QUEUED",
      sequenceNo: 1,
      idempotencyKey: crypto.randomUUID(),
    },
  });

  const [hostToken, projectorToken, participantToken] = await Promise.all([
    authService.signHostToken(room.id, expiresAt),
    authService.signProjectorToken(room.id, expiresAt),
    authService.signParticipantToken(participant.id, room.id, expiresAt),
  ]);

  return { room, participant, reqRow, hostToken, projectorToken, participantToken };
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

describe("Host ack-live, ReaperService, boot recovery & graceful shutdown (T1.7)", () => {
  it("confirms mic armed via host-only POST /speaker/ack-live (ADR-024) idempotently", async () => {
    const { server, baseUrl, authService } = await startTestServer();
    const seeded = await seedRoomWithSpeaker(authService, "ACK1");

    const hostSocket = connectSocket(baseUrl, { token: seeded.hostToken, roomId: seeded.room.id });
    await waitForEvent(hostSocket, ServerToClientEvents.ROOM_SNAPSHOT);

    const approveRes = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.reqRow.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(approveRes.status).toBe(200);
    const session = ActiveSpeakerSchema.parse((approveRes.body as { session: unknown }).session);
    expect(session.trackLiveAt).toBeNull();
    expect(session.slotDeadlineAt).toBeNull();

    // Attendee & projector cannot self-declare ack-live -> 403 FORBIDDEN
    expect(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${seeded.room.id}/speaker/ack-live`)
          .set("Authorization", `Bearer ${seeded.participantToken}`)
          .send({ sessionId: session.sessionId })
      ).status
    ).toBe(403);
    expect(
      (
        await request(server.app)
          .post(`/api/v1/rooms/${seeded.room.id}/speaker/ack-live`)
          .set("Authorization", `Bearer ${seeded.projectorToken}`)
          .send({ sessionId: session.sessionId })
      ).status
    ).toBe(403);

    // Host ack-live sets trackLiveAt + slotDeadlineAt, moves request -> SPEAKING, emits speaker:started
    const startedPromise = waitForEvent<unknown>(hostSocket, ServerToClientEvents.SPEAKER_STARTED);
    const ack1 = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/speaker/ack-live`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ sessionId: session.sessionId });
    expect(ack1.status).toBe(200);
    const snap1 = RoomSnapshotSchema.parse((ack1.body as { snapshot: unknown }).snapshot);
    expect(snap1.activeSpeaker?.trackLiveAt).not.toBeNull();
    expect(snap1.activeSpeaker?.slotDeadlineAt).not.toBeNull();
    expect(snap1.queue[0]?.status).toBe("SPEAKING");

    const startedPayload = SpeakerStartedPayloadSchema.parse(await startedPromise);
    expect(startedPayload.sessionId).toBe(session.sessionId);

    // Duplicate ack-live is idempotent (no version bump)
    const ack2 = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/speaker/ack-live`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ sessionId: session.sessionId });
    expect(ack2.status).toBe(200);
    const snap2 = RoomSnapshotSchema.parse((ack2.body as { snapshot: unknown }).snapshot);
    expect(snap2.version).toBe(snap1.version);
  });

  it("reconciles orphaned sessions and REVOKING rooms on boot(), and stays fail-closed if SFU is down", async () => {
    const { server, media, authService } = await startTestServer();
    const room1 = await seedRoomWithSpeaker(authService, "BOOT1");
    const room2 = await seedRoomWithSpeaker(authService, "BOOT2", { status: "REVOKING" });
    const room3 = await seedRoomWithSpeaker(authService, "BOOT3", { status: "ENDED" });

    // Seed an active speaking session in Room 1 (simulating a crash mid-session before restart)
    const orphanSession = await db.prisma.speakingSession.create({
      data: {
        roomId: room1.room.id,
        participantId: room1.participant.id,
        requestId: room1.reqRow.id,
        idempotencyKey: crypto.randomUUID(),
        armDeadlineAt: new Date(Date.now() + 30_000),
        endedAt: null,
      },
    });
    await db.prisma.room.update({
      where: { id: room1.room.id },
      data: { activeSpeakerId: room1.participant.id },
    });

    await server.reaperService?.boot();

    // Room 1: LiveKit revoked FIRST, session closed with SERVER_RECOVERY, room returned to OPEN
    expect(media.revokeSpeakerPublish).toHaveBeenCalledWith(
      room1.room.livekitRoomName,
      speakerIdentity(room1.participant.livekitIdentity, orphanSession.id)
    );
    const closed1 = await db.prisma.speakingSession.findUnique({ where: { id: orphanSession.id } });
    expect(closed1?.endReason).toBe("SERVER_RECOVERY");
    expect(closed1?.endedAt).not.toBeNull();
    expect((await db.prisma.room.findUnique({ where: { id: room1.room.id } }))?.status).toBe(
      "OPEN"
    );

    // Room 2 (orphaned REVOKING) healed to OPEN; Room 3 (ENDED) untouched
    expect((await db.prisma.room.findUnique({ where: { id: room2.room.id } }))?.status).toBe(
      "OPEN"
    );
    expect((await db.prisma.room.findUnique({ where: { id: room3.room.id } }))?.status).toBe(
      "ENDED"
    );

    // Boot recovery when SFU is down: room stays fail-closed in REVOKING, then heals on tick() once SFU recovers
    const room4 = await seedRoomWithSpeaker(authService, "BOOT4");
    await db.prisma.speakingSession.create({
      data: {
        roomId: room4.room.id,
        participantId: room4.participant.id,
        requestId: room4.reqRow.id,
        idempotencyKey: crypto.randomUUID(),
        armDeadlineAt: new Date(Date.now() + 30_000),
      },
    });

    const sfuDown = new MediaServiceError("SFU unreachable", {
      code: "SFU_ERROR",
      operation: "revokeSpeakerPublish",
      status: 503,
    });
    media.revokeSpeakerPublish.mockRejectedValueOnce(sfuDown).mockRejectedValueOnce(sfuDown);

    await server.reaperService?.boot();
    expect((await db.prisma.room.findUnique({ where: { id: room4.room.id } }))?.status).toBe(
      "REVOKING"
    );
    expect(server.reaperService?.isRunning).toBe(true);

    // SFU recovers -> next tick() closes session and stops idle reaper interval
    await server.reaperService?.tick();
    expect((await db.prisma.room.findUnique({ where: { id: room4.room.id } }))?.status).toBe(
      "OPEN"
    );
    expect(server.reaperService?.trackedRoomCount).toBe(0);
    expect(server.reaperService?.isRunning).toBe(false);
  });

  it("reaps GRACE_EXPIRED, TIMEOUT, DISCONNECT deadlines, preserves ROOM_ENDED on REVOKING retry, and idles cleanly", async () => {
    const { server, baseUrl, media, authService } = await startTestServer({
      disconnectCutMsOverride: 80,
    });

    // 1. GRACE_EXPIRED (armDeadlineAt in the past, trackLiveAt = null)
    const graceRoom = await seedRoomWithSpeaker(authService, "GRC1");
    const hostGraceSocket = connectSocket(baseUrl, {
      token: graceRoom.hostToken,
      roomId: graceRoom.room.id,
    });
    await waitForEvent(hostGraceSocket, ServerToClientEvents.ROOM_SNAPSHOT);

    const gApprove = await request(server.app)
      .post(`/api/v1/rooms/${graceRoom.room.id}/requests/${graceRoom.reqRow.id}/approve`)
      .set("Authorization", `Bearer ${graceRoom.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    const gSession = ActiveSpeakerSchema.parse((gApprove.body as { session: unknown }).session);

    await db.prisma.speakingSession.update({
      where: { id: gSession.sessionId },
      data: { armDeadlineAt: new Date(Date.now() - 1000) },
    });

    const graceEndedPromise = waitForEvent<unknown>(
      hostGraceSocket,
      ServerToClientEvents.SPEAKER_ENDED
    );
    await server.reaperService?.tick();
    expect(SpeakerEndedPayloadSchema.parse(await graceEndedPromise).endReason).toBe(
      "GRACE_EXPIRED"
    );

    // 2. TIMEOUT (armed via ack-live, then slotDeadlineAt in the past)
    const timeoutRoom = await seedRoomWithSpeaker(authService, "TMO1");
    const tApprove = await request(server.app)
      .post(`/api/v1/rooms/${timeoutRoom.room.id}/requests/${timeoutRoom.reqRow.id}/approve`)
      .set("Authorization", `Bearer ${timeoutRoom.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    const tSession = ActiveSpeakerSchema.parse((tApprove.body as { session: unknown }).session);

    await request(server.app)
      .post(`/api/v1/rooms/${timeoutRoom.room.id}/speaker/ack-live`)
      .set("Authorization", `Bearer ${timeoutRoom.hostToken}`)
      .send({ sessionId: tSession.sessionId });

    await db.prisma.speakingSession.update({
      where: { id: tSession.sessionId },
      data: { slotDeadlineAt: new Date(Date.now() - 1000) },
    });

    await server.reaperService?.tick();
    const tClosed = await db.prisma.speakingSession.findUnique({
      where: { id: tSession.sessionId },
    });
    expect(tClosed?.endReason).toBe("TIMEOUT");

    // 3. DISCONNECT (speaker socket drops and stays gone > disconnectCutMs=80ms)
    const discRoom = await seedRoomWithSpeaker(authService, "DSC1");
    const speakerSocket = connectSocket(baseUrl, {
      token: discRoom.participantToken,
      roomId: discRoom.room.id,
    });
    await waitForEvent(speakerSocket, ServerToClientEvents.ROOM_SNAPSHOT);

    const dApprove = await request(server.app)
      .post(`/api/v1/rooms/${discRoom.room.id}/requests/${discRoom.reqRow.id}/approve`)
      .set("Authorization", `Bearer ${discRoom.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    const dSession = ActiveSpeakerSchema.parse((dApprove.body as { session: unknown }).session);

    // Connected tick -> still active
    await server.reaperService?.tick();
    expect(
      (await db.prisma.speakingSession.findUnique({ where: { id: dSession.sessionId } }))?.endedAt
    ).toBeNull();

    // Disconnect speaker socket, first tick records disconnect timestamp, after 100ms second tick cuts DISCONNECT
    speakerSocket.disconnect();
    await new Promise((r) => setTimeout(r, 30));
    await server.reaperService?.tick();
    await new Promise((r) => setTimeout(r, 100));
    await server.reaperService?.tick();

    const dClosed = await db.prisma.speakingSession.findUnique({
      where: { id: dSession.sessionId },
    });
    expect(dClosed?.endReason).toBe("DISCONNECT");

    // 4. Failed endRoom preserves endReason="ROOM_ENDED" so reaper retry transitions room to ENDED (not OPEN!)
    const endRetryRoom = await seedRoomWithSpeaker(authService, "ENDR1");
    await request(server.app)
      .post(`/api/v1/rooms/${endRetryRoom.room.id}/requests/${endRetryRoom.reqRow.id}/approve`)
      .set("Authorization", `Bearer ${endRetryRoom.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });

    const sfuDown = new MediaServiceError("SFU down", {
      code: "SFU_ERROR",
      operation: "revokeSpeakerPublish",
      status: 503,
    });
    media.revokeSpeakerPublish.mockRejectedValueOnce(sfuDown).mockRejectedValueOnce(sfuDown);
    const failedEnd = await request(server.app)
      .post(`/api/v1/rooms/${endRetryRoom.room.id}/end`)
      .set("Authorization", `Bearer ${endRetryRoom.hostToken}`);
    expect(failedEnd.status).toBe(503);

    // SFU recovers -> reaper tick retries with preserved ROOM_ENDED reason!
    await server.reaperService?.tick();
    expect(
      (await db.prisma.room.findUnique({ where: { id: endRetryRoom.room.id } }))?.status
    ).toBe("ENDED");
    expect(media.closeRoom).toHaveBeenCalledWith(endRetryRoom.room.livekitRoomName);

    // All rooms reconciled -> reaper auto-stopped cleanly
    expect(server.reaperService?.trackedRoomCount).toBe(0);
    expect(server.reaperService?.isRunning).toBe(false);
  });

  it("cuts active speakers cleanly on shutdown() and bounds shutdown if SFU hangs", async () => {
    const { server, media, authService } = await startTestServer();
    const seeded = await seedRoomWithSpeaker(authService, "SHUT1");

    await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${seeded.reqRow.id}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });

    await server.reaperService?.shutdown(2_000);

    const remainingActive = await db.prisma.speakingSession.count({
      where: { roomId: seeded.room.id, endedAt: null },
    });
    expect(remainingActive).toBe(0);
    expect(media.revokeSpeakerPublish).toHaveBeenCalledTimes(1);

    // Verify bounded shutdown does NOT hang when SFU never responds
    const tightCutPolicy: RoomPolicy = {
      ...basePolicy,
      speaking: {
        ...basePolicy.speaking,
        cut_reconciliation_timeout_ms: 500,
      },
    };
    const hanging = await startTestServer({ policyOverride: tightCutPolicy });
    const hangSeed = await seedRoomWithSpeaker(hanging.authService, "HANG1");
    await request(hanging.server.app)
      .post(`/api/v1/rooms/${hangSeed.room.id}/requests/${hangSeed.reqRow.id}/approve`)
      .set("Authorization", `Bearer ${hangSeed.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });

    hanging.media.revokeSpeakerPublish.mockImplementation(
      () => new Promise<void>(() => undefined) // intentionally never resolves
    );

    const start = Date.now();
    await hanging.server.reaperService?.shutdown(300);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1_500);
  });
});
