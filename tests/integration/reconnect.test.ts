import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import dotenv from "dotenv";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClientToServerEvents,
  RoomSnapshotEventSchema,
  ServerToClientEvents,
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
const TEST_JWT_SECRET = "reconnect-integration-jwt-secret-at-least-32-chars";
const TEST_HMAC_SECRET = "reconnect-integration-hmac-secret-at-least-32-chars";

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

  return { service, revokeSpeakerPublish, closeRoom };
}

async function startTestServer(opts?: {
  disconnectGraceMsOverride?: number;
  disconnectCutMsOverride?: number;
  reaperIntervalMsOverride?: number;
}) {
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
    disconnectGraceMsOverride: opts?.disconnectGraceMsOverride ?? 500,
    disconnectCutMsOverride: opts?.disconnectCutMsOverride ?? 120,
    reaperIntervalMsOverride: opts?.reaperIntervalMsOverride ?? 60_000,
  });

  await new Promise<void>((resolve) => {
    server.httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  activeServers.push(server);

  const address = server.httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { server, baseUrl, media, authService };
}

function connectSocket(baseUrl: string, auth: Record<string, unknown>): TypedClientSocket {
  const socket: TypedClientSocket = createClient(baseUrl, {
    transports: ["websocket"],
    reconnection: false,
    auth,
  });
  activeClients.push(socket);
  return socket;
}

function waitForEvent<T>(socket: TypedClientSocket, event: string, timeoutMs = 4000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    (socket as unknown as { once: (ev: string, fn: (data: T) => void) => void }).once(
      event,
      (data: T) => {
        clearTimeout(timer);
        resolve(data);
      }
    );
  });
}

async function seedRoom(authService: AuthService, tag: string) {
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
  const room = await db.prisma.room.create({
    data: {
      title: `Reconnect Room ${tag}`,
      publicCode: `R${tag.slice(0, 5).toUpperCase()}`.padEnd(6, "X"),
      invitationHash: `hash_${tag}_${crypto.randomUUID()}`,
      livekitRoomName: `mr_rec_${tag}_${crypto.randomUUID().slice(0, 8)}`,
      status: "OPEN",
      locked: false,
      maxSlotSeconds: 60,
      expiresAt,
    },
  });

  const participant = await db.prisma.participant.create({
    data: {
      roomId: room.id,
      displayName: "Zainab",
      seatLabel: "Row 2",
      livekitIdentity: `p_rec_${tag}_${crypto.randomUUID().slice(0, 8)}`,
      connectionState: "CONNECTED",
      expiresAt,
    },
  });

  const [hostToken, projectorToken, participantToken] = await Promise.all([
    authService.signHostToken(room.id, expiresAt),
    authService.signProjectorToken(room.id, expiresAt),
    authService.signParticipantToken(participant.id, room.id, expiresAt),
  ]);

  return { room, participant, hostToken, projectorToken, participantToken };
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

describe("Socket.IO reconnect & snapshot reconciliation (T2.1)", () => {
  it("reconciles host, projector, and attendee via authoritative room:snapshot after missing mutations while disconnected", async () => {
    const { server, baseUrl, authService } = await startTestServer();
    const seeded = await seedRoom(authService, "REC01");

    const hostSock1 = connectSocket(baseUrl, { token: seeded.hostToken, roomId: seeded.room.id });
    const projSock1 = connectSocket(baseUrl, {
      token: seeded.projectorToken,
      roomId: seeded.room.id,
    });
    const partSock1 = connectSocket(baseUrl, {
      token: seeded.participantToken,
      roomId: seeded.room.id,
    });

    await Promise.all([
      waitForEvent(hostSock1, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(projSock1, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent(partSock1, ServerToClientEvents.ROOM_SNAPSHOT),
    ]);

    // Disconnect host & projector while mutations happen
    hostSock1.disconnect();
    projSock1.disconnect();

    // Attendee submits a text question; host locks room and spotlights the question via REST
    const textRes = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests`)
      .set("Authorization", `Bearer ${seeded.participantToken}`)
      .send({
        idempotencyKey: crypto.randomUUID(),
        requestType: "TEXT",
        textBody: "Missed while disconnected?",
      });
    expect(textRes.status).toBe(201);
    const textReqId = (textRes.body as { request: { id: string } }).request.id;

    await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/lock`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ locked: true });
    await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/spotlight`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ requestId: textReqId });

    // Reconnect host & projector -> both immediately receive latest authoritative room:snapshot
    const hostSock2 = connectSocket(baseUrl, { token: seeded.hostToken, roomId: seeded.room.id });
    const projSock2 = connectSocket(baseUrl, {
      token: seeded.projectorToken,
      roomId: seeded.room.id,
    });
    const [hostSnapRaw, projSnapRaw] = await Promise.all([
      waitForEvent<unknown>(hostSock2, ServerToClientEvents.ROOM_SNAPSHOT),
      waitForEvent<unknown>(projSock2, ServerToClientEvents.ROOM_SNAPSHOT),
    ]);

    const hostSnap = RoomSnapshotEventSchema.parse(hostSnapRaw).snapshot;
    const projSnap = RoomSnapshotEventSchema.parse(projSnapRaw).snapshot;

    expect(hostSnap.locked).toBe(true);
    expect(hostSnap.spotlightQuestion?.id).toBe(textReqId);
    expect(hostSnap.queue.some((q) => q.id === textReqId)).toBe(true);
    expect(projSnap.version).toBe(hostSnap.version);
    expect(projSnap.spotlightQuestion?.textBody).toBe("Missed while disconnected?");

    // Explicit room:snapshot:request also returns authoritative snapshot
    const manualSnapPromise = waitForEvent<unknown>(partSock1, ServerToClientEvents.ROOM_SNAPSHOT);
    partSock1.emit(ClientToServerEvents.ROOM_SNAPSHOT_REQUEST, { roomId: seeded.room.id });
    const manualSnap = RoomSnapshotEventSchema.parse(await manualSnapPromise).snapshot;
    expect(manualSnap.version).toBe(hostSnap.version);
    expect(manualSnap.locked).toBe(true);
  });

  it("reaps an approved speaker who drops past disconnect_cut_seconds and returns activeSpeaker=null (never stale APPROVED/SPEAKING) on reconnect", async () => {
    const { server, baseUrl, authService, media } = await startTestServer({
      disconnectCutMsOverride: 80,
      disconnectGraceMsOverride: 5_000,
    });
    const seeded = await seedRoom(authService, "REC02");

    const partSock1 = connectSocket(baseUrl, {
      token: seeded.participantToken,
      roomId: seeded.room.id,
    });
    await waitForEvent(partSock1, ServerToClientEvents.ROOM_SNAPSHOT);

    // Raise hand and approve speaker
    const reqRes = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests`)
      .set("Authorization", `Bearer ${seeded.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    expect(reqRes.status).toBe(201);
    const voiceReqId = (reqRes.body as { request: { id: string } }).request.id;

    const grantPromise = waitForEvent(partSock1, ServerToClientEvents.SPEAKER_GRANT);
    const approveRes = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests/${voiceReqId}/approve`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID() });
    expect(approveRes.status).toBe(200);
    await grantPromise;

    // Speaker drops connection past disconnect_cut_seconds -> reaper cuts with DISCONNECT
    partSock1.disconnect();
    await new Promise((r) => setTimeout(r, 30));
    await server.reaperService!.tick(); // records disconnectedSince
    await new Promise((r) => setTimeout(r, 110));
    await server.reaperService!.tick(); // exceeds 80ms -> fail-closed DISCONNECT cut

    expect(media.revokeSpeakerPublish).toHaveBeenCalledTimes(1);

    // Attendee reconnects -> authoritative snapshot MUST have activeSpeaker=null and request NOT APPROVED/SPEAKING
    const partSock2 = connectSocket(baseUrl, {
      token: seeded.participantToken,
      roomId: seeded.room.id,
    });
    const snapRaw = await waitForEvent<unknown>(partSock2, ServerToClientEvents.ROOM_SNAPSHOT);
    const snap = RoomSnapshotEventSchema.parse(snapRaw).snapshot;

    expect(snap.status).toBe("OPEN");
    expect(snap.activeSpeaker).toBeNull();
    expect(snap.queue.find((q) => q.id === voiceReqId)).toBeUndefined();

    const dbReq = await db.prisma.speakerRequest.findUnique({ where: { id: voiceReqId } });
    expect(dbReq?.status).toBe("COMPLETED");
  });

  it("keeps participant CONNECTED and preserves QUEUED request with zero participant:left churn on brief reconnect (< disconnect_grace_seconds)", async () => {
    const { server, baseUrl, authService } = await startTestServer({
      disconnectGraceMsOverride: 500,
    });
    const seeded = await seedRoom(authService, "REC03");

    const hostSock = connectSocket(baseUrl, { token: seeded.hostToken, roomId: seeded.room.id });
    await waitForEvent(hostSock, ServerToClientEvents.ROOM_SNAPSHOT);

    const partSock1 = connectSocket(baseUrl, {
      token: seeded.participantToken,
      roomId: seeded.room.id,
    });
    await waitForEvent(partSock1, ServerToClientEvents.ROOM_SNAPSHOT);

    const reqRes = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests`)
      .set("Authorization", `Bearer ${seeded.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    expect(reqRes.status).toBe(201);
    const voiceReqId = (reqRes.body as { request: { id: string } }).request.id;

    let leftEvents = 0;
    hostSock.on(ServerToClientEvents.PARTICIPANT_LEFT, () => {
      leftEvents += 1;
    });

    // Drop and reconnect well within 500ms grace window
    partSock1.disconnect();
    await new Promise((r) => setTimeout(r, 80));

    const partSock2 = connectSocket(baseUrl, {
      token: seeded.participantToken,
      roomId: seeded.room.id,
    });
    const reconnectSnapRaw = await waitForEvent<unknown>(
      partSock2,
      ServerToClientEvents.ROOM_SNAPSHOT
    );
    const reconnectSnap = RoomSnapshotEventSchema.parse(reconnectSnapRaw).snapshot;

    // Wait past original grace window to confirm timer was cancelled
    await new Promise((r) => setTimeout(r, 550));

    expect(leftEvents).toBe(0);
    expect(reconnectSnap.queue.some((q) => q.id === voiceReqId && q.status === "QUEUED")).toBe(
      true
    );
    const dbPart = await db.prisma.participant.findUnique({ where: { id: seeded.participant.id } });
    expect(dbPart?.connectionState).toBe("CONNECTED");
  });

  it("attaches structured err.data.code on terminal handshake rejections (ROOM_ENDED & PARTICIPANT_REMOVED)", async () => {
    const { server, baseUrl, authService } = await startTestServer();
    const seeded = await seedRoom(authService, "REC04");

    // 1. Remove participant -> handshake error must carry structured err.data = { code: "PARTICIPANT_REMOVED" }
    await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/participants/${seeded.participant.id}/remove`)
      .set("Authorization", `Bearer ${seeded.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), ban: false });

    const removedSock = connectSocket(baseUrl, {
      token: seeded.participantToken,
      roomId: seeded.room.id,
    });
    const removedErr = await waitForEvent<Error & { data?: { code?: string } }>(
      removedSock,
      "connect_error"
    );
    expect(removedErr.data).toEqual({ code: "PARTICIPANT_REMOVED" });

    // 2. End room -> host handshake error must carry structured err.data = { code: "ROOM_ENDED" }
    await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/end`)
      .set("Authorization", `Bearer ${seeded.hostToken}`);

    const endedHostSock = connectSocket(baseUrl, {
      token: seeded.hostToken,
      roomId: seeded.room.id,
    });
    const endedErr = await waitForEvent<Error & { data?: { code?: string } }>(
      endedHostSock,
      "connect_error"
    );
    expect(endedErr.data).toEqual({ code: "ROOM_ENDED" });
  });

  it("auto-cancels QUEUED requests and broadcasts queue:updated when disconnect grace expires (FR-21 / MR-05)", async () => {
    const { server, baseUrl, authService } = await startTestServer({
      disconnectGraceMsOverride: 120,
    });
    const seeded = await seedRoom(authService, "REC05");

    const hostSock = connectSocket(baseUrl, { token: seeded.hostToken, roomId: seeded.room.id });
    await waitForEvent(hostSock, ServerToClientEvents.ROOM_SNAPSHOT);

    const partSock = connectSocket(baseUrl, {
      token: seeded.participantToken,
      roomId: seeded.room.id,
    });
    await waitForEvent(partSock, ServerToClientEvents.ROOM_SNAPSHOT);

    // Participant raises hand (VOICE) and wait deterministically for initial coalesced queue:updated
    const initialQueuePromise = waitForEvent<{ queue: Array<{ id: string }> }>(
      hostSock,
      ServerToClientEvents.QUEUE_UPDATED,
      2000
    );
    const reqRes = await request(server.app)
      .post(`/api/v1/rooms/${seeded.room.id}/requests`)
      .set("Authorization", `Bearer ${seeded.participantToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), requestType: "VOICE" });
    expect(reqRes.status).toBe(201);
    const voiceReqId = (reqRes.body as { request: { id: string } }).request.id;

    const initialQueueEv = await initialQueuePromise;
    expect(initialQueueEv.queue.some((q) => q.id === voiceReqId)).toBe(true);

    const leftPromise = waitForEvent<{ participantId: string; participantCount: number }>(
      hostSock,
      ServerToClientEvents.PARTICIPANT_LEFT,
      2000
    );
    const queueUpdatedPromise = waitForEvent<{ queue: Array<{ id: string }> }>(
      hostSock,
      ServerToClientEvents.QUEUE_UPDATED,
      2000
    );

    // Participant disconnects and stays offline past 120ms grace
    partSock.disconnect();

    const [leftEv, queueEv] = await Promise.all([leftPromise, queueUpdatedPromise]);
    expect(leftEv.participantId).toBe(seeded.participant.id);
    expect(leftEv.participantCount).toBe(0);
    expect(queueEv.queue.some((q) => q.id === voiceReqId)).toBe(false);

    const [dbPart, dbReq] = await Promise.all([
      db.prisma.participant.findUnique({ where: { id: seeded.participant.id } }),
      db.prisma.speakerRequest.findUnique({ where: { id: voiceReqId } }),
    ]);
    expect(dbPart?.connectionState).toBe("DISCONNECTED");
    expect(dbReq?.status).toBe("CANCELLED");
    expect(dbReq?.resolvedAt).not.toBeNull();
  });

  it("resets stale CONNECTED participants to DISCONNECTED at boot, preserves reconnecting attendees, and cancels unreturned queued requests (MR-05)", async () => {
    const { server, baseUrl, authService } = await startTestServer({
      disconnectGraceMsOverride: 250,
    });
    const seeded = await seedRoom(authService, "REC06");

    // Seed a second CONNECTED participant in the same room
    const expiresAt = new Date(Date.now() + 3_600_000);
    const participant2 = await db.prisma.participant.create({
      data: {
        roomId: seeded.room.id,
        displayName: "Zara",
        livekitIdentity: `p_rec2_${crypto.randomUUID().slice(0, 8)}`,
        connectionState: "CONNECTED",
        expiresAt,
      },
    });
    const token2 = await authService.signParticipantToken(
      participant2.id,
      seeded.room.id,
      expiresAt
    );

    // Both participants have QUEUED voice requests before simulated server restart
    const [req1, req2] = await Promise.all([
      db.prisma.speakerRequest.create({
        data: {
          roomId: seeded.room.id,
          participantId: seeded.participant.id,
          requestType: "VOICE",
          status: "QUEUED",
          sequenceNo: 1,
          idempotencyKey: crypto.randomUUID(),
        },
      }),
      db.prisma.speakerRequest.create({
        data: {
          roomId: seeded.room.id,
          participantId: participant2.id,
          requestType: "VOICE",
          status: "QUEUED",
          sequenceNo: 2,
          idempotencyKey: crypto.randomUUID(),
        },
      }),
    ]);

    // Simulate server boot reconciliation BEFORE clients connect
    await server.socketGateway!.reconcileBootPresence();

    // Immediately after boot, both participants are DISCONNECTED and queue items report connectionState: "DISCONNECTED"
    const hostSock = connectSocket(baseUrl, { token: seeded.hostToken, roomId: seeded.room.id });
    const bootSnap = RoomSnapshotEventSchema.parse(
      await waitForEvent<unknown>(hostSock, ServerToClientEvents.ROOM_SNAPSHOT)
    ).snapshot;

    expect(bootSnap.participantCount).toBe(0);
    expect(bootSnap.queue).toHaveLength(2);
    expect(bootSnap.queue.every((q) => q.connectionState === "DISCONNECTED")).toBe(true);

    // Participant 2 reconnects within the 250ms grace period -> returns CONNECTED and stays queued
    const part2Sock = connectSocket(baseUrl, { token: token2, roomId: seeded.room.id });
    await waitForEvent(part2Sock, ServerToClientEvents.ROOM_SNAPSHOT);

    // Wait for Participant 1's boot grace timer to expire -> Participant 1's QUEUED request is cancelled
    const finalQueue = await new Promise<Array<{ id: string; connectionState: string }>>(
      (resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for post-boot grace cancellation queue:updated")),
          2000
        );
        hostSock.on(ServerToClientEvents.QUEUE_UPDATED, (ev) => {
          if (!ev.queue.some((q) => q.id === req1.id)) {
            clearTimeout(timer);
            resolve(ev.queue);
          }
        });
      }
    );

    expect(finalQueue).toHaveLength(1);
    expect(finalQueue[0]?.id).toBe(req2.id);
    expect(finalQueue[0]?.connectionState).toBe("CONNECTED");

    const [dbP1, dbP2, dbReq1, dbReq2] = await Promise.all([
      db.prisma.participant.findUnique({ where: { id: seeded.participant.id } }),
      db.prisma.participant.findUnique({ where: { id: participant2.id } }),
      db.prisma.speakerRequest.findUnique({ where: { id: req1.id } }),
      db.prisma.speakerRequest.findUnique({ where: { id: req2.id } }),
    ]);

    expect(dbP1?.connectionState).toBe("DISCONNECTED");
    expect(dbReq1?.status).toBe("CANCELLED");
    expect(dbP2?.connectionState).toBe("CONNECTED");
    expect(dbReq2?.status).toBe("QUEUED");
  });
});
